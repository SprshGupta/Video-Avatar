###### sample rate issue for PNR ########
"""Azure Voice Live API service implementation for Pipecat.

Drop-in replacement for AzureRealtimeBetaLLMService using Azure's
fully-managed Voice Live speech-to-speech API.

Interruption handling (minimal approach):
  - On SPEECH_STARTED, if bot is responding, cancel the server-side
    response and push an interruption frame through the pipeline.
  - On SPEECH_STOPPED, do NOT manually create a new response — the
    server-side VAD handles that automatically.

Supported parameters (via InputParams):
  - echo_cancellation / echo_cancellation_type
  - noise_reduction / noise_reduction_type
  - turn_detection_type (e.g. "azure_semantic_vad_multilingual")
  - vad (threshold, prefix_padding_ms, silence_duration_ms, speech_duration_ms)
  - transcription_model ("azure-speech" or "whisper-1")
  - transcription_language (e.g. "en-IN,hi-IN")
  - input_language (e.g. "hi-IN" or "en-IN,hi-IN")
  - input_audio_format ("pcm16", "g711_ulaw", "g711_alaw")
  - input_audio_sampling_rate (8000, 16000, 24000)
  - output_audio_format ("pcm16", "pcm16-8000hz", "pcm16-16000hz", "g711_ulaw", "g711_alaw")
  - EOU detection (remove_filler_words, eou_threshold, eou_timeout)
"""

from __future__ import annotations

import asyncio
import base64
import json
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Union

from loguru import logger
from pydantic import BaseModel, Field

from pipecat.frames.frames import (
    CancelFrame,
    EndFrame,
    Frame,
    InputAudioRawFrame,
    InputTextRawFrame,
    InterruptionFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMMessagesAppendFrame,
    LLMSetToolsFrame,
    LLMTextFrame,
    StartFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    TTSStartedFrame,
    TTSStoppedFrame,
    TTSTextFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
)
from pipecat.processors.aggregators.openai_llm_context import (
    OpenAILLMContext,
    OpenAILLMContextFrame,
)
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.llm_service import FunctionCallParams, LLMService

# Conditional imports — handle differences across Pipecat versions
try:
    from pipecat.frames.frames import AggregationType
    HAS_AGGREGATION_TYPE = True
except ImportError:
    HAS_AGGREGATION_TYPE = False

try:
    from pipecat.frames.frames import LLMContextFrame
    HAS_LLM_CONTEXT_FRAME = True
except ImportError:
    HAS_LLM_CONTEXT_FRAME = False

try:
    from pipecat.processors.aggregators.llm_context import LLMContext
    from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
    from pipecat.processors.aggregators.llm_response import (
        LLMAssistantAggregatorParams,
        LLMUserAggregatorParams,
    )
    HAS_UNIVERSAL_AGGREGATOR = True
except ImportError:
    HAS_UNIVERSAL_AGGREGATOR = False

try:
    from pipecat.utils.time import time_now_iso8601
except ImportError:
    from datetime import datetime, timezone
    def time_now_iso8601():
        return datetime.now(timezone.utc).isoformat()

# Azure Voice Live SDK imports
try:
    from azure.core.credentials import AzureKeyCredential
    from azure.core.credentials_async import AsyncTokenCredential
    from azure.ai.voicelive.aio import connect as voicelive_connect
    from azure.ai.voicelive.models import (
        AudioEchoCancellation,
        AudioNoiseReduction,
        AudioInputTranscriptionOptions,
        AzureStandardVoice,
        FunctionCallOutputItem,
        FunctionTool,
        InputAudioFormat,
        ItemType,
        Modality,
        OutputAudioFormat,
        RequestSession,
        ServerEventType,
        ServerVad,
        Tool,
        ToolChoiceLiteral,
    )
except ModuleNotFoundError as e:
    logger.error(f"Exception: {e}")
    logger.error(
        "In order to use Azure Voice Live, you need to "
        "`pip install azure-ai-voicelive[aiohttp] azure-identity`."
    )
    raise Exception(f"Missing module: {e}")

# ── Semantic VAD classes (may not exist in older SDK versions) ──
try:
    from azure.ai.voicelive.models import AzureSemanticVadMultilingual
    HAS_SEMANTIC_VAD_MULTILINGUAL = True
except ImportError:
    HAS_SEMANTIC_VAD_MULTILINGUAL = False

try:
    from azure.ai.voicelive.models import AzureSemanticVad
    HAS_SEMANTIC_VAD = True
except ImportError:
    HAS_SEMANTIC_VAD = False

try:
    from azure.ai.voicelive.models import AzureSemanticVadEn
    HAS_SEMANTIC_VAD_EN = True
except ImportError:
    HAS_SEMANTIC_VAD_EN = False

# ── EOU Detection class (name changed across SDK versions) ──
_EouDetectionClass = None
try:
    from azure.ai.voicelive.models import EouDetection
    _EouDetectionClass = EouDetection
except ImportError:
    try:
        from azure.ai.voicelive.models import EOUDetection
        _EouDetectionClass = EOUDetection
    except ImportError:
        pass

if _EouDetectionClass:
    logger.debug(f"EOU Detection class available: {_EouDetectionClass.__name__}")
else:
    logger.debug("EOU Detection class not available in this SDK version")

# ────────────────────────────────────────────────────────────────
# ██ CHANGE 1: New EOU imports — EouThresholdLevel enum and
#              AzureSemanticDetectionMultilingual sub-class.
#              These are the CORRECT classes per Azure docs.
#              All wrapped in try/except — no effect if SDK lacks them.
# ────────────────────────────────────────────────────────────────
_EouThresholdLevel = None
try:
    from azure.ai.voicelive.models import EouThresholdLevel
    _EouThresholdLevel = EouThresholdLevel
    logger.debug("EouThresholdLevel enum available")
except ImportError:
    logger.debug("EouThresholdLevel enum not available in this SDK version")

_AzureSemanticDetectionMultilingual = None
try:
    from azure.ai.voicelive.models import AzureSemanticDetectionMultilingual
    _AzureSemanticDetectionMultilingual = AzureSemanticDetectionMultilingual
    logger.debug("AzureSemanticDetectionMultilingual class available")
except ImportError:
    logger.debug("AzureSemanticDetectionMultilingual class not available in this SDK version")
# ── END CHANGE 1 ──


# ─────────────────────────────────────────────────────────────
# Constants
# ─────────────────────────────────────────────────────────────

MAX_CONSECUTIVE_FAILURES = 3
CONNECTION_ESTABLISHED_THRESHOLD = 10.0

# Default output sample rate — used when output_audio_format is "pcm16" (24kHz)
DEFAULT_OUTPUT_SAMPLE_RATE = 24000

# Map output_audio_format strings to their actual sample rates
OUTPUT_FORMAT_SAMPLE_RATES = {
    "pcm16": 24000,
    "pcm16-8000hz": 8000,
    "pcm16-16000hz": 16000,
    "g711_ulaw": 8000,
    "g711_alaw": 8000,
}


# ─────────────────────────────────────────────────────────────
# Configuration
# ─────────────────────────────────────────────────────────────

class AzureVoiceLiveVADParams(BaseModel):
    """Voice Activity Detection parameters."""
    threshold: float = Field(default=0.5)
    prefix_padding_ms: int = Field(default=300)
    silence_duration_ms: int = Field(default=500)
    # ██ CHANGE 2: Added speech_duration_ms for short word detection ("Test", "Yes", "Ha")
    # Default None = not sent to SDK, model uses its own default.
    # Set to e.g. 10 in config to accept very short speech.
    speech_duration_ms: Optional[int] = None


class InputParams(BaseModel):
    """Input parameters for Azure Voice Live.

    All fields are optional with sensible defaults. Parameters that don't
    exist in older SDK versions are safely ignored during session setup.
    """
    # Echo cancellation
    echo_cancellation: bool = Field(default=True)
    echo_cancellation_type: str = Field(
        default="",
        description="Echo cancellation type, e.g. 'server_echo_cancellation'. Empty = SDK default."
    )

    # Noise reduction
    noise_reduction: bool = Field(default=True)
    noise_reduction_type: str = Field(default="azure_deep_noise_suppression")

    # Turn detection
    turn_detection_type: str = Field(
        default="",
        description="Turn detection type: 'azure_semantic_vad_multilingual', "
                    "'azure_semantic_vad', 'azure_semantic_vad_en', or empty for ServerVad."
    )

    # VAD params
    vad: Optional[AzureVoiceLiveVADParams] = Field(default=None)

    # Transcription
    enable_input_transcription: bool = Field(default=True)
    transcription_model: str = Field(
        default="whisper-1",
        description="ASR model: 'azure-speech' or 'whisper-1'"
    )
    transcription_language: str = Field(
        default="",
        description="Transcription language(s), e.g. 'en-IN,hi-IN' or 'hi-IN'"
    )
    transcription_phrase_list: Optional[List[str]] = Field(
        default=None,
        description="Phrase hints to bias azure-speech recognition (phrase_list on AudioInputTranscriptionOptions)"
    )

    # Input language (session-level)
    input_language: str = Field(
        default="",
        description="Input language for the session, e.g. 'hi-IN' or 'en-IN,hi-IN'"
    )

    # Input audio format and sampling rate
    input_audio_format: str = Field(
        default="pcm16",
        description="Input audio format: 'pcm16' (default), 'g711_ulaw', or 'g711_alaw'"
    )
    input_audio_sampling_rate: int = Field(
        default=24000,
        description="Input audio sampling rate: 8000 (telephony), 16000, or 24000 (web/default)"
    )

    # Output audio format
    output_audio_format: str = Field(
        default="pcm16",
        description="Output audio format: 'pcm16' (24kHz), 'pcm16-8000hz', 'pcm16-16000hz', "
                    "'g711_ulaw', 'g711_alaw'"
    )

    # EOU (End of Utterance) detection
    remove_filler_words: bool = Field(default=False)

    # ────────────────────────────────────────────────────────────────
    # ██ CHANGE 3: eou_threshold changed from float to str.
    #              Now uses EouThresholdLevel enum values: "low", "medium", "default", "high"
    #              OLD: eou_threshold: float = Field(default=0.01, ...)
    #              "low" = waits longer before deciding user is done (best for short inputs)
    # ────────────────────────────────────────────────────────────────
    eou_threshold: str = Field(
        default="low",
        description="EOU threshold level: 'low' (most patient, best for short inputs), "
                    "'medium', 'default', 'high' (cuts off fastest)"
    )
    # ── END CHANGE 3 ──

    eou_timeout: int = Field(
        default=2,
        description="Max seconds to wait for user to continue before forcing turn end."
    )

    # Catch-all for future/custom parameters
    extra: Optional[Dict[str, Any]] = Field(default_factory=dict)


@dataclass
class _VoiceLiveSettings:
    """Internal settings container."""
    model: str = "gpt-4.1"
    temperature: Optional[float] = None

    # Echo cancellation
    echo_cancellation: bool = True
    echo_cancellation_type: str = ""

    # Noise reduction
    noise_reduction: bool = True
    noise_reduction_type: str = "azure_deep_noise_suppression"

    # Turn detection
    turn_detection_type: str = ""

    # VAD
    vad: Optional[AzureVoiceLiveVADParams] = None

    # Transcription
    enable_input_transcription: bool = True
    transcription_model: str = "whisper-1"
    transcription_language: str = ""

    # Input language
    input_language: str = ""

    # Input audio
    input_audio_format: str = "pcm16"
    input_audio_sampling_rate: int = 24000

    # Output audio
    output_audio_format: str = "pcm16"

    # EOU detection
    remove_filler_words: bool = False
    # ██ CHANGE 4: eou_threshold changed from float to str to match InputParams
    # OLD: eou_threshold: float = 0.01
    eou_threshold: str = "low"
    # ── END CHANGE 4 ──
    eou_timeout: int = 2

    def validate_complete(self):
        """Validate settings are complete. Required by newer Pipecat LLMService."""
        pass

    def to_dict(self) -> Dict[str, Any]:
        """Convert to dict. May be required by some Pipecat versions."""
        from dataclasses import asdict
        return asdict(self)

    def __getattr__(self, name: str):
        """Gracefully handle attribute access for unknown fields."""
        if name.startswith("_"):
            raise AttributeError(name)
        logger.debug(f"_VoiceLiveSettings: unknown attribute accessed: {name}")
        return None


# ─────────────────────────────────────────────────────────────
# Main Service
# ─────────────────────────────────────────────────────────────

class AzureVoiceLiveLLMService(LLMService):
    """Pipecat LLMService for Azure Voice Live API.

    Pipeline::

        transport.input() → context_aggregator.user() →
        AzureVoiceLiveLLMService → metrics → transcript →
        transport.output() → context_aggregator.assistant()
    """

    def __init__(
        self,
        *,
        endpoint: str,
        credential: Union["AzureKeyCredential", "AsyncTokenCredential"],
        model: str = "gpt-4o",
        voice: str = "en-US-Ava:DragonHDLatestNeural",
        system_instruction: Optional[str] = None,
        instructions: Optional[str] = None,
        tools: Optional[List[dict]] = None,
        params: Optional[InputParams] = None,
        inference_on_context_initialization: bool = True,
        start_audio_paused: bool = False,
        temperature: Optional[float] = None,
        **kwargs,
    ):
        params = params or InputParams()

        super().__init__(**kwargs)

        self._settings = _VoiceLiveSettings(
            model=model,
            temperature=temperature,
            echo_cancellation=params.echo_cancellation,
            echo_cancellation_type=params.echo_cancellation_type,
            noise_reduction=params.noise_reduction,
            noise_reduction_type=params.noise_reduction_type,
            turn_detection_type=params.turn_detection_type,
            vad=params.vad,
            enable_input_transcription=params.enable_input_transcription,
            transcription_model=params.transcription_model,
            transcription_language=params.transcription_language,
            input_language=params.input_language,
            input_audio_format=params.input_audio_format,
            input_audio_sampling_rate=params.input_audio_sampling_rate,
            output_audio_format=params.output_audio_format,
            remove_filler_words=params.remove_filler_words,
            eou_threshold=params.eou_threshold,
            eou_timeout=params.eou_timeout,
        )

        self._endpoint = endpoint
        self._credential = credential
        self._voice = voice
        self._system_instruction = system_instruction or instructions or ""
        self._tools_from_init = tools
        # Names of tools to exclude from the next _setup_session() — used by the
        # dynamic-prompt state machine to hard-gate tools per call state (e.g. drop
        # retrieve_booking_by_pnr in AUTH so the LLM cannot re-invoke it).
        self._excluded_tools: set[str] = set()
        self._inference_on_context_initialization = inference_on_context_initialization
        self._audio_input_paused = start_audio_paused
        self._context: Optional[OpenAILLMContext] = None

        # Connection state
        self._connection = None
        self._connection_context_manager = None
        self._connection_task: Optional[asyncio.Task] = None
        self._session_ready = False
        self._disconnecting = False
        self._run_llm_when_session_ready = False
        self._setup_session_done = False          # True once _setup_session() has sent config to Azure
        self._needs_reconnect_on_session_ready = False  # Set when instructions updated after setup but before session ready
        # One-shot suppression for _send_function_output's response.create. Set by
        # state-switch tool wrappers in bot_fast_api.py BEFORE _switch_prompt_state,
        # cleared by _send_function_output after honoring it once. Stops the early
        # response.create on a not-yet-ready post-reconnect session — the SESSION_UPDATED
        # handler owns the single trigger via _create_initial_response().
        self._skip_next_function_response_create = False
        self._connect_gate: Optional[asyncio.Event] = None  # If set, _connect() is delayed until gate is open

        # Speech/response state
        self._user_is_speaking = False
        self._bot_is_responding = False
        self._bot_text_buffer = ""
        self._suppress_tts = False          # True once function call syntax detected in transcript stream
        self._transcript_buffer = ""        # Rolling buffer for function call pattern detection
        self._narration_detected = False    # True when narration pattern fired but no real function_call received yet
        self._transfer_speech_detected = False   # True when a transfer message was spoken but transfer_to_agent hasn't fired yet
        self._transfer_function_received = False # True when transfer_to_agent function_call item arrived this turn
        self._name_ack_detected = False          # True when "I have received your last name as" spoken but phonetic_name_match not yet received
        self._phonetic_match_received = False    # True when phonetic_name_match function call arrived this turn
        self._hold_short_detected = False        # True when MSG_HOLD_SHORT spoken — any tool call must follow in the same turn
        self._any_tool_received = False          # True when any structured function_call arrived this turn
        self._goodbye_detected = False           # True when MSG_GOODBYE spoken but disconnect_call not yet received
        self._disconnect_function_received = False  # True when disconnect_call function_call arrived this turn
        # Phrases spoken after capturing the last name — expect phonetic_name_match to follow in the same turn
        self._NAME_ACK_MARKERS = (
            "I have received your last name as",
            "मैंने आपका उपनाम",
        )
        # MSG_HOLD_SHORT text — any tool call must follow in the same response turn
        self._HOLD_SHORT_MARKERS = (
            "Please stay on the line while I check that for you",
            "कृपया लाइन पर बने रहें",
        )
        # Phrases that indicate MSG_GOODBYE has been spoken — used to detect post-goodbye narration
        self._GOODBYE_MARKERS = (
            "Have a pleasant journey", "pleasant journey", "pleasure assisting", "Thank you for contacting IndiGo",
            # Hindi MSG_GOODBYE equivalents
            "आपकी यात्रा शुभ हो", "सहायता करके खुशी हुई", "इंडिगो से संपर्क करने के लिए धन्यवाद",
        )
        # Substrings present in all MSG_TRANSFER_* and MSG_TRANSFER_MANIPULATION messages —
        # used to detect when the LLM spoke a transfer message but never invoked the tool
        self._TRANSFER_SPEECH_MARKERS = (
            "transfer you to an expert",
            "Transferring the call to an expert",
            "Transferring to an expert",
            "transfer this call",
            "transfer your call",
            # Hindi equivalents
            "विशेषज्ञ को ट्रांसफर",
            "विशेषज्ञ से जोड़",
        )
        # Patterns that indicate the LLM is narrating a tool call as text rather than calling it
        self._NARRATION_PATTERNS = (
            "[Calling ", "[calling ",
            "functions.", "functions\n", "(functions",  # Azure raw leakage variants
            "[Tool:", "[tool:",
            "Calling transfer_to_agent",               # bare narration without brackets
            "Calling disconnect_call",
            "Calling a human",                         # "Calling a human agent now..."
            "Now calling", "Connecting you now",
            "send_whatsapp_message(",                  # bare tool call syntax
            "transfer_to_agent(",
            "disconnect_call(",
            "retrieve_booking_by_pnr(",
            "{calling ",                               # JSON-style narration
            "(Transferring the call",                  # parenthetical narration
        )

        # Output sample rate — derived from output_audio_format
        self._output_sample_rate = OUTPUT_FORMAT_SAMPLE_RATES.get(
            params.output_audio_format, DEFAULT_OUTPUT_SAMPLE_RATE
        )

        # Input sample rate — what Voice Live expects
        self._input_sample_rate = params.input_audio_sampling_rate

        # Reconnection tracking
        self._consecutive_failures = 0
        self._connection_start_time = None

        # Function calling
        self._function_handlers: Dict[str, Callable] = {}
        self._pending_function_calls: Dict[str, Dict[str, Any]] = {}

        # Tool call watchdog — keyed by call_id
        # Populated at response.output_item.added (LLM decision = flag=true).
        # Cleared in pipecat_config.py right before the HTTP call (flag=false).
        # bot_fast_api.py monitors this dict and retries via _execute_function_call
        # if any entry sits for >3 s without being cleared.
        self._watchdog_pending: Dict[str, Dict[str, Any]] = {}

        # Barge-in suppression for critical tool calls
        # Set True when transfer_to_agent or disconnect_call is detected in the response —
        # barge-in cancel is blocked until the response completes to guarantee the tool fires.
        self._safety_tool_in_flight = False

        # Bookkeeping for ending gracefully
        self._end_frame_pending_bot_turn_finished: Optional[EndFrame] = None

        # Log effective settings
        logger.info(
            f"AzureVoiceLive initialized: model={model}, "
            f"turn_detection={params.turn_detection_type or 'server_vad'}, "
            f"transcription_model={params.transcription_model}, "
            f"transcription_language={params.transcription_language or 'auto'}, "
            f"input_language={params.input_language or 'default'}, "
            f"input_audio_format={params.input_audio_format}, "
            f"input_audio_sampling_rate={params.input_audio_sampling_rate}, "
            f"output_audio_format={params.output_audio_format}, "
            f"output_sample_rate={self._output_sample_rate}, "
            f"echo_cancellation_type={params.echo_cancellation_type or 'default'}, "
            f"noise_reduction_type={params.noise_reduction_type}, "
            f"eou_threshold={params.eou_threshold}, "
            f"eou_timeout={params.eou_timeout}, "
            f"remove_filler_words={params.remove_filler_words}, "
            f"semantic_vad_multilingual={'available' if HAS_SEMANTIC_VAD_MULTILINGUAL else 'not available'}, "
            f"eou_class={'available' if _EouDetectionClass else 'not available'}, "
            # ██ CHANGE 5: Log new EOU sub-class availability
            f"eou_semantic_detection_multilingual={'available' if _AzureSemanticDetectionMultilingual else 'not available'}, "
            f"eou_threshold_level={'available' if _EouThresholdLevel else 'not available'}"
            # ── END CHANGE 5 ──
        )

    # ─── Function Registration ────────────────────────────

    def register_function(self, name: str, handler: Callable):
        self._function_handlers[name] = handler
        logger.debug(f"Registered function handler: {name}")

    def can_generate_metrics(self) -> bool:
        return True

    def set_audio_input_paused(self, paused: bool):
        self._audio_input_paused = paused

    # ─── Lifecycle ────────────────────────────────────────

    async def start(self, frame: StartFrame):
        await super().start(frame)
        if self._connect_gate:
            # Don't block start() — StartFrame must reach ws_transport.output() so the
            # pipeline is fully started before the greeting audio arrives.
            # Schedule _connect() as a background task that waits for the gate.
            logger.info("Voice Live: deferred connect scheduled — waiting for on_open gate")
            self.create_task(self._deferred_connect())
        else:
            await self._connect()

    async def _deferred_connect(self):
        await self._connect_gate.wait()
        logger.info("Voice Live: connect gate opened — establishing Azure connection with correct instructions")
        await self._connect()

    async def stop(self, frame: EndFrame):
        await super().stop(frame)
        await self._disconnect()

    async def cancel(self, frame: CancelFrame):
        await super().cancel(frame)
        await self._disconnect()

    # ─── Frame Processing ─────────────────────────────────

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        if isinstance(frame, EndFrame):
            if self._bot_is_responding:
                logger.debug("Deferring EndFrame until bot turn is finished")
                self._end_frame_pending_bot_turn_finished = frame
                return

        await super().process_frame(frame, direction)

        if isinstance(frame, TranscriptionFrame):
            await self.push_frame(frame, direction)

        elif isinstance(frame, OpenAILLMContextFrame):
            await self._handle_context(frame.context)

        elif HAS_LLM_CONTEXT_FRAME and isinstance(frame, LLMContextFrame):
            await self._handle_context(frame.context)

        elif isinstance(frame, InputAudioRawFrame):
            if not hasattr(self, "_logged_input_rate"):
                incoming_rate = getattr(frame, "sample_rate", "unknown")
                logger.info(
                    f"First audio frame received: sample_rate={incoming_rate}, "
                    f"size={len(frame.audio)} bytes, "
                    f"expected_input_rate={self._input_sample_rate}"
                )
                self._logged_input_rate = True
            await self._send_user_audio(frame)
            await self.push_frame(frame, direction)

        elif isinstance(frame, InputTextRawFrame):
            await self.push_frame(frame, direction)

        elif isinstance(frame, InterruptionFrame):
            await self._handle_interruption()
            await self.push_frame(frame, direction)

        elif isinstance(frame, UserStartedSpeakingFrame):
            self._user_is_speaking = True
            await self.push_frame(frame, direction)

        elif isinstance(frame, UserStoppedSpeakingFrame):
            self._user_is_speaking = False
            await self.start_ttfb_metrics()
            await self.push_frame(frame, direction)

        elif isinstance(frame, (BotStartedSpeakingFrame, BotStoppedSpeakingFrame)):
            await self.push_frame(frame, direction)

        elif isinstance(frame, LLMMessagesAppendFrame):
            pass

        elif isinstance(frame, LLMSetToolsFrame):
            pass

        else:
            await self.push_frame(frame, direction)

    # ─── Interruption ─────────────────────────────────────

    async def _handle_interruption(self):
        if self._bot_is_responding:
            await self._set_bot_is_responding(False)
            await self.push_frame(TTSStoppedFrame())

    async def _set_bot_is_responding(self, responding: bool):
        if self._bot_is_responding == responding:
            return
        self._bot_is_responding = responding

        if not self._bot_is_responding and self._end_frame_pending_bot_turn_finished:
            await self.queue_frame(self._end_frame_pending_bot_turn_finished)
            self._end_frame_pending_bot_turn_finished = None

    # ─── Connection ───────────────────────────────────────

    async def _connect(self):
        if self._connection:
            return

        logger.info(
            f"Connecting to Azure Voice Live: endpoint={self._endpoint} model={self._settings.model}"
        )
        try:
            self._connection_task = self.create_task(self._connection_task_handler())
        except Exception as e:
            await self.push_error(error_msg=f"Connection error: {e}", exception=e)

    async def _connection_task_handler(self):
        try:
            self._connection_context_manager = voicelive_connect(
                endpoint=self._endpoint,
                credential=self._credential,
                model=self._settings.model,
            )
            _t0 = time.time()
            connection = await self._connection_context_manager.__aenter__()
            self._connection = connection

            logger.info(
                "Connected to Azure Voice Live (TIMING: websocket connect {:.2f}s)",
                time.time() - _t0,
            )
            self._connection_start_time = time.time()
            self._snapkyc_setup_started_at = time.time()

            await self._setup_session()

            async for event in connection:
                self._check_and_reset_failure_counter()
                try:
                    await self._handle_event(event)
                except Exception as e:
                    logger.exception(f"Error handling event: {e}")

        except Exception as e:
            if not self._disconnecting:
                should_reconnect = await self._handle_connection_error(e)
                if should_reconnect:
                    await self._reconnect()

    async def _setup_session(self):
        """Configure the Voice Live session with all audio/VAD/transcription settings."""
        if not self._connection:
            return

        voice_config = self._build_voice_config()
        logger.info(f"Voice Live voice config: {voice_config}")

        turn_detection = self._build_turn_detection()

        # ── Input Audio Format ──
        _input_format_map = {
            "pcm16": InputAudioFormat.PCM16,
        }
        try:
            _input_format_map["g711_ulaw"] = InputAudioFormat.G711_ULAW
            _input_format_map["g711_alaw"] = InputAudioFormat.G711_ALAW
        except AttributeError:
            pass

        input_audio_format = _input_format_map.get(
            self._settings.input_audio_format, InputAudioFormat.PCM16
        )

        # ── Output Audio Format ──
        _output_format_map = {
            "pcm16": OutputAudioFormat.PCM16,
        }
        try:
            _output_format_map["pcm16-8000hz"] = OutputAudioFormat.PCM16_8000HZ
        except AttributeError:
            pass
        try:
            _output_format_map["pcm16-16000hz"] = OutputAudioFormat.PCM16_16000HZ
        except AttributeError:
            pass
        try:
            _output_format_map["g711_ulaw"] = OutputAudioFormat.G711_ULAW
            _output_format_map["g711_alaw"] = OutputAudioFormat.G711_ALAW
        except AttributeError:
            pass

        output_audio_format = _output_format_map.get(
            self._settings.output_audio_format, OutputAudioFormat.PCM16
        )

        session_kwargs: Dict[str, Any] = {
            "modalities": [Modality.TEXT, Modality.AUDIO],
            "voice": voice_config,
            "input_audio_format": input_audio_format,
            "output_audio_format": output_audio_format,
            "turn_detection": turn_detection,
        }

        # ── Input Audio Sampling Rate ──
        if self._settings.input_audio_sampling_rate != 24000:
            session_kwargs["input_audio_sampling_rate"] = self._settings.input_audio_sampling_rate
            logger.info(f"Input audio sampling rate set to {self._settings.input_audio_sampling_rate}Hz")

        if self._system_instruction:
            session_kwargs["instructions"] = self._system_instruction

        # ── Echo Cancellation ──
        if self._settings.echo_cancellation:
            echo_kwargs = {}
            if self._settings.echo_cancellation_type:
                echo_kwargs["type"] = self._settings.echo_cancellation_type
            try:
                session_kwargs["input_audio_echo_cancellation"] = AudioEchoCancellation(**echo_kwargs)
            except TypeError:
                logger.warning(
                    f"AudioEchoCancellation doesn't accept type='{self._settings.echo_cancellation_type}', "
                    f"using default"
                )
                session_kwargs["input_audio_echo_cancellation"] = AudioEchoCancellation()

        # ── Noise Reduction ──
        if self._settings.noise_reduction:
            session_kwargs["input_audio_noise_reduction"] = AudioNoiseReduction(
                type=self._settings.noise_reduction_type
            )

        # ── Transcription ──
        if self._settings.enable_input_transcription:
            transcription_kwargs: Dict[str, Any] = {
                "model": self._settings.transcription_model,
            }
            if self._settings.transcription_language:
                transcription_kwargs["language"] = self._settings.transcription_language
            if self._settings.transcription_phrase_list:
                transcription_kwargs["phrase_list"] = self._settings.transcription_phrase_list

            try:
                session_kwargs["input_audio_transcription"] = AudioInputTranscriptionOptions(
                    **transcription_kwargs
                )
            except TypeError as e:
                logger.warning(f"AudioInputTranscriptionOptions error: {e}, retrying without language")
                session_kwargs["input_audio_transcription"] = AudioInputTranscriptionOptions(
                    model=self._settings.transcription_model,
                )

        # ── Input Language (session-level) ──
        if self._settings.input_language:
            session_kwargs["input_language"] = self._settings.input_language

        # ── Tools ──
        if self._tools_from_init:
            if self._excluded_tools:
                filtered = [
                    t for t in self._tools_from_init
                    if (t.get("function", t).get("name") not in self._excluded_tools)
                ]
                logger.info(
                    f"[VoiceLive] Excluding tools from session: {sorted(self._excluded_tools)} "
                    f"({len(self._tools_from_init) - len(filtered)} removed)"
                )
            else:
                filtered = self._tools_from_init
            tools = self._convert_tools(filtered)
            if tools:
                session_kwargs["tools"] = tools
                session_kwargs["tool_choice"] = ToolChoiceLiteral.AUTO

        await self._try_create_session(session_kwargs)
        self._setup_session_done = True

    def _build_turn_detection(self):
        """Build turn detection config using proper SDK classes.

        Uses the actual TurnDetection subclasses (AzureSemanticVadMultilingual,
        AzureSemanticVad, etc.) required by RequestSession, NOT plain dicts.
        Includes EOU detection when the SDK class is available.
        """
        vad_params = self._settings.vad or AzureVoiceLiveVADParams()
        turn_type = self._settings.turn_detection_type

        if turn_type and turn_type != "server_vad":
            logger.info(f"Configuring turn detection: type={turn_type}")

            # ────────────────────────────────────────────────────────────────
            # ██ CHANGE 6: Completely rewritten EOU detection block.
            #
            # OLD CODE (was always failing with "unexpected keyword argument 'threshold'"):
            #     eou = None
            #     if _EouDetectionClass:
            #         try:
            #             eou = _EouDetectionClass(
            #                 model="semantic_detection_v1",
            #                 threshold=self._settings.eou_threshold,
            #                 # timeout=self._settings.eou_timeout,
            #             )
            #             ...
            #         except Exception as e:
            #             logger.warning(f"Failed to create EOU detection: {e}")
            #             eou = None
            #
            # NEW CODE: Uses AzureSemanticDetectionMultilingual sub-class (per Azure docs)
            #           with EouThresholdLevel enum ("low", "medium", "default", "high").
            #           Falls back to base _EouDetectionClass without threshold if sub-class
            #           is unavailable. If neither works, EOU is None (same as before).
            # ────────────────────────────────────────────────────────────────
            eou = None
            # Try the proper sub-class first (AzureSemanticDetectionMultilingual)
            if _AzureSemanticDetectionMultilingual:
                try:
                    eou_kwargs: Dict[str, Any] = {
                        "timeout": self._settings.eou_timeout,
                    }
                    # Add threshold using the enum if available
                    if _EouThresholdLevel:
                        _threshold_map = {
                            "low": _EouThresholdLevel.LOW,
                            "medium": _EouThresholdLevel.MEDIUM,
                            "default": _EouThresholdLevel.DEFAULT,
                            "high": _EouThresholdLevel.HIGH,
                        }
                        eou_kwargs["threshold"] = _threshold_map.get(
                            self._settings.eou_threshold, _EouThresholdLevel.LOW
                        )
                    eou = _AzureSemanticDetectionMultilingual(**eou_kwargs)
                    logger.info(
                        f"EOU detection configured (AzureSemanticDetectionMultilingual): "
                        f"threshold={self._settings.eou_threshold}, "
                        f"timeout={self._settings.eou_timeout}"
                    )
                except Exception as e:
                    logger.warning(f"Failed to create EOU detection (multilingual sub-class): {e}")
                    eou = None
            # Fallback: base EouDetection class without threshold (threshold was causing the error)
            elif _EouDetectionClass:
                try:
                    eou = _EouDetectionClass(
                        model="semantic_detection_v1",
                        timeout=self._settings.eou_timeout,
                    )
                    logger.info(
                        f"EOU detection configured (base class fallback, no threshold): "
                        f"timeout={self._settings.eou_timeout}"
                    )
                except Exception as e:
                    logger.warning(f"Failed to create EOU detection (base class): {e}")
                    eou = None
            # ── END CHANGE 6 ──

            # Common VAD kwargs
            vad_kwargs: Dict[str, Any] = {
                "threshold": vad_params.threshold,
                "prefix_padding_ms": vad_params.prefix_padding_ms,
                "silence_duration_ms": vad_params.silence_duration_ms,
            }
            if eou:
                vad_kwargs["end_of_utterance_detection"] = eou
            # ██ CHANGE 7: Pass speech_duration_ms to VAD if set (for short word detection)
            if vad_params.speech_duration_ms is not None:
                vad_kwargs["speech_duration_ms"] = vad_params.speech_duration_ms
            # ── END CHANGE 7 ──

            # Try AzureSemanticVadMultilingual (for multilingual including Hindi)
            if turn_type == "azure_semantic_vad_multilingual" and HAS_SEMANTIC_VAD_MULTILINGUAL:
                try:
                    turn_detection = AzureSemanticVadMultilingual(**vad_kwargs)
                    logger.info(f"Using AzureSemanticVadMultilingual (EOU={'yes' if eou else 'no'})")
                    return turn_detection
                except Exception as e:
                    logger.warning(f"AzureSemanticVadMultilingual failed: {e}")

            # Try AzureSemanticVadEn (English optimized)
            if turn_type == "azure_semantic_vad_en" and HAS_SEMANTIC_VAD_EN:
                try:
                    turn_detection = AzureSemanticVadEn(**vad_kwargs)
                    logger.info(f"Using AzureSemanticVadEn (EOU={'yes' if eou else 'no'})")
                    return turn_detection
                except Exception as e:
                    logger.warning(f"AzureSemanticVadEn failed: {e}")

            # Try AzureSemanticVad (generic)
            if HAS_SEMANTIC_VAD:
                try:
                    turn_detection = AzureSemanticVad(**vad_kwargs)
                    logger.info(f"Using AzureSemanticVad (EOU={'yes' if eou else 'no'})")
                    return turn_detection
                except Exception as e:
                    logger.warning(f"AzureSemanticVad failed: {e}")

            logger.warning("No semantic VAD class available, falling back to ServerVad")

        # ────────────────────────────────────────────────────────────────
        # ██ CHANGE 8: ServerVad fallback now also passes speech_duration_ms if set
        #
        # OLD CODE:
        #     turn_detection = ServerVad(
        #         threshold=vad_params.threshold,
        #         prefix_padding_ms=vad_params.prefix_padding_ms,
        #         silence_duration_ms=vad_params.silence_duration_ms,
        #     )
        # ────────────────────────────────────────────────────────────────
        server_vad_kwargs: Dict[str, Any] = {
            "threshold": vad_params.threshold,
            "prefix_padding_ms": vad_params.prefix_padding_ms,
            "silence_duration_ms": vad_params.silence_duration_ms,
        }
        if vad_params.speech_duration_ms is not None:
            server_vad_kwargs["speech_duration_ms"] = vad_params.speech_duration_ms

        turn_detection = ServerVad(**server_vad_kwargs)
        # ── END CHANGE 8 ──

        logger.info(
            f"Using ServerVad: threshold={vad_params.threshold}, "
            f"prefix_padding_ms={vad_params.prefix_padding_ms}, "
            f"silence_duration_ms={vad_params.silence_duration_ms}"
        )
        return turn_detection

    async def _try_create_session(self, session_kwargs: Dict[str, Any]):
        """Try to create session with progressive fallbacks."""
        fallback_steps = [
            ("full config", None),
            ("without input_language", "input_language"),
            ("without input_audio_sampling_rate", "input_audio_sampling_rate"),
            ("without voice", "voice"),
        ]

        for step_name, key_to_remove in fallback_steps:
            try:
                if key_to_remove and key_to_remove in session_kwargs:
                    removed_value = session_kwargs.pop(key_to_remove)
                    logger.info(f"Retrying session setup {step_name} (removed {key_to_remove}={removed_value})")

                session_config = RequestSession(**session_kwargs)
                await self._connection.session.update(session=session_config)
                logger.info(f"Voice Live session configured ({step_name})")
                return
            except Exception as e:
                logger.warning(f"Session setup failed ({step_name}): {e}")
                if key_to_remove is None:
                    continue

        # Final fallback: minimal config
        try:
            logger.info("Trying minimal session config...")
            minimal_kwargs = {
                "modalities": [Modality.TEXT, Modality.AUDIO],
                "input_audio_format": InputAudioFormat.PCM16,
                "output_audio_format": OutputAudioFormat.PCM16,
            }
            if self._system_instruction:
                minimal_kwargs["instructions"] = self._system_instruction
            session_config = RequestSession(**minimal_kwargs)
            await self._connection.session.update(session=session_config)
            logger.warning("Voice Live session configured with MINIMAL settings (most features disabled)")
        except Exception as e_final:
            logger.error(f"Session setup failed even with minimal config: {e_final}")
            await self.push_error(error_msg=f"Session setup failed: {e_final}", exception=e_final)

    def _convert_tools(self, tools_list: List[dict]) -> List[FunctionTool]:
        result = []
        for t in tools_list:
            if "function" in t:
                func = t["function"]
            else:
                func = t
            result.append(
                FunctionTool(
                    name=func.get("name", ""),
                    description=func.get("description", ""),
                    parameters=func.get("parameters", {}),
                )
            )
        return result

    def _build_voice_config(self) -> Union[AzureStandardVoice, str]:
        voice = self._voice
        if "-" in voice and any(
            voice.startswith(p)
            for p in [
                "en-", "fr-", "de-", "es-", "it-", "ja-", "ko-",
                "zh-", "hi-", "pt-", "ar-", "ru-", "nl-", "pl-",
                "tr-", "th-", "vi-", "sv-", "da-", "fi-", "nb-",
            ]
        ):
            return AzureStandardVoice(name=voice)
        return voice

    async def _disconnect(self):
        logger.info("Disconnecting from Azure Voice Live")
        try:
            self._disconnecting = True
            await self.stop_all_metrics()

            if self._connection_task:
                await self.cancel_task(self._connection_task, timeout=1.0)
                self._connection_task = None

            if self._connection_context_manager:
                try:
                    await self._connection_context_manager.__aexit__(None, None, None)
                except Exception:
                    pass
                self._connection = None
                self._connection_context_manager = None

            self._session_ready = False
            self._disconnecting = False
            # NOTE: _skip_next_function_response_create is NOT reset here. State-switch
            # wrappers (bot_fast_api.py) set it synchronously BEFORE calling _switch_prompt_state,
            # which routes through _reconnect → _disconnect. Resetting here would clear the
            # caller's intent mid-flow and re-introduce the double response.create on the new
            # session. Lifecycle: set by wrapper → honored & cleared by _send_function_output.
        except Exception as e:
            await self.push_error(error_msg=f"Error disconnecting: {e}", exception=e)

    async def _reconnect(self):
        await self._disconnect()
        await self._connect()

    def _check_and_reset_failure_counter(self):
        if (
            self._connection_start_time
            and self._consecutive_failures > 0
            and time.time() - self._connection_start_time >= CONNECTION_ESTABLISHED_THRESHOLD
        ):
            logger.info(
                f"Connection stable for {CONNECTION_ESTABLISHED_THRESHOLD}s, "
                f"resetting failure counter from {self._consecutive_failures} to 0"
            )
            self._consecutive_failures = 0

    async def _handle_connection_error(self, error: Exception) -> bool:
        self._consecutive_failures += 1
        logger.warning(
            f"Connection error ({self._consecutive_failures}/{MAX_CONSECUTIVE_FAILURES}): {error}"
        )
        if self._consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
            await self.push_error(
                error_msg=f"Max failures ({MAX_CONSECUTIVE_FAILURES}) reached",
                exception=error,
            )
            return False
        logger.info(f"Attempting reconnection ({self._consecutive_failures}/{MAX_CONSECUTIVE_FAILURES})")
        return True

    # ─── Sending Audio ────────────────────────────────────

    async def _send_user_audio(self, frame: InputAudioRawFrame):
        if self._audio_input_paused or self._disconnecting or not self._connection:
            return
        try:
            audio = frame.audio
            incoming_rate = getattr(frame, "sample_rate", 0) or 0

            # Only resample if incoming rate doesn't match what Voice Live expects
            if incoming_rate > 0 and incoming_rate != self._input_sample_rate:
                logger.debug(
                    f"Resampling audio: {incoming_rate}Hz → {self._input_sample_rate}Hz "
                    f"(consider configuring serializer to output at {self._input_sample_rate}Hz)"
                )
                audio = self._resample_audio(audio, incoming_rate, self._input_sample_rate)

            audio_b64 = base64.b64encode(audio).decode("utf-8")
            await self._connection.input_audio_buffer.append(audio=audio_b64)
        except Exception as e:
            await self._handle_send_error(e)

############# OLD RESAMPLER ##########
    # @staticmethod
    # def _resample_audio(audio_bytes: bytes, from_rate: int, to_rate: int) -> bytes:
    #     """Resample PCM16 mono audio. Fallback linear interpolation."""
    #     import struct

    #     if from_rate == to_rate:
    #         return audio_bytes

    #     num_samples = len(audio_bytes) // 2
    #     samples = struct.unpack(f"<{num_samples}h", audio_bytes)

    #     ratio = to_rate / from_rate
    #     out_len = int(num_samples * ratio)

    #     resampled = []
    #     for i in range(out_len):
    #         src_pos = i / ratio
    #         idx = int(src_pos)
    #         frac = src_pos - idx

    #         if idx + 1 < num_samples:
    #             val = samples[idx] * (1.0 - frac) + samples[idx + 1] * frac
    #         else:
    #             val = samples[-1] if samples else 0

    #         val = max(-32768, min(32767, int(val)))
    #         resampled.append(val)

    #     return struct.pack(f"<{len(resampled)}h", *resampled)

############################################################

########### USING LIBROSA FOR RESAMPLING V - 2 ##############

# ── At the top of the class, add this instance variable in __init__ ──
    # self._resample_overlap_buf = np.array([], dtype=np.float32)

    def _resample_audio(self, audio_bytes: bytes, from_rate: int, to_rate: int) -> bytes:
        """Resample PCM16 mono audio using librosa with edge-padding for natural quality.

        Why edge-padding matters:
          Voice Live sends tiny 20ms chunks (160 samples at 8kHz).
          librosa's Kaiser-best filter needs ~64 samples of context on each side.
          Without padding, chunk boundaries produce clicks/distortion that
          destroy consonant clarity (B/P/D/T) critical for PNR capture.

        Approach:
          - Reflect-pad both edges to give the filter natural context
          - Resample the padded signal with kaiser_best (highest quality)
          - Trim the output to exact expected length
          - Normalize without clipping to preserve dynamic range
        """
        if from_rate == to_rate:
            return audio_bytes

        import numpy as np
        import librosa

        num_samples = len(audio_bytes) // 2
        if num_samples == 0:
            return audio_bytes

        # ── PCM16 → float32 [-1.0, 1.0] ──
        samples = np.frombuffer(audio_bytes, dtype=np.int16).astype(np.float32) / 32768.0
        ############### MEAN CENTERING ###############
        samples = samples - np.mean(samples)
        ##############################################
        # ── Reflect-pad edges ──
        # Reflect padding mirrors the signal at boundaries — much more natural than
        # zero-padding (which introduces a sharp transient the filter rings against).
        # 64 samples ≈ 8ms at 8kHz — enough context for kaiser_best's filter taps.
        pad_len = min(64, num_samples)  # don't pad more than the chunk itself
        padded = np.pad(samples, pad_width=pad_len, mode="reflect")

        # ── Resample with highest quality ──
        resampled_padded = librosa.resample(
            padded,
            orig_sr=from_rate,
            target_sr=to_rate,
            res_type="kaiser_best",  # highest quality — proper anti-aliasing
        )

        # ── Trim padding from output ──
        # Calculate how many output samples correspond to the padding
        ratio = to_rate / from_rate
        pad_out = int(round(pad_len * ratio))
        expected_len = int(round(num_samples * ratio))

        resampled = resampled_padded[pad_out : pad_out + expected_len]

        # Safety: if trim is off by ±1 sample, adjust
        if len(resampled) < expected_len:
            resampled = np.pad(resampled, (0, expected_len - len(resampled)), mode="edge")
        elif len(resampled) > expected_len:
            resampled = resampled[:expected_len]

        # ── float32 → PCM16 with soft clipping ──
        # Soft-clip instead of hard-clip to avoid harsh distortion on peaks
        peak = np.max(np.abs(resampled))
        if peak > 1.0:
            resampled = resampled / peak  # normalize to prevent clipping
        resampled = np.clip(resampled * 32768.0, -32768, 32767).astype(np.int16)

        return resampled.tobytes()

############################################################

    async def _handle_send_error(self, error: Exception):
        if self._disconnecting or not self._connection:
            return
        await self.push_error(error_msg=f"Send error: {error}")

    # ─── Event Handling ───────────────────────────────────

    async def _handle_event(self, event):
        etype = event.type
        etype_str = etype.value if hasattr(etype, "value") else str(etype)

        # ── Session Created ──
        if etype_str == "session.created" or (
            hasattr(ServerEventType, "SESSION_CREATED")
            and etype == ServerEventType.SESSION_CREATED
        ):
            logger.info("Voice Live session created")
            return

        # ── Session Updated ──
        if etype == ServerEventType.SESSION_UPDATED:
            self._session_ready = True
            _started = getattr(self, "_snapkyc_setup_started_at", None)
            if _started is not None:
                logger.info(
                    "Voice Live session ready: {} (TIMING: session config round "
                    "trip {:.2f}s)",
                    event.session.id,
                    time.time() - _started,
                )
                self._snapkyc_setup_started_at = None
            else:
                logger.info(f"Voice Live session ready: {event.session.id}")

            if self._needs_reconnect_on_session_ready:
                # on_open updated instructions AFTER _setup_session() sent old config.
                # Reconnect now so _setup_session() re-runs with the correct prompt.
                # _run_llm_when_session_ready stays True → auto-fires after reconnect.
                self._needs_reconnect_on_session_ready = False
                logger.info("Voice Live: reconnecting to apply updated instructions before first response")
                asyncio.create_task(self._reconnect())
            elif self._run_llm_when_session_ready:
                self._run_llm_when_session_ready = False
                await self._create_initial_response()

        # ── User Speech (server-side VAD) ──
        elif etype == ServerEventType.INPUT_AUDIO_BUFFER_SPEECH_STARTED:
            logger.info("VAD: user started speaking")
            self._user_is_speaking = True
            if self._bot_is_responding:
                logger.info("VAD: barge-in detected — checking for safety tool calls before cancel")

                # Option 2 — transfer_to_agent / disconnect_call detected in this response:
                # suppress barge-in entirely so the response completes and the tool fires.
                # The pre-tool message (goodbye / transfer) is already being spoken — the
                # user interrupting should not abort a transfer or disconnect.
                if self._safety_tool_in_flight or self._transfer_speech_detected:
                    logger.info("[barge-in] Transfer/disconnect in flight or transfer speech detected — suppressing barge-in to guarantee tool execution")
                    # Do not cancel — let the response complete naturally via RESPONSE_DONE
                    return

                # Option 1 — extended wait for send_whatsapp_message arguments:
                # poll up to 300ms so in-flight ARGUMENTS_DONE events can land before rescue.
                _WHATSAPP_TOOLS = {"send_whatsapp_message"}
                _whatsapp_pending = any(
                    info.get("name") in _WHATSAPP_TOOLS and "arguments" not in info
                    for info in self._pending_function_calls.values()
                )
                if _whatsapp_pending:
                    logger.info("[barge-in] send_whatsapp_message arguments in flight — waiting up to 300ms")
                    _deadline = asyncio.get_event_loop().time() + 0.300
                    while asyncio.get_event_loop().time() < _deadline:
                        still_pending = any(
                            info.get("name") in _WHATSAPP_TOOLS and "arguments" not in info
                            for info in self._pending_function_calls.values()
                        )
                        if not still_pending:
                            logger.info("[barge-in] send_whatsapp_message arguments received within wait window")
                            break
                        await asyncio.sleep(0.020)
                    else:
                        logger.warning("[barge-in] send_whatsapp_message arguments did not arrive within 300ms — proceeding with rescue check")
                else:
                    # Brief pause for all other tool arguments to land
                    await asyncio.sleep(0.050)

                # Rescue send_whatsapp_message if arguments have now arrived
                _SAFETY_TOOLS = {"disconnect_call", "transfer_to_agent", "send_whatsapp_message"}
                for call_id, fc_info in list(self._pending_function_calls.items()):
                    if fc_info.get("name") in _SAFETY_TOOLS and "arguments" in fc_info:
                        logger.info(f"[barge-in] Rescuing safety tool call before cancel: {fc_info['name']}")
                        asyncio.create_task(self._execute_function_call(fc_info))
                        del self._pending_function_calls[call_id]

                self._bot_is_responding = False
                if self._connection:
                    try:
                        await self._connection.response.cancel()
                    except Exception as e:
                        logger.debug(f"response.cancel() failed: {e}")
                await self.push_frame(TTSStoppedFrame())
                await self.broadcast_interruption()
            # asyncio.create_task(self.push_interruption_task_frame_and_wait())    

        elif etype == ServerEventType.INPUT_AUDIO_BUFFER_SPEECH_STOPPED:
            logger.info("VAD: user stopped speaking")
            self._user_is_speaking = False
            await self.start_ttfb_metrics()

        # ── Input Transcription ──
        elif etype == ServerEventType.CONVERSATION_ITEM_INPUT_AUDIO_TRANSCRIPTION_COMPLETED:
            if hasattr(event, "transcript") and event.transcript:
                logger.debug(f"[Transcription:user] [{event.transcript}]")
                transcription_frame = TranscriptionFrame(
                    text=event.transcript,
                    user_id="",
                    timestamp=time_now_iso8601(),
                )
                await self.push_frame(transcription_frame, FrameDirection.UPSTREAM)
                await self.push_frame(transcription_frame, FrameDirection.DOWNSTREAM)

        # ── Response Created ──
        elif etype == ServerEventType.RESPONSE_CREATED:
            logger.debug("Response created")

        # ── Audio Delta ──
        elif etype == ServerEventType.RESPONSE_AUDIO_DELTA:
            await self.stop_ttfb_metrics()
            if not self._user_is_speaking:
                if not self._bot_is_responding:
                    await self._set_bot_is_responding(True)
                    await self.push_frame(TTSStartedFrame())
                    await self.push_frame(LLMFullResponseStartFrame())

                if hasattr(event, "delta") and event.delta:
                    audio_bytes = (
                        event.delta
                        if isinstance(event.delta, bytes)
                        else base64.b64decode(event.delta)
                    )
                    await self.push_frame(
                        TTSAudioRawFrame(
                            audio=audio_bytes,
                            sample_rate=self._output_sample_rate,
                            num_channels=1,
                        )
                    )

        # ── Audio Done ──
        elif etype == ServerEventType.RESPONSE_AUDIO_DONE:
            pass

        # ── Text Delta ──
        elif etype == ServerEventType.RESPONSE_TEXT_DELTA:
            if hasattr(event, "delta") and event.delta:
                if not self._bot_is_responding:
                    await self._set_bot_is_responding(True)
                    await self.push_frame(LLMFullResponseStartFrame())
                self._bot_text_buffer += event.delta
                await self.push_frame(LLMTextFrame(text=event.delta))

        # ── Output Audio Transcription ──
        elif etype == ServerEventType.RESPONSE_AUDIO_TRANSCRIPT_DELTA:
            if hasattr(event, "delta") and event.delta:
                text = event.delta

                if not self._bot_is_responding:
                    await self._set_bot_is_responding(True)
                    await self.push_frame(TTSStartedFrame())
                    await self.push_frame(LLMFullResponseStartFrame())

                # Detect function call syntax leaking into the transcript stream.
                # Once detected, suppress all subsequent TTS for this response turn.
                self._transcript_buffer += text

                # Detect when LLM speaks a transfer message — used at RESPONSE_DONE to
                # check whether a matching transfer_to_agent function call actually arrived.
                if not self._transfer_speech_detected:
                    if any(m in self._transcript_buffer for m in self._TRANSFER_SPEECH_MARKERS):
                        self._transfer_speech_detected = True
                        logger.debug("[VoiceLive] Transfer speech detected in transcript — will verify function call at RESPONSE_DONE")

                # Detect when LLM speaks name acknowledgement — phonetic_name_match must follow in this same turn.
                if not self._name_ack_detected:
                    if any(m in self._transcript_buffer for m in self._NAME_ACK_MARKERS):
                        self._name_ack_detected = True
                        logger.debug("[VoiceLive] Name acknowledgement detected — will verify phonetic_name_match at RESPONSE_DONE")

                # Detect MSG_HOLD_SHORT — any tool call must follow in this same turn.
                if not self._hold_short_detected:
                    if any(m in self._transcript_buffer for m in self._HOLD_SHORT_MARKERS):
                        self._hold_short_detected = True
                        logger.debug("[VoiceLive] MSG_HOLD_SHORT detected — will verify tool call at RESPONSE_DONE")

                # Detect MSG_GOODBYE — disconnect_call must follow in this same turn.
                if not self._goodbye_detected:
                    if any(m in self._transcript_buffer for m in self._GOODBYE_MARKERS):
                        self._goodbye_detected = True
                        logger.debug("[VoiceLive] MSG_GOODBYE detected — will verify disconnect_call at RESPONSE_DONE")

                if not self._suppress_tts:
                    # Case 1 — raw Azure function call syntax leaked into speech
                    if "functions." in self._transcript_buffer:
                        self._suppress_tts = True
                        logger.warning("[VoiceLive] Function call syntax detected in transcript stream — suppressing TTS for remainder of turn")

                    # Case 2 — LLM narrating a tool call as text (e.g. "[Calling disconnect_call...]")
                    # Only suppress after the goodbye message has already been spoken, to preserve
                    # the legitimate pre-tool speech and only cut the narration tail.
                    elif any(p in self._transcript_buffer for p in self._NARRATION_PATTERNS):
                        goodbye_spoken = any(m in self._transcript_buffer for m in self._GOODBYE_MARKERS)
                        if goodbye_spoken:
                            self._suppress_tts = True
                            self._narration_detected = True
                            logger.warning("[VoiceLive] Tool call narration detected after goodbye — suppressing TTS for remainder of turn")
                        else:
                            # Narration before goodbye — suppress everything: the LLM skipped the
                            # goodbye and went straight to narrating the tool call.
                            self._suppress_tts = True
                            self._narration_detected = True
                            logger.warning("[VoiceLive] Tool call narration detected without goodbye — suppressing TTS for remainder of turn")

                llm_frame = LLMTextFrame(text=text)
                if hasattr(llm_frame, "append_to_context"):
                    llm_frame.append_to_context = False
                await self.push_frame(llm_frame)

                if not self._suppress_tts:
                    if HAS_AGGREGATION_TYPE:
                        tts_frame = TTSTextFrame(text, aggregated_by=AggregationType.SENTENCE)
                    else:
                        tts_frame = TTSTextFrame(text)
                    if hasattr(tts_frame, "includes_inter_frame_spaces"):
                        tts_frame.includes_inter_frame_spaces = True
                    await self.push_frame(tts_frame)

        # ── Response Done ──
        elif etype == ServerEventType.RESPONSE_DONE:
            self._bot_text_buffer = ""
            self._suppress_tts = False
            if not self._transfer_function_received:
                # No transfer in this turn — safe to clear barge-in suppression
                self._safety_tool_in_flight = False
            # If transfer fired this turn, keep _safety_tool_in_flight = True across the handler's
            # TTS wait window. It will be cleared naturally at the next RESPONSE_DONE of a non-transfer turn.

            # Guard 1 — narration mode: LLM wrote tool call as text (e.g. "Calling transfer_to_agent with...")
            # but no structured function_call event arrived.
            if self._narration_detected:
                logger.warning("[VoiceLive] Narration detected but no function_call received — injecting correction to force tool invocation")
                try:
                    await self.inject_text_input(
                        "[system: You described a tool call in text but did not invoke it as a function. "
                        "Invoke the tool now with the same intent and parameters you described. "
                        "Do not describe it again — call it as a structured function call.]"
                    )
                except Exception as e:
                    logger.error(f"[VoiceLive] Failed to inject narration-missed correction: {e}")

            # Guard 2 — silent drop mode: LLM spoke a transfer message naturally (MSG_TRANSFER_OOS,
            # MSG_TRANSFER_MANIPULATION, etc.) but never generated a transfer_to_agent function call.
            # This is the most common failure — the spoken message arrived but the tool was silently dropped.
            elif self._transfer_speech_detected and not self._transfer_function_received:
                logger.warning("[VoiceLive] Transfer message spoken but transfer_to_agent never invoked — injecting correction")
                try:
                    await self.inject_text_input(
                        "[system: You spoke a transfer message to the customer but did not invoke transfer_to_agent. "
                        "Invoke transfer_to_agent now with the correct reason, intent, and language for what you just said. "
                        "Do not speak any additional message — just invoke the tool immediately.]"
                    )
                except Exception as e:
                    logger.error(f"[VoiceLive] Failed to inject transfer-missed correction: {e}")

            # Guard 3 — silent drop mode: LLM acknowledged the customer's last name but never invoked
            # phonetic_name_match. The name ack is the unique marker — the tool must follow in the same turn.
            elif self._name_ack_detected and not self._phonetic_match_received:
                logger.warning("[VoiceLive] Name acknowledgement spoken but phonetic_name_match never invoked — injecting correction")
                try:
                    await self.inject_text_input(
                        "[system: You acknowledged the customer's last name but did not invoke phonetic_name_match. "
                        "Say MSG_HOLD_SHORT then invoke phonetic_name_match with the last name the customer provided "
                        "and the passengers.lastNames array from the <booking_response> tag already attached to the prompt. "
                        "Do not speak any additional content before the tool call.]"
                    )
                except Exception as e:
                    logger.error(f"[VoiceLive] Failed to inject phonetic-name-match correction: {e}")

            # Guard 4 — silent drop mode: LLM spoke MSG_HOLD_SHORT (signalling an upcoming tool call)
            # but no structured function_call arrived in this turn. Catches retrieve_booking_by_pnr
            # and any other tool that should follow a hold message.
            elif self._hold_short_detected and not self._any_tool_received:
                logger.warning("[VoiceLive] MSG_HOLD_SHORT spoken but no tool call received — injecting correction")
                try:
                    await self.inject_text_input(
                        "[system: You spoke the hold message but did not invoke any tool. "
                        "Invoke the appropriate tool now for the current step — "
                        "phonetic_name_match, refund_status, baggage_allowance, or flight_status — "
                        "based on where you are in the conversation flow. Do not speak anything before the tool call.]"
                    )
                except Exception as e:
                    logger.error(f"[VoiceLive] Failed to inject hold-without-tool correction: {e}")

            # Guard 5 — silent drop mode: LLM spoke MSG_GOODBYE but never invoked disconnect_call.
            # Mirrors Guard 2 (transfer_to_agent). The call hangs indefinitely without this guard.
            elif self._goodbye_detected and not self._disconnect_function_received:
                logger.warning("[VoiceLive] MSG_GOODBYE spoken but disconnect_call never invoked — injecting correction")
                try:
                    await self.inject_text_input(
                        "[system: You spoke MSG_GOODBYE to the customer but did not invoke disconnect_call. "
                        "Invoke disconnect_call immediately with reason 'Customer said goodbye', the active language, "
                        "and the confirmed PNR if one was captured during this call. "
                        "Do not speak anything — just invoke the tool now.]"
                    )
                except Exception as e:
                    logger.error(f"[VoiceLive] Failed to inject goodbye-without-disconnect correction: {e}")

            # Always clear the transcript buffer at turn end
            self._transcript_buffer = ""

            # Reset per-turn guards
            self._narration_detected = False
            self._transfer_speech_detected = False
            self._transfer_function_received = False
            self._name_ack_detected = False
            self._phonetic_match_received = False
            self._hold_short_detected = False
            self._any_tool_received = False
            self._goodbye_detected = False
            self._disconnect_function_received = False

            if self._bot_is_responding:
                await self._set_bot_is_responding(False)
                await self.push_frame(TTSStoppedFrame())
                await self.push_frame(LLMFullResponseEndFrame())

            for call_id, fc_info in list(self._pending_function_calls.items()):
                if "arguments" in fc_info:
                    await self._execute_function_call(fc_info)
                else:
                    logger.warning(f"[VoiceLive] Orphaned pending call (no arguments received): {fc_info.get('name')} — pruning")
                del self._pending_function_calls[call_id]

        # ── Function Call Detection ──
        elif etype == ServerEventType.CONVERSATION_ITEM_CREATED:
            if hasattr(event, "item") and event.item.type == ItemType.FUNCTION_CALL:
                item = event.item
                self._pending_function_calls[item.call_id] = {
                    "name": item.name,
                    "call_id": item.call_id,
                    "item_id": item.id,
                }
                logger.info(f"Function call initiated: {item.name} (call_id={item.call_id})")

        elif etype == ServerEventType.RESPONSE_FUNCTION_CALL_ARGUMENTS_DONE:
            call_id = event.call_id
            if call_id in self._pending_function_calls:
                self._pending_function_calls[call_id]["arguments"] = event.arguments
                logger.info(f"Function arguments received for {call_id}")
            # Watchdog: store arguments so retry has everything it needs
            if call_id in self._watchdog_pending:
                self._watchdog_pending[call_id]["arguments"] = event.arguments

        # ── Function Call Item Added (pre-emptive TTS suppression) ──
        # Suppress TTS when a function call item is detected to prevent tool JSON leaking into speech.
        # Exception: disconnect_call and transfer_to_agent always have a preceding spoken message
        # (goodbye / transfer reason) — suppressing those would silence the caller-facing speech.
        elif etype_str == "response.output_item.added":
            if hasattr(event, "item") and event.item.type == ItemType.FUNCTION_CALL:
                fname = getattr(event.item, "name", "")
                _wd_call_id = getattr(event.item, "call_id", None)
                _wd_item_id = getattr(event.item, "id", None)
                # Watchdog flag=true: LLM has decided to call a tool.
                # Arguments arrive later via RESPONSE_FUNCTION_CALL_ARGUMENTS_DONE.
                if _wd_call_id:
                    self._watchdog_pending[_wd_call_id] = {
                        "name": fname,
                        "call_id": _wd_call_id,
                        "item_id": _wd_item_id,
                        "arguments": None,
                        "ts": time.monotonic(),
                    }
                    logger.info(f"[watchdog] ⏱ flag=true: LLM decided '{fname}' call_id={_wd_call_id}")
                # A real structured function_call was received — clear the narration-missed flag
                self._narration_detected = False
                self._any_tool_received = True
                if fname == "transfer_to_agent":
                    # Transfer tool properly invoked — clear the speech-without-call guard
                    self._transfer_function_received = True
                    logger.debug("[VoiceLive] transfer_to_agent function call received — clearing transfer speech guard")
                if fname == "phonetic_name_match":
                    # Phonetic match tool properly invoked — clear the name-ack guard
                    self._phonetic_match_received = True
                    logger.debug("[VoiceLive] phonetic_name_match function call received — clearing name ack guard")
                if fname == "disconnect_call":
                    # Disconnect tool properly invoked — clear the goodbye guard
                    self._disconnect_function_received = True
                    logger.debug("[VoiceLive] disconnect_call function call received — clearing goodbye guard")
                if fname not in ("disconnect_call", "transfer_to_agent"):
                    self._suppress_tts = True
                    logger.info(f"[VoiceLive] Function call item added ({fname}) — pre-emptively suppressing TTS")
                else:
                    # Mark as safety tool in flight — barge-in will be suppressed until RESPONSE_DONE
                    self._safety_tool_in_flight = True
                    logger.info(f"[VoiceLive] Function call item added ({fname}) — barge-in suppression armed, TTS preserved for pre-tool speech")

        # ── Errors ──
        elif etype == ServerEventType.ERROR:
            msg = event.error.message if hasattr(event, "error") else str(event)
            if "no active response" not in msg.lower():
                logger.error(f"Voice Live error: {msg}")

        else:
            _ignored = {
                "response.output_item.done",
                "response.content_part.added",
                "response.content_part.done",
                "response.audio_transcript.done",
                "response.function_call_arguments.delta",
                "input_audio_buffer.committed",
            }
            if etype_str not in _ignored:
                logger.debug(f"Unhandled Voice Live event: {etype_str}")

    # ─── Function Call Execution ──────────────────────────

    async def _execute_function_call(self, fc_info: Dict[str, Any]):
        name = fc_info["name"]
        call_id = fc_info["call_id"]
        item_id = fc_info["item_id"]
        # Clear watchdog immediately — execution has started, no retry should fire.
        # Custom handlers (transfer_to_agent, disconnect_call) never clear _watchdog_pending
        # themselves, so without this the watchdog would re-fire after 3s and execute twice.
        self._watchdog_pending.pop(call_id, None)

        # Hard-block tools excluded by the current call state. Azure's session.tools list
        # is advisory — the LLM can still hallucinate a call for an unlisted tool, and
        # the handler dict still has the function registered. Refuse execution here and
        # return a directive error so the LLM stops retrying.
        if name in self._excluded_tools:
            logger.warning(
                f"[VoiceLive] Blocked '{name}' — not allowed in current call state "
                f"(excluded={sorted(self._excluded_tools)})"
            )
            await self._send_function_output(call_id, item_id, {
                "error": (
                    f"Tool '{name}' is not available in the current state. "
                    f"Booking details are already attached in the <booking_response> tag — "
                    f"use them directly. Do not call this tool again."
                ),
            })
            return

        arguments_str = fc_info.get("arguments", "{}")

        try:
            arguments = json.loads(arguments_str) if isinstance(arguments_str, str) else arguments_str
        except json.JSONDecodeError:
            arguments = {}

        handler = self._function_handlers.get(name)
        if not handler:
            logger.warning(f"No handler registered for function: {name}")
            await self._send_function_output(call_id, item_id, {"error": f"Unknown function: {name}"})
            return

        async def result_callback(result):
            logger.info(f"Function {name} completed, sending result to Voice Live")
            await self._send_function_output(call_id, item_id, result)

        params = FunctionCallParams(
            function_name=name,
            tool_call_id=call_id,
            arguments=arguments,
            result_callback=result_callback,
            llm=self,
            context=self._context,
        )

        try:
            # transfer_to_agent and disconnect_call have internal waits of up to 2s + 10s = 12s.
            # A 10s outer timeout would cancel the handler before it can send the Genesys message,
            # resulting in a silent non-disconnect. Use 30s for these two terminal handlers.
            # refund_status API can take up to ~15s in practice — use 30s to avoid premature timeout.
            _timeout = 30.0 if name in ("transfer_to_agent", "disconnect_call", "refund_status") else 10.0
            await asyncio.wait_for(handler(params), timeout=_timeout)
        except asyncio.TimeoutError:
            logger.error(f"[VoiceLive] Function {name} timed out after {_timeout}s — returning error to LLM")
            await self._send_function_output(call_id, item_id, {"error": f"Tool {name} timed out. Treat as failed."})
        except Exception as e:
            logger.exception(f"Error executing function {name}")
            await self._send_function_output(call_id, item_id, {"error": str(e)})

    async def _send_function_output(self, call_id: str, item_id: str, result: Any):
        if not self._connection:
            return

        output_str = json.dumps(result) if not isinstance(result, str) else result
        output_item = FunctionCallOutputItem(call_id=call_id, output=output_str)

        try:
            await self._connection.conversation.item.create(
                previous_item_id=item_id,
                item=output_item,
            )
            if self._skip_next_function_response_create:
                self._skip_next_function_response_create = False
                logger.info(
                    f"Function result sent — response.create deferred to SESSION_UPDATED "
                    f"(state-switch tool call, call_id={call_id})"
                )
            else:
                await self._connection.response.create()
                logger.info(f"Function result sent and response triggered (call_id={call_id})")
        except Exception as e:
            self._skip_next_function_response_create = False
            await self._handle_send_error(e)

    # ─── Context Handling ─────────────────────────────────

    async def _handle_context(self, context):
        if not self._context:
            self._context = context

            messages = context.messages if hasattr(context, "messages") else []
            for msg in messages:
                if msg.get("role") == "system":
                    content = msg.get("content", "")
                    if content and not self._system_instruction:
                        self._system_instruction = str(content)
                        if self._session_ready:
                            await self._reconnect()
                            return

            await self._create_initial_response()
        else:
            self._context = context

    async def _create_initial_response(self):
        if self._disconnecting:
            return
        if not self._session_ready:
            self._run_llm_when_session_ready = True
            return

        if self._inference_on_context_initialization:
            try:
                await self._connection.response.create()
                logger.debug("Triggered initial response")
            except Exception as e:
                logger.warning(f"Failed to trigger initial response: {e}")

    # ─── Public API ───────────────────────────────────────

    async def trigger_response(self):
        if self._connection and self._session_ready:
            await self._connection.response.create()

    async def cancel_current_response(self):
        """Barge-in: cancel any active bot response so a new one can be triggered cleanly."""
        if self._connection and self._bot_is_responding:
            self._bot_is_responding = False
            try:
                await self._connection.response.cancel()
                logger.info("[VoiceLive] Active response cancelled (barge-in)")
            except Exception as e:
                logger.debug(f"[VoiceLive] response.cancel() failed: {e}")

####### Added for Whatsapp Text input Support ############# This is working facing issue of forgeeting message but it is working #######
    # async def inject_text_input(self, text: str):
    #         """Inject text as user input and trigger a response."""
    #         if self._connection and self._session_ready:
    #             try:
    #                 # Cancel active response if bot is currently speaking
    #                 if self._bot_is_responding:
    #                     try:
    #                         await self._connection.response.cancel()
    #                     except Exception:
    #                         pass
    #                     await self._set_bot_is_responding(False)
    #                     await self.push_frame(TTSStoppedFrame())

    #                 # Try SDK conversation item create with different formats
    #                 try:
    #                     # Format 1: Using InputTextContentPart if available
    #                     from azure.ai.voicelive.models import UserMessageItem, InputTextContentPart
    #                     item = UserMessageItem(content=[InputTextContentPart(text=text)])
    #                     await self._connection.conversation.item.create(item=item)
    #                 except (ImportError, Exception) as e1:
    #                     logger.debug(f"[VoiceLive] Format 1 failed: {e1}")
    #                     try:
    #                         # Format 2: Minimal dict
    #                         await self._connection.conversation.item.create(
    #                             item={"type": "message", "content": [{"type": "input_text", "text": text}]}
    #                         )
    #                     except Exception as e2:
    #                         logger.debug(f"[VoiceLive] Format 2 failed: {e2}")
    #                         # Format 3: Commit audio buffer + create response (forces a turn)
    #                         try:
    #                             await self._connection.input_audio_buffer.commit()
    #                         except Exception:
    #                             pass

    #                 await self._connection.response.create()
    #                 logger.info(f"[VoiceLive] Injected text input: {text[:50]}")
    #             except Exception as e:
    #                 logger.error(f"[VoiceLive] Failed to inject text: {e}")


##############  Whatsapp Added new approach as it should not forgot message and repeat it when recieved ################

#######  Whatsapp Not foregtting approach #############
    async def inject_text_input(self, text: str):
        """Inject text as a user message and trigger an immediate response (NATO readback)."""
        if not self._connection or not self._session_ready:
            logger.warning(f"[VoiceLive] Cannot inject text — session not ready: {text[:80]}")
            return

        try:
            item_created = False
            try:
                from azure.ai.voicelive.models import UserMessageItem, InputTextContentPart
                item = UserMessageItem(content=[InputTextContentPart(text=text)])
                await self._connection.conversation.item.create(item=item)
                item_created = True
            except (ImportError, Exception) as e1:
                logger.debug(f"[VoiceLive] Format 1 failed: {e1}")
                try:
                    await self._connection.conversation.item.create(
                        item={"type": "message", "content": [{"type": "input_text", "text": text}]}
                    )
                    item_created = True
                except Exception as e2:
                    logger.debug(f"[VoiceLive] Format 2 failed: {e2}")

            if item_created:
                await self._connection.response.create()
                logger.info(f"[VoiceLive] Injected text and triggered response: {text[:80]}")
            else:
                logger.warning(f"[VoiceLive] Failed to inject text into history: {text[:80]}")
        except Exception as e:
            logger.error(f"[VoiceLive] Failed to inject text: {e}")
###########################################################

###########################################################

    async def update_instructions(self, instructions: str):
        self._system_instruction = instructions
        if self._session_ready:
            await self._reconnect()
        elif self._setup_session_done:
            # _setup_session() already sent OLD instructions to Azure; the upcoming
            # session.updated event would fire _create_initial_response() with the wrong
            # session config. Mark that we need a reconnect as soon as session is ready
            # so _setup_session() re-runs with the updated _system_instruction.
            self._needs_reconnect_on_session_ready = True

    def set_excluded_tools(self, names: set[str]):
        """Set the list of tool names to exclude from the next _setup_session().

        Does NOT trigger a reconnect on its own — call this immediately before
        update_instructions() so the new filter is applied when the session is
        re-established with the new prompt.
        """
        self._excluded_tools = set(names or ())

    async def update_voice(self, voice: str):
        """Update the TTS voice. Call before the connect gate opens for a zero-reconnect switch;
        call after session is ready to trigger a full reconnect with the new voice."""
        logger.info(f"[Voice] update_voice: {self._voice!r} → {voice!r}")
        self._voice = voice
        if self._session_ready:
            await self._reconnect()
        elif self._setup_session_done:
            self._needs_reconnect_on_session_ready = True
        # If called before _connect() runs (gate not yet open), self._voice is
        # picked up directly by _setup_session() — no reconnect needed.

    # ─── Context Aggregator ───────────────────────────────

    def create_context_aggregator(
        self,
        context: OpenAILLMContext,
        *,
        assistant_expects_stripped_words: bool = False,
        **kwargs,
    ):
        if HAS_UNIVERSAL_AGGREGATOR:
            try:
                new_context = LLMContext.from_openai_context(context)
                return LLMContextAggregatorPair(new_context)
            except (TypeError, AttributeError) as e:
                logger.warning(
                    f"Universal aggregator failed ({e}), falling back to OpenAI-style"
                )

        try:
            from pipecat.services.openai.llm import (
                OpenAIUserContextAggregator,
                OpenAIAssistantContextAggregator,
            )
        except ImportError:
            from pipecat.services.openai_llm_context import (
                OpenAIUserContextAggregator,
                OpenAIAssistantContextAggregator,
            )

        class _ContextPair:
            def __init__(self, user_agg, assistant_agg):
                self._user = user_agg
                self._assistant = assistant_agg

            def user(self):
                return self._user

            def assistant(self):
                return self._assistant

        return _ContextPair(
            user_agg=OpenAIUserContextAggregator(context),
            assistant_agg=OpenAIAssistantContextAggregator(context),
        )