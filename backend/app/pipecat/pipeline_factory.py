"""Builds the SnapKYC voice pipeline: SnapKYCTransport <-> AzureVoiceLive.

Shape:

    ws_transport.input()
        │
        ▼
    OpenAILLMContext.user()              # user-side context aggregator
        │
        ▼
    AzureVoiceLiveLLMService             # STT + LLM + TTS in one WebSocket
        │                                  proper barge-in from the plugin
        ▼
    ws_transport.output()                # frames -> JSON/binary on browser WS
        │
        ▼
    OpenAILLMContext.assistant()         # assistant-side context aggregator

Same shape as agent-indigo/pipeline_factory.py — the only difference is the
transport (browser WS vs Genesys WS). Interruption handling and multi-turn
context tracking are provided by the plugin + context aggregator; we do NOT
re-implement them.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.aggregators.openai_llm_context import OpenAILLMContext

import asyncio

from loguru import logger

from app.pipecat.azure_voicelive import AzureVoiceLiveLLMService
from app.pipecat.azure_voicelive_config import build_azure_voice_live
from app.pipecat.snapkyc_transport import (
    SnapKYCTransport,
    SnapKYCTransportParams,
)

# How long to wait for Azure Voice Live's session to become ready before
# giving up on a scripted line. The initial connect + session.update round-trip
# is ~1-3s; we allow generous headroom because the FRONTEND sends the greeting
# immediately when it receives our `ready` frame (transport-level ready), not
# when Voice Live is actually connected.
_SESSION_READY_TIMEOUT_S = 15.0
_SESSION_READY_POLL_S = 0.1


async def _wait_session_ready(llm: AzureVoiceLiveLLMService) -> bool:
    """Poll until Voice Live's session is ready or the timeout expires.

    Also TIMES the wait. Time-to-first-word is dominated by however long Azure
    takes to accept the session config, and that is invisible from the browser
    (which was told `ready` as soon as the transport started, long before Azure
    connected) — so log it explicitly rather than leaving a mystery pause.
    """
    loop = asyncio.get_event_loop()
    started = loop.time()
    deadline = started + _SESSION_READY_TIMEOUT_S
    waited = False
    while loop.time() < deadline:
        if getattr(llm, "_connection", None) is not None and getattr(
            llm, "_session_ready", False
        ):
            if waited:
                logger.info(
                    "TIMING: waited {:.2f}s for the Voice Live session to become "
                    "ready before speaking.",
                    loop.time() - started,
                )
            return True
        waited = True
        await asyncio.sleep(_SESSION_READY_POLL_S)
    return False


async def _voicelive_speak_verbatim(
    llm: AzureVoiceLiveLLMService,
    text: str,
    language: str | None,
    on_unavailable: Callable[[], "None | object"] | None = None,
) -> None:
    """Force Voice Live to read `text` word-for-word.

    Sends `response.create` with an `instructions=` override — Azure treats
    per-response instructions as replacing the session's system prompt for
    that one response, so the model gets exactly ONE directive ("say this
    text") and cannot improvise a different greeting.
    """
    # Race guard: the frontend sends the greeting as soon as our transport is
    # ready, but Voice Live's own WebSocket handshake may still be in flight.
    # Wait rather than drop — otherwise the greeting is silently swallowed
    # and the flow gets stuck.
    if not await _wait_session_ready(llm):
        logger.error(
            "speak_verbatim TIMEOUT — Voice Live session did not become "
            "ready within {}s. Line dropped: {}",
            _SESSION_READY_TIMEOUT_S, text[:80],
        )
        # Tell the browser. The transport already reported "ready" (that is
        # transport-level, not Azure-level), so without this the UI shows
        # "listening" indefinitely with no voice and no explanation - which is
        # exactly how a failure to reach Azure presents in a deployment.
        if on_unavailable is not None:
            try:
                result = on_unavailable()
                if hasattr(result, "__await__"):
                    await result  # type: ignore[func-returns-value]
            except Exception:  # noqa: BLE001
                pass
        return
    conn = llm._connection

    lang = str(language or "").lower()
    if lang.startswith("hi"):
        lang_directive = "Speak the text in Hindi."
    else:
        lang_directive = "Speak the text in English."

    instructions = (
        f"{lang_directive} Read the following text ALOUD to the customer WORD "
        f"FOR WORD. Include every name, number, date, amount and product name "
        f"exactly as written. Do NOT paraphrase, translate, abbreviate, add "
        f"greetings, add fillers, or drop any word. Say ONLY this text and "
        f"nothing else:\n\n{text}"
    )

    try:
        sent_at = asyncio.get_event_loop().time()
        await conn.response.create(
            response={
                "modalities": ["text", "audio"],
                "instructions": instructions,
            }
        )
        llm._snapkyc_response_sent_at = sent_at  # read by the transport for TTFA
        logger.info("speak_verbatim -> response.create sent ({} chars)", len(text))
    except Exception as exc:  # noqa: BLE001
        logger.exception("speak_verbatim response.create failed: {}", exc)


async def _voicelive_switch_to_qa(
    llm: AzureVoiceLiveLLMService,
    qa_nudge: str,
) -> None:
    """Swap the session's system instructions to Q&A mode + auto-fire the
    first question.

    `update_instructions()` on the plugin sets new instructions and triggers
    a reconnect; `_run_llm_when_session_ready = True` tells the plugin to
    auto-emit an initial response once the reconnected session is ready.
    Result: the LLM comes back with new instructions in force AND asks the
    first curated question without another manual trigger.
    """
    if not qa_nudge:
        logger.warning("switch_to_qa: nudge is empty, not switching")
        return
    if not await _wait_session_ready(llm):
        logger.error(
            "switch_to_qa TIMEOUT — Voice Live session did not become "
            "ready within {}s. Q&A mode not entered.",
            _SESSION_READY_TIMEOUT_S,
        )
        return
    try:
        llm._run_llm_when_session_ready = True
        await llm.update_instructions(qa_nudge)
        logger.info(
            "switch_to_qa -> update_instructions sent ({} chars) — "
            "reconnect will auto-fire first Q&A response",
            len(qa_nudge),
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception("switch_to_qa failed: {}", exc)


@dataclass
class BuiltPipeline:
    """Everything the router needs to run and cleanly cancel a session."""

    task: PipelineTask
    transport: SnapKYCTransport
    llm: AzureVoiceLiveLLMService


def build_pipeline(
    *,
    transport: SnapKYCTransport,
    system_prompt: str,
    tools: list[dict],
    language: str | None,
    gender: str | None,
    finish_tool_name: str,
    on_finish_discussion: Callable[[], "None | object"],
    verification_tool_name: str | None = None,
    on_verification_done: Callable[[], "None | object"] | None = None,
) -> BuiltPipeline:
    """Assemble the Pipecat pipeline and return the runnable task.

    `on_finish_discussion` is invoked when the LLM calls the `finish_discussion`
    tool — the router uses this to send `{"type":"qa_done"}` to the browser."""
    llm = build_azure_voice_live(
        system_prompt=system_prompt,
        tools=tools,
        language=language,
        gender=gender,
    )

    # Register the finish-discussion tool. The handler receives the function
    # call arguments (unused for finish_discussion — it takes no params) and
    # returns a short acknowledgement; the side effect is the callback.
    from loguru import logger as _logger

    async def _finish_handler(*_args, **_kwargs):
        _logger.warning(
            "finish_discussion tool CALLED — passing qa_done to browser. "
            "If this fires before Q&A started, the LLM misused the tool."
        )
        try:
            result = on_finish_discussion()
            if hasattr(result, "__await__"):
                await result  # type: ignore[func-returns-value]
        except Exception:  # noqa: BLE001
            # Never fail the tool call because the WS send hiccuped.
            pass
        return "Discussion marked as finished."

    llm.register_function(finish_tool_name, _finish_handler)

    # PIVC step 2 only: the model calls this once TWO identity questions have
    # been answered correctly, which is how the app learns to move on to the
    # product declarations. Registered only when a PIVC is actually running.
    if verification_tool_name and on_verification_done:

        async def _verification_handler(*_args, **_kwargs):
            _logger.info(
                "verification_done tool CALLED - identity step cleared, "
                "handing off to the product declarations."
            )
            try:
                result = on_verification_done()
                if hasattr(result, "__await__"):
                    await result  # type: ignore[func-returns-value]
            except Exception:  # noqa: BLE001
                pass
            return "Identity verification recorded as complete."

        llm.register_function(verification_tool_name, _verification_handler)

    # Late-bind two callbacks on the transport now that the LLM exists:
    #   - speak_verbatim  -> Voice Live response.create with instructions override
    #   - switch_to_qa    -> Voice Live update_instructions + auto-fire first turn
    # Both bypass the LLMMessagesAppendFrame path (which the plugin ignores).
    async def _voice_unavailable() -> None:
        await transport.send(
            {
                "type": "error",
                "message": (
                    "The voice assistant could not connect. Please try again, "
                    "or contact support if this continues."
                ),
            }
        )

    async def _speak_verbatim(text: str) -> None:
        try:
            await _voicelive_speak_verbatim(
                llm, text, language, on_unavailable=_voice_unavailable
            )
        except Exception as exc:  # noqa: BLE001
            _logger.exception("speak_verbatim call failed: {}", exc)

    async def _switch_to_qa(qa_nudge: str) -> None:
        try:
            await _voicelive_switch_to_qa(llm, qa_nudge)
        except Exception as exc:  # noqa: BLE001
            _logger.exception("switch_to_qa call failed: {}", exc)

    transport.set_speak_verbatim(_speak_verbatim)
    transport.set_switch_to_qa(_switch_to_qa)
    transport.set_llm(llm)

    # Multi-turn context — user and assistant messages are appended by the
    # aggregators automatically, so follow-up turns carry proper history.
    # Matches the Indigo azure_voicelive pipeline: the system prompt is passed
    # to the LLM via `instructions=` in build_azure_voice_live (above), NOT via
    # the context; the context seeds a placeholder user message so Voice Live
    # has a conversation to run against, and the aggregator pair is created
    # via the LLM (not the context — that method was removed in 0.0.105).
    context = OpenAILLMContext([{"role": "user", "content": "Start."}])
    ctx = llm.create_context_aggregator(context)

    pipeline = Pipeline([
        transport.input(),
        ctx.user(),
        llm,
        transport.output(),
        ctx.assistant(),
    ])

    task = PipelineTask(
        pipeline,
        params=PipelineParams(
            enable_metrics=True,
            enable_usage_metrics=True,
            allow_interruptions=True,
        ),
    )
    return BuiltPipeline(task=task, transport=transport, llm=llm)


def make_transport(
    ws,
    *,
    qa_nudge_builder: Callable[[], str],
    qa_available: bool = True,
    verification_nudge_builder: Callable[[], str] | None = None,
) -> SnapKYCTransport:
    """Construct the WS transport. `speak_verbatim` is late-bound by the
    caller after the LLM service exists (via transport.set_speak_verbatim).

    `qa_available` is False when the policy brief yielded no curated questions;
    the transport then warns the browser so a session that verifies nothing is
    not reported to the customer as a successful verification."""
    return SnapKYCTransport(
        ws=ws,
        params=SnapKYCTransportParams(),
        qa_nudge_builder=qa_nudge_builder,
        qa_available=qa_available,
        verification_nudge_builder=verification_nudge_builder,
    )
