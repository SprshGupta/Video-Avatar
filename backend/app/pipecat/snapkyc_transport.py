"""SnapKYC WebSocket transport for Pipecat.

Preserves the wire protocol the current frontend (`lib/voiceLive.ts` +
`components/VoiceAvatar.tsx`) already speaks, so migrating to a Pipecat
pipeline does NOT force a frontend change:

    Browser -> backend
      {"type":"start", "language", "gender", "doc_id", "customer_name"}  (first)
      {"type":"speak", "text"}         scripted line, said verbatim
      {"type":"begin_verification"}    PIVC step 2 - identity questions
      {"type":"begin_qa"}              switch to model-driven policy Q&A
      {"type":"interrupt"}             barge-in
      {"type":"stop"}                  end session
      <binary frame>                   raw PCM16 24kHz mono mic audio

    backend -> browser
      {"type":"ready"}
      {"type":"audio", "audio": <b64>}
      {"type":"audio_done"}
      {"type":"user_transcript", "text"}
      {"type":"avatar_transcript", "text"}
      {"type":"qa_done"}
      {"type":"error", "message"}

Input side (`SnapKYCInputTransport`) reads the WebSocket and pushes:
  - InputAudioRawFrame for binary PCM (fed to Azure Voice Live)
  - Directly calls llm.speak_verbatim(text) for scripted `speak`
    (response.create + instructions override — LLM can't paraphrase)
  - Directly calls llm.switch_to_qa(nudge) for `begin_qa`
    (update_instructions + reconnect — full QA-mode system prompt swap)
  - InterruptionFrame for `interrupt`
  - EndFrame for `stop`

Output side (`SnapKYCOutputTransport`) intercepts pipeline frames and emits:
  - TTSAudioRawFrame -> {"type":"audio", "audio": base64}
  - TTSStoppedFrame  -> {"type":"audio_done"}
  - TranscriptionFrame (user STT) -> {"type":"user_transcript"}
  - LLMFullResponseEndFrame (buffered assistant text) -> {"type":"avatar_transcript"}

The `finish_discussion` tool -> `qa_done` mapping is wired at the router
level (register_function callback) so the tool result still flows back to
the LLM cleanly.
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
from typing import Any, Callable, Optional

from fastapi import WebSocket
from fastapi.websockets import WebSocketDisconnect
from loguru import logger

from pipecat.frames.frames import (
    CancelFrame,
    EndFrame,
    ErrorFrame,
    Frame,
    InputAudioRawFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMTextFrame,
    OutputAudioRawFrame,
    StartFrame,
    TranscriptionFrame,
    TTSStoppedFrame,
    TTSTextFrame,
)
from pipecat.processors.frame_processor import FrameDirection
from pipecat.transports.base_input import BaseInputTransport
from pipecat.transports.base_output import BaseOutputTransport
from pipecat.transports.base_transport import BaseTransport, TransportParams

# HeyGen's fixed sample rate; the browser mic is already resampled to this and
# the avatar-side PCM is emitted at this rate.
SAMPLE_RATE_HZ = 24000


class SnapKYCTransportParams(TransportParams):
    """Transport params — audio in/out are always on for SnapKYC voice calls."""

    audio_in_enabled: bool = True
    audio_out_enabled: bool = True
    audio_in_sample_rate: int = SAMPLE_RATE_HZ
    audio_out_sample_rate: int = SAMPLE_RATE_HZ


# ---------------------------------------------------------------- Input side

class SnapKYCInputTransport(BaseInputTransport):
    """Reads mic PCM (binary WS frames) and control JSON from the browser.

    The `qa_nudge_builder` is called on `begin_qa` to produce the QA-mode
    system message (persona + curated questions + finish tool contract). It's
    passed in so this transport stays free of persona/policy knowledge."""

    def __init__(
        self,
        ws: WebSocket,
        params: SnapKYCTransportParams,
        qa_nudge_builder: Callable[[], str],
        speak_verbatim: Optional[Callable[[str], Any]] = None,
        switch_to_qa: Optional[Callable[[str], Any]] = None,
        qa_available: bool = True,
        verification_nudge_builder: Optional[Callable[[], str]] = None,
        **kwargs,
    ):
        super().__init__(params, **kwargs)
        self._ws = ws
        self._params = params
        self._qa_nudge_builder = qa_nudge_builder
        # PIVC step 2 instructions; None when this session is not a PIVC.
        self._verification_nudge_builder = verification_nudge_builder
        # False when the policy brief produced no curated questions. The Q&A
        # still runs (the model says one honest line and finishes), but the
        # browser must know nothing was actually verified so it doesn't file
        # the session as a successful KYC.
        self._qa_available = qa_available
        # `speak_verbatim(text)` -> awaitable. Force Voice Live to read `text`
        # word-for-word via response.create + instructions override.
        self._speak_verbatim = speak_verbatim
        # `switch_to_qa(nudge)` -> awaitable. Swap session instructions to
        # Q&A mode + auto-fire first curated question.
        self._switch_to_qa = switch_to_qa
        self._read_task: Optional[asyncio.Task] = None
        self._stopped = False

    async def start(self, frame: StartFrame):
        await super().start(frame)
        if self._read_task is None:
            self._read_task = asyncio.create_task(self._read_loop())
        await self.set_transport_ready(frame)

    async def stop(self, frame: EndFrame):
        await super().stop(frame)
        await self._cancel_reader()

    async def cancel(self, frame: CancelFrame):
        await super().cancel(frame)
        await self._cancel_reader()

    async def _cancel_reader(self):
        self._stopped = True
        if self._read_task and not self._read_task.done():
            self._read_task.cancel()

    async def _read_loop(self):
        while not self._stopped:
            try:
                msg = await self._ws.receive()
            except (WebSocketDisconnect, RuntimeError):
                return
            if msg.get("type") == "websocket.disconnect":
                return

            # Binary frame => raw PCM16 mono, HeyGen sample rate.
            data_bytes = msg.get("bytes")
            if data_bytes is not None:
                await self.push_audio_frame(
                    InputAudioRawFrame(
                        audio=data_bytes,
                        sample_rate=self._params.audio_in_sample_rate,
                        num_channels=1,
                    )
                )
                continue

            text = msg.get("text")
            if not text:
                continue
            try:
                payload = json.loads(text)
            except json.JSONDecodeError:
                continue

            await self._handle_control(payload)

    async def _handle_control(self, payload: dict) -> None:
        kind = payload.get("type")

        if kind == "speak":
            line = (payload.get("text") or "").strip()
            if not line:
                logger.warning("Browser -> speak but text is empty; ignoring")
                return
            logger.info("-" * 60)
            logger.info("Browser -> speak (script, {} chars):", len(line))
            for l in line.split("\n"):
                logger.info("  | {}", l)
            # DIRECT ROUTE — bypass the LLM's discretion entirely.
            # `_speak_verbatim` calls Azure Voice Live's `response.create` with
            # an `instructions=` override, so the model receives just one
            # directive: read this text word-for-word. No paraphrasing,
            # no improvising a KYC greeting from scratch.
            if self._speak_verbatim is None:
                logger.error(
                    "speak_verbatim callback not wired — cannot deliver scripted "
                    "line; the LLM would improvise instead. Check pipeline_factory."
                )
                return
            logger.info("Calling llm.speak_verbatim(text) — Azure response.create with instructions override")
            try:
                result = self._speak_verbatim(line)
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:  # noqa: BLE001
                logger.exception("speak_verbatim failed: {}", exc)

        elif kind == "begin_verification":
            # PIVC step 2. Same mechanism as begin_qa (swap the session's system
            # instructions) but a different contract: ask identity questions,
            # stop at two correct, never reveal an expected answer.
            logger.info("=" * 60)
            logger.info("Browser -> begin_verification (PIVC identity questions)")
            logger.info("=" * 60)
            nudge = (
                self._verification_nudge_builder()
                if self._verification_nudge_builder
                else ""
            )
            if not nudge:
                logger.error(
                    "begin_verification with no nudge - identity step skipped. "
                    "Check that the customer has expected answers on file."
                )
                return
            if self._switch_to_qa is None:
                logger.error("switch_to_qa callback not wired; cannot verify.")
                return
            try:
                result = self._switch_to_qa(nudge)
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:  # noqa: BLE001
                logger.exception("begin_verification failed: {}", exc)

        elif kind == "begin_qa":
            logger.info("=" * 60)
            logger.info("Browser -> begin_qa (switching model to Q&A mode)")
            logger.info("=" * 60)
            # DIRECT ROUTE — call the plugin's update_instructions() via the
            # switch_to_qa callback. update_instructions() sets the new system
            # prompt AND reconnects, so the LLM comes back with Q&A rules in
            # force. `_run_llm_when_session_ready=True` in the callback makes
            # it auto-fire the first curated question after reconnect.
            if not self._qa_available:
                # No curated questions exist, so this session cannot verify
                # anything. Tell the browser up front — otherwise the model says
                # its one honest line, calls finish_discussion, and the frontend
                # cheerfully reports "verification complete" for a session that
                # asked nothing.
                logger.error(
                    "begin_qa with NO curated questions — notifying browser "
                    "(qa_unavailable); this session verifies nothing."
                )
                await self._safe_send_json({"type": "qa_unavailable"})
            nudge = self._qa_nudge_builder() or ""
            if not nudge:
                logger.warning("QA nudge is EMPTY — check policy brief loading")
                return
            if self._switch_to_qa is None:
                logger.error(
                    "switch_to_qa callback not wired — cannot enter Q&A mode. "
                    "Check pipeline_factory."
                )
                return
            logger.info("Calling llm.switch_to_qa(nudge) — update_instructions + reconnect")
            try:
                result = self._switch_to_qa(nudge)
                if inspect.isawaitable(result):
                    await result
            except Exception as exc:  # noqa: BLE001
                logger.exception("switch_to_qa failed: {}", exc)

        elif kind == "interrupt":
            logger.info("Browser -> interrupt (pushing InterruptionFrame)")
            await self.push_frame(InterruptionFrame())

        elif kind == "stop":
            logger.info("Browser -> stop (ending pipeline)")
            self._stopped = True
            await self.push_frame(EndFrame())

        else:
            logger.warning("Browser sent unknown control type: {}", kind)

    async def _safe_send_json(self, data: dict) -> None:
        """Send a control frame from the INPUT side (the output transport owns
        the frame-driven sends; this is for handshake-level notifications)."""
        try:
            await self._ws.send_json(data)
        except (WebSocketDisconnect, RuntimeError):
            pass
        except Exception as exc:  # noqa: BLE001
            logger.warning("qa_unavailable send failed: {}", exc)


# --------------------------------------------------------------- Output side

class SnapKYCOutputTransport(BaseOutputTransport):
    """Serialises pipeline frames back onto the browser WebSocket."""

    def __init__(self, ws: WebSocket, params: SnapKYCTransportParams, **kwargs):
        super().__init__(params, **kwargs)
        self._ws = ws
        self._ready_sent = False
        # Late-bound (the LLM is built after the transport); used only to read
        # the response.create timestamp for the time-to-first-audio metric.
        self._llm: Any = None
        # Two separate buffers for the two Voice Live streams we can observe:
        #   - _tts_buf: text of what TTS is ACTUALLY speaking (RESPONSE_AUDIO_
        #     TRANSCRIPT_DELTA -> TTSTextFrame). This is the source of truth
        #     for `avatar_transcript` we send to the browser, since it's what
        #     the customer HEARS.
        #   - _llm_buf: text the LLM PLANNED to output (RESPONSE_TEXT_DELTA
        #     -> LLMTextFrame). Kept only for diagnostics — if _tts_buf and
        #     _llm_buf diverge, Voice Live's TTS is paraphrasing / mispronouncing.
        self._tts_buf: list[str] = []
        self._llm_buf: list[str] = []
        # Chunk counter for the current utterance — reset on TTSStoppedFrame /
        # InterruptionFrame; used to log a compact summary per utterance instead
        # of one line per PCM chunk (which fire ~50x/second).
        self._utterance_chunks = 0

    async def start(self, frame: StartFrame):
        await super().start(frame)
        await self.set_transport_ready(frame)
        if not self._ready_sent:
            self._ready_sent = True
            logger.info("Transport READY -> sending ready to browser")
            await self._safe_send({"type": "ready"})

    async def write_audio_frame(self, frame: OutputAudioRawFrame) -> bool:
        # Base64 PCM chunk of the avatar's speech -> frontend HeyGen.repeatAudio.
        # Log only the FIRST chunk of each utterance so we can see the avatar
        # started speaking without spamming the log with ~50 lines/sec.
        if self._utterance_chunks == 0:
            # Time-to-first-audio: how long Azure took between accepting the
            # response.create and emitting the first PCM. This is the number to
            # watch when the avatar feels slow to start — it isolates Azure's
            # synthesis latency (which the HD "Dragon" voices increase) from our
            # own connect/session-setup time.
            sent_at = getattr(self._llm, "_snapkyc_response_sent_at", None)
            if sent_at is not None:
                logger.info(
                    "TIMING: time-to-first-audio {:.2f}s (response.create -> first PCM)",
                    asyncio.get_event_loop().time() - sent_at,
                )
                self._llm._snapkyc_response_sent_at = None
            logger.info("Avatar SPEAKING (first PCM chunk out)")
        self._utterance_chunks += 1
        b64 = base64.b64encode(bytes(frame.audio)).decode("ascii")
        await self._safe_send({"type": "audio", "audio": b64})
        return True

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)

        # `TranscriptionFrame` = finalised user STT (RESPONSE_INPUT_AUDIO_
        # TRANSCRIPTION_COMPLETED from Azure).
        if isinstance(frame, TranscriptionFrame):
            if frame.text:
                logger.info("┌─ USER said (STT final, {} chars):", len(frame.text))
                for l in frame.text.split("\n"):
                    logger.info("│  {}", l)
                logger.info("└─")
                await self._safe_send({"type": "user_transcript", "text": frame.text})
            else:
                logger.debug("TranscriptionFrame with empty text (skipped)")

        # `TTSTextFrame` = Azure's transcript of the AUDIO it is speaking, i.e.
        # what the customer actually hears. This is the source of truth for
        # `avatar_transcript` on the browser.
        elif isinstance(frame, TTSTextFrame):
            if frame.text:
                self._tts_buf.append(frame.text)

        # `LLMTextFrame` = the LLM's PLANNED text output. Kept only for
        # divergence diagnostics (if TTS says something different from what
        # the LLM planned, we log both at end-of-response to spot the drift).
        elif isinstance(frame, LLMTextFrame):
            if frame.text:
                self._llm_buf.append(frame.text)

        elif isinstance(frame, LLMFullResponseEndFrame):
            tts_text = "".join(self._tts_buf).strip()
            llm_text = "".join(self._llm_buf).strip()
            self._tts_buf.clear()
            self._llm_buf.clear()

            # Primary: what was actually spoken (from TTS transcript).
            if tts_text:
                logger.info("┌─ AVATAR said [TTS transcript, {} chars]:", len(tts_text))
                for l in tts_text.split("\n"):
                    logger.info("│  {}", l)
                logger.info("└─")
                await self._safe_send({"type": "avatar_transcript", "text": tts_text})

            # Divergence check — if the LLM's planned text differs from what
            # TTS actually spoke, log both so we can see WHERE names/words
            # got substituted (LLM paraphrased vs TTS pronounced differently).
            if llm_text and llm_text != tts_text:
                logger.warning(
                    "!! LLM/TTS divergence detected — LLM planned {} chars, "
                    "TTS spoke {} chars",
                    len(llm_text), len(tts_text),
                )
                logger.warning("┌─ LLM PLANNED (what model output):")
                for l in llm_text.split("\n"):
                    logger.warning("│  {}", l)
                logger.warning("└─")
            elif not tts_text and llm_text:
                # No TTS transcript but LLM had text — fall back to LLM text
                # so the browser sees something rather than nothing.
                logger.warning(
                    "TTS transcript empty; falling back to LLM planned text "
                    "for avatar_transcript ({} chars)", len(llm_text),
                )
                await self._safe_send({"type": "avatar_transcript", "text": llm_text})

        elif isinstance(frame, ErrorFrame):
            # Without this a failure to reach Azure Voice Live was completely
            # invisible: the transport had already told the browser "ready"
            # (transport-level, not Azure-level), so the UI sat showing
            # "listening" forever with no voice and no explanation.
            detail = getattr(frame, "error", None) or str(frame)
            logger.error("Pipeline ErrorFrame -> notifying browser: {}", detail)
            await self._safe_send(
                {
                    "type": "error",
                    "message": (
                        "The voice assistant could not connect. Please try "
                        "again, or contact support if this continues."
                    ),
                }
            )

        elif isinstance(frame, TTSStoppedFrame):
            logger.info(
                "Avatar STOPPED speaking (utterance chunks={})",
                self._utterance_chunks,
            )
            self._utterance_chunks = 0
            await self._safe_send({"type": "audio_done"})
        elif isinstance(frame, InterruptionFrame):
            # Server-side VAD (or a browser-initiated interrupt) cancelled the
            # in-flight response. Tell the browser to clear its HeyGen
            # playback queue — otherwise the avatar keeps talking off
            # already-buffered PCM for a second or two.
            #
            # DELIBERATELY do NOT send `audio_done` here — the frontend's
            # state machine advances on audio_done, and interruption is NOT
            # "avatar finished this scripted line". Sending both caused the
            # flow to jump forward every time the user spoke.
            logger.info(
                "Interruption -> notifying browser (clear playback, chunks played={})",
                self._utterance_chunks,
            )
            self._utterance_chunks = 0
            await self._safe_send({"type": "interrupted"})
            self._tts_buf.clear()
            self._llm_buf.clear()

    async def _safe_send(self, data: dict) -> None:
        try:
            await self._ws.send_json(data)
        except (WebSocketDisconnect, RuntimeError):
            pass
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"SnapKYC WS send failed: {exc}")


# ---------------------------------------------------------------- Transport

class SnapKYCTransport(BaseTransport):
    """Ties the browser WebSocket to a Pipecat pipeline.

    Usage in the router:
        transport = SnapKYCTransport(ws, params=..., qa_nudge_builder=...)
        pipeline = Pipeline([transport.input(), ..., transport.output()])
    """

    def __init__(
        self,
        ws: WebSocket,
        params: SnapKYCTransportParams,
        qa_nudge_builder: Callable[[], str],
        speak_verbatim: Optional[Callable[[str], Any]] = None,
        switch_to_qa: Optional[Callable[[str], Any]] = None,
        qa_available: bool = True,
        verification_nudge_builder: Optional[Callable[[], str]] = None,
    ):
        super().__init__()
        self._ws = ws
        self._params = params
        self._qa_nudge_builder = qa_nudge_builder
        self._qa_available = qa_available
        self._verification_nudge_builder = verification_nudge_builder
        self._speak_verbatim = speak_verbatim
        self._switch_to_qa = switch_to_qa
        self._input: Optional[SnapKYCInputTransport] = None
        self._output: Optional[SnapKYCOutputTransport] = None
        self._llm: Any = None

    def set_speak_verbatim(self, cb: Callable[[str], Any]) -> None:
        """Late-bind the speak_verbatim callback — used because the LLM
        service is constructed AFTER the transport (transport.input() is
        needed to build the pipeline that owns the LLM)."""
        self._speak_verbatim = cb
        if self._input is not None:
            self._input._speak_verbatim = cb

    def set_switch_to_qa(self, cb: Callable[[str], Any]) -> None:
        """Late-bind the switch_to_qa callback — called on {"type":"begin_qa"}."""
        self._switch_to_qa = cb
        if self._input is not None:
            self._input._switch_to_qa = cb

    def set_llm(self, llm: Any) -> None:
        """Late-bind the LLM service so the output side can report timings."""
        self._llm = llm
        if self._output is not None:
            self._output._llm = llm

    def input(self) -> SnapKYCInputTransport:
        if self._input is None:
            self._input = SnapKYCInputTransport(
                self._ws,
                self._params,
                self._qa_nudge_builder,
                speak_verbatim=self._speak_verbatim,
                switch_to_qa=self._switch_to_qa,
                qa_available=self._qa_available,
                verification_nudge_builder=self._verification_nudge_builder,
            )
        return self._input

    def output(self) -> SnapKYCOutputTransport:
        if self._output is None:
            self._output = SnapKYCOutputTransport(self._ws, self._params)
            self._output._llm = self._llm
        return self._output

    async def send(self, data: dict) -> None:
        """Escape hatch for the router to push frontend messages (e.g. qa_done
        emitted by the finish_discussion tool handler) without going through a
        frame."""
        try:
            await self._ws.send_json(data)
        except (WebSocketDisconnect, RuntimeError):
            pass
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"SnapKYC transport send failed: {exc}")
