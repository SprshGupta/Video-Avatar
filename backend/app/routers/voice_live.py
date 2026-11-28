"""WebSocket endpoint that drives the SnapKYC voice pipeline (Pipecat).

Wire protocol is unchanged from the previous hand-rolled relay (see
`app/pipecat/snapkyc_transport.py` for the full message reference), so the
existing frontend (`lib/voiceLive.ts` + `components/VoiceAvatar.tsx`) works
without modification.

What replaced what:
  - The 300-line hand-rolled Voice Live relay is gone.
  - Session config + persona/instructions are built via `services/voice_live`
    (kept for its persona helpers) and consumed by the Pipecat pipeline.
  - Interruption / barge-in is now driven by the Indigo Azure Voice Live
    plugin (proper server-side response.cancel on VAD SPEECH_STARTED), not by
    ad-hoc `response.cancel` sends in the router.
"""

from __future__ import annotations

import json

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from loguru import logger
from pipecat.pipeline.runner import PipelineRunner

from app.config import settings
from app.pipecat.pipeline_factory import build_pipeline, make_transport
from app.prompts.builders import (
    build_product_qa_instructions,
    build_verification_instructions,
)
from app.services import customers, guardrails, pivc as pivc_service, sample_docs
from app.services.voice_live import (
    FINISH_TOOL_NAME,
    _qa_instructions,
    _scripted_instructions,
)

router = APIRouter(prefix="/api/kyc", tags=["voice-live"])


async def _load_brief(doc_id: str | None, customer_name: str | None, language):
    """Reuse the existing grounding: a selected sample PDF wins, else the
    customer's onboarded policy. Returns (brief, first_name)."""
    customer = await customers.get_by_name(customer_name) if customer_name else None
    brief = None
    if doc_id:
        brief = await sample_docs.get_brief(doc_id, language)
    if (not brief or not brief.get("questions")) and customer is not None:
        brief = await customers.get_policy_brief(customer, language)
    # Prefer the onboarded record, but ALWAYS fall back to what the customer
    # typed at the start screen. Leaving this None meant the only name the model
    # could see was the policy holder's name in the document facts — so it
    # addressed the caller as whoever the sample PDF belongs to.
    first_name = getattr(customer, "first_name", None) if customer else None
    if not first_name and customer_name:
        first_name = str(customer_name).strip().split()[0] or None
    n_questions = len((brief or {}).get("questions") or [])
    n_facts = len((brief or {}).get("facts") or [])
    summary = (brief or {}).get("summary") or ""
    if n_questions:
        logger.info(
            "Policy brief loaded: questions={} facts={} summary_chars={} (doc_id={}, customer={}).",
            n_questions, n_facts, len(summary), doc_id, customer_name,
        )
        # Full curated questions — visible so we know exactly what the LLM will ask.
        for i, q in enumerate((brief or {}).get("questions") or [], 1):
            logger.info("  Q{}: {}", i, q)
    else:
        logger.error(
            "Policy brief has NO curated questions (doc_id={}, customer={}, "
            "customer_found={}) — the avatar will have nothing to ask.",
            doc_id, customer_name, customer is not None,
        )
    return brief, first_name


@router.websocket("/voice-live")
async def voice_live(ws: WebSocket) -> None:
    await ws.accept()

    if not settings.voice_live_enabled:
        await ws.send_json(
            {"type": "error", "message": "Voice Live is not configured."}
        )
        await ws.close()
        return

    # Handshake: the first frame must be `start` (same as before).
    try:
        first = await ws.receive_json()
    except (WebSocketDisconnect, json.JSONDecodeError, KeyError):
        await ws.close()
        return
    if first.get("type") != "start":
        await ws.send_json({"type": "error", "message": "Expected 'start' first."})
        await ws.close()
        return

    language = first.get("language")
    gender = first.get("gender")
    avatar_name = first.get("avatar_name")
    doc_id = first.get("doc_id")
    customer_name = first.get("customer_name")
    logger.info("=" * 78)
    logger.info(
        "Voice session START: language={} gender={} avatar={} doc_id={} customer={}",
        language, gender, avatar_name, doc_id, customer_name,
    )
    logger.info("=" * 78)
    brief, first_name = await _load_brief(doc_id, customer_name, language)

    # System prompt for the initial (scripted) mode. The frontend state machine
    # sends `speak` frames for greeting/consent/capture lines; the persona
    # instructions tell the model to repeat them verbatim.
    scripted_prompt = _scripted_instructions(language, avatar_name, gender)
    logger.info(
        "Initial SYSTEM prompt ({} chars) — sent to Azure as `instructions=`:",
        len(scripted_prompt),
    )
    for line in scripted_prompt.split("\n"):
        logger.info("  | {}", line)

    # Admin question guardrails are fetched ONCE at session start and closed
    # over — the transport calls the nudge builder synchronously, so we can't
    # await here. Guardrails are admin-config anyway; refreshing mid-call would
    # be surprising for the customer mid-Q&A.
    try:
        qa_guardrails = await guardrails.active_text("question") or ""
    except Exception as exc:  # noqa: BLE001
        logger.warning("Guardrails fetch failed (using none): {}", exc)
        qa_guardrails = ""
    if qa_guardrails:
        logger.info(
            "Q&A guardrails ({} chars, applied at begin_qa):",
            len(qa_guardrails),
        )
        for line in qa_guardrails.split("\n"):
            logger.info("  | {}", line)
    else:
        logger.info("Q&A guardrails: (none)")

    # --- PIVC ---------------------------------------------------------
    # When the customer has the declared data on file we run the Pre-Issuance
    # Verification Call script (identity checks + product confirmations) instead
    # of the policy-brief recall quiz. Both paths reuse the same begin_qa frame,
    # so the frontend only has to know which one is active.
    customer_record = (
        await customers.get_by_name(customer_name) if customer_name else None
    )
    pivc_context = pivc_service.build_context(
        customer_record,
        brief,
        agent_name=avatar_name or "your verification assistant",
        insurer_name="Axis Max Life Insurance",
        customer_name=customer_name or "",
    )
    pivc_ready, pivc_reasons = pivc_service.pivc_available(pivc_context)
    if pivc_ready:
        logger.info(
            "PIVC mode ACTIVE: {} identity question(s), {} product declaration(s)",
            len(pivc_service.answerable_verification_questions(pivc_context)),
            len(pivc_service.answerable_product_questions(pivc_context)),
        )
        if qa_guardrails:
            # A guardrail can suppress a declaration, and these are regulatory
            # disclosures — record exactly which rules were in force on this
            # call so the transcript can be reconciled with them later.
            logger.warning(
                "PIVC call is running WITH admin guardrails in force; a rule "
                "may suppress a mandated declaration. Rules applied:"
            )
            for line in qa_guardrails.split("\n"):
                logger.warning("  | {}", line)
    else:
        logger.info(
            "PIVC mode unavailable ({}) - using the policy-brief questions",
            "; ".join(pivc_reasons),
        )

    def _verification_nudge() -> str:
        """PIVC step 2 - identity questions, cleared at two correct."""
        questions = pivc_service.answerable_verification_questions(pivc_context)
        nudge = build_verification_instructions(
            pivc_context, questions, qa_guardrails
        )
        logger.info(
            "PIVC verification nudge built ({} chars, {} questions)",
            len(nudge),
            len(questions),
        )
        return nudge

    def _qa_nudge() -> str:
        """Called on `begin_qa` — returns the full Q&A-mode system directive
        (persona + curated questions + facts + finish contract)."""
        if pivc_ready:
            questions = pivc_service.answerable_product_questions(pivc_context)
            nudge = build_product_qa_instructions(
                pivc_context, questions, qa_guardrails
            )
            logger.info(
                "PIVC product nudge built ({} chars, {} declarations)",
                len(nudge),
                len(questions),
            )
            return nudge
        nudge = _qa_instructions(
            language, brief, first_name, qa_guardrails, avatar_name, gender
        )
        logger.info(
            "Q&A NUDGE built ({} chars) — will be pushed as system message on begin_qa:",
            len(nudge),
        )
        for line in nudge.split("\n"):
            logger.info("  | {}", line)
        return nudge

    # Tool definition — the plugin uses OpenAI-style function tools.
    tools = [{
        "type": "function",
        "function": {
            "name": FINISH_TOOL_NAME,
            "description": (
                "End the POLICY VERIFICATION Q&A phase and hand off to the "
                "closing screen. ONLY call this when ALL of the following are "
                "true: (a) the app has switched you into Q&A mode "
                "(you'll know because a system message told you to start "
                "asking the curated policy questions), (b) you have asked at "
                "least the curated questions in order, (c) you have entered "
                "the open-floor 'any other questions?' phase, and (d) the "
                "customer has EXPLICITLY said they have no more questions "
                "(e.g. 'no', \"that's all\", 'I'm done'). NEVER call this "
                "during the greeting, consent, PAN capture, Aadhaar capture, "
                "or any scripted line — those phases are handled by the app "
                "and this tool has no meaning there."
            ),
            "parameters": {"type": "object", "properties": {}},
        },
    }]

    # No curated questions => this session cannot verify anything. The browser
    # is told at begin_qa so it doesn't file the result as a successful KYC.
    has_questions = pivc_ready or bool((brief or {}).get("questions"))
    VERIFICATION_TOOL_NAME = "verification_done"
    if pivc_ready:
        tools.append({
            "type": "function",
            "function": {
                "name": VERIFICATION_TOOL_NAME,
                "description": (
                    "Call this ONCE, during the identity-verification step, as "
                    "soon as TWO of the identity questions have been answered "
                    "CORRECTLY. Do not call it before two are correct, do not "
                    "call it during the greeting or the product declarations, "
                    "and do not tell the customer you are calling it."
                ),
                "parameters": {"type": "object", "properties": {}},
            },
        })

    transport = make_transport(
        ws,
        qa_nudge_builder=_qa_nudge,
        qa_available=has_questions,
        verification_nudge_builder=_verification_nudge if pivc_ready else None,
    )

    # Deferred send handle — the finish tool fires from inside the LLM's tool
    # loop, which runs before we've returned control to the WS handler; a plain
    # closure over `transport.send` is safe because it just awaits `ws.send_json`.
    async def _on_finish():
        logger.info("Tool call: finish_discussion fired -> qa_done to browser")
        await transport.send({"type": "qa_done"})

    async def _on_verification_done():
        logger.info("Tool call: verification_done fired -> browser")
        await transport.send({"type": "verification_done"})

    built = build_pipeline(
        transport=transport,
        system_prompt=scripted_prompt,
        tools=tools,
        language=language,
        gender=gender,
        finish_tool_name=FINISH_TOOL_NAME,
        on_finish_discussion=_on_finish,
        verification_tool_name=VERIFICATION_TOOL_NAME if pivc_ready else None,
        on_verification_done=_on_verification_done if pivc_ready else None,
    )

    runner = PipelineRunner(handle_sigint=False)
    logger.info("Pipeline starting (runner.run)")
    try:
        await runner.run(built.task)
        logger.info("Pipeline completed cleanly")
    except Exception as exc:  # noqa: BLE001
        logger.exception("Voice Live pipeline error: {}", exc)
        try:
            await ws.send_json({"type": "error", "message": "Voice session failed."})
        except Exception:  # noqa: BLE001
            pass
    finally:
        try:
            await built.task.cancel()
        except Exception:  # noqa: BLE001
            pass
        try:
            await ws.close()
        except Exception:  # noqa: BLE001
            pass
        logger.info("=" * 78)
        logger.info("Voice session END (customer={})", customer_name)
        logger.info("=" * 78)
