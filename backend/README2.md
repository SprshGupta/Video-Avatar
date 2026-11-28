# SnapKYC Backend — Voice Pipeline (Pipecat + Azure Voice Live)

The KYC voice flow was migrated from a **hand-rolled Azure Voice Live WebSocket
relay** to a **Pipecat pipeline** driven by an **Azure Voice Live plugin**
(copied from the Indigo agent). The HeyGen avatar stays on the browser
(`@heygen/liveavatar-web-sdk`); the backend feeds it PCM via the existing
WebSocket protocol, so the frontend is unchanged.

Original relay: 300+ lines of hand-rolled protocol translation.
New pipeline: ~500 lines of Pipecat processors + config, with proper barge-in,
multi-turn context, and cleaner error paths.

---

## Architecture

```
Browser  ──── WebSocket (JSON + binary PCM) ──── FastAPI /api/kyc/voice-live
   │                                                  │
   │                                                  ▼
   │                                          SnapKYCTransport
   │                                                  │
   │                                                  ▼
   │                                          Pipecat Pipeline
   │                                          [ input → ctx.user →
   │                                            AzureVoiceLiveLLMService →
   │                                            output → ctx.assistant ]
   │                                                  │
   │                                                  ▼
   │                                          Azure Voice Live
   │  ◄─── PCM24kHz TTS chunks ─── (STT + LLM + TTS in one WebSocket)
   │
   ▼
HeyGen SDK.repeatAudio(pcm)   (browser-side avatar lip-sync)
```

The HeyGen avatar and Azure Voice Live are two independent services glued
together in the browser: Voice Live generates the audio → backend forwards
it → browser feeds it into HeyGen's `repeatAudio()` for lip-sync.

---

## New / changed files

```
snap-kyc/backend/app/
├── pipecat/
│   ├── __init__.py
│   ├── azure_voicelive.py           # Copied verbatim from agent-indigo.
│   │                                  Provides AzureVoiceLiveLLMService,
│   │                                  InputParams, AzureVoiceLiveVADParams.
│   ├── azure_voicelive_config.py    # Single source of truth for Voice Live
│   │                                  config: model, voices, VAD tuning.
│   ├── snapkyc_transport.py         # Pipecat transport preserving the
│   │                                  existing browser WS protocol (JSON
│   │                                  control + binary PCM audio).
│   └── pipeline_factory.py          # Assembles the Pipeline([...]) +
│                                      speak_verbatim / switch_to_qa helpers.
├── routers/
│   └── voice_live.py                # Thin WS endpoint: handshake, build
│                                      prompts, kick off PipelineRunner.
├── services/
│   └── voice_live.py                # Persona + instruction builders only
│                                      (wire-format code deleted).
├── main.py                          # Adds loguru DEBUG file sink -> debug.log
└── .env                             # Only credentials for Voice Live and
                                       OpenAI; everything else lives in code.
```

Deleted from the old relay setup:
`build_session_config`, `speak_verbatim_event`, `kickoff_qa_event`,
`_turn_detection`, `_pump_responses`, and all the Azure OpenAI / VAD env vars
(now hardcoded in `pipecat/azure_voicelive_config.py`).

---

## Detailed file walkthrough

### `app/pipecat/__init__.py`

Empty file. Makes `pipecat/` a Python package so
`from app.pipecat.xxx import ...` works.

### `app/pipecat/azure_voicelive.py`  (≈94 KB, copied verbatim)

The Azure Voice Live plugin, lifted **as-is** from
`indigo/otp-agent2/agent-indigo/azure_voicelive.py`. It's a Pipecat
`LLMService` subclass that opens a WebSocket to Azure's realtime endpoint
and translates Voice Live's server events into Pipecat frames.

Public surface we actually use:
- **`AzureVoiceLiveLLMService`** — the service class instantiated by
  `azure_voicelive_config.build_azure_voice_live()`. Owns the WS connection,
  session config, session-instructions swap, function-tool dispatch, and
  interruption handling.
- **`InputParams`** — dataclass of Voice Live tuning knobs (VAD, EOU,
  transcription, echo/noise). Only a subset is set in our config; rest
  use plugin defaults.
- **`AzureVoiceLiveVADParams`** — nested tuning for the server-side VAD.
- **Methods we call directly** (from `pipeline_factory`):
  - `register_function(name, handler)` — hook for `finish_discussion`.
  - `update_instructions(new_system_prompt)` — swaps session prompt and
    triggers a reconnect (used on `begin_qa`).
  - `_connection.response.create(response={"instructions": ..., ...})` —
    private API used for the `response.create` override that forces
    verbatim scripted-line playback.
- **Frames the plugin EMITS downstream** that our transport listens for:
  `TranscriptionFrame`, `LLMTextFrame`, `TTSTextFrame`, `TTSStartedFrame`,
  `TTSStoppedFrame`, `TTSAudioRawFrame` (→ `OutputAudioRawFrame` after
  base transport), `LLMFullResponseStartFrame`, `LLMFullResponseEndFrame`,
  `InterruptionFrame`, `BotStartedSpeakingFrame`, `BotStoppedSpeakingFrame`.
- **Frame the plugin DOES NOT consume**: `LLMMessagesAppendFrame` — the
  handler is a literal `pass`. Every path in the plugin routes text to
  Azure via its own connection methods; frames appended by Pipecat's
  context aggregator DO reach the plugin's context via the normal
  aggregator flow, but a raw `LLMMessagesAppendFrame` push does not
  cause Azure to say anything. This is the reason we call
  `response.create` / `update_instructions` directly.

Not touched: DTMF handling, prompt-state-switching, safety tool gates,
Genesys-specific reconnect logic — all Indigo-specific dead code that
lives inside the file but is never wired in SnapKYC.

### `app/pipecat/azure_voicelive_config.py`  (≈120 lines)

**Single source of truth for Azure Voice Live configuration.** Everything
except the endpoint URL and API key is hardcoded here.

Contents:
- **`MODEL = "gpt-4.1"`** — Voice Live deployment name.
- **`AVATAR_MALE_VOICE`**, **`AVATAR_FEMALE_VOICE`**, **`AVATAR_FEMALE_VOICE_2`** —
  Azure DragonHD voice IDs. Voice picked by `(gender)` at session start.
- **`resolve_voice(language, gender)`** — pure function. Returns one of
  the constants above based on the avatar's gender. `language` param is
  accepted for API stability but ignored (DragonHD is multilingual).
- **`build_azure_voice_live(system_prompt, tools, language, gender)`** —
  the only public builder. Assembles an `AzureVoiceLiveLLMService` with:
  - Endpoint + credential from `settings` (from `.env`).
  - Voice from `resolve_voice()`.
  - Instructions = `system_prompt` (the assembled persona from
    `services/voice_live._scripted_instructions()`).
  - Tools = the finish_discussion definition.
  - `InputParams(...)` — 7 hardcoded fields: echo cancellation, noise
    reduction, semantic multilingual VAD, azure-speech transcription
    with `hi-IN,en-IN` auto-detect.
  - Logs `AzureVoiceLive voice resolved: <voice> (language=..., gender=...,
    model=...)` so you can verify the pick in `debug.log`.

### `app/pipecat/snapkyc_transport.py`  (≈380 lines)

**Custom Pipecat transport preserving the existing browser WS protocol.**
Wraps the FastAPI `WebSocket` in a `BaseTransport` so the pipeline can
treat it like any other transport.

Two inner classes:

**`SnapKYCInputTransport(BaseInputTransport)`** — reads the browser WS in
a background asyncio task and translates:
- Binary bytes → `InputAudioRawFrame` (24kHz PCM16 mono).
- `{"type":"speak", "text": ...}` → calls `self._speak_verbatim(text)`
  (the callback bound by `pipeline_factory`).
- `{"type":"begin_qa"}` → builds the QA nudge via
  `self._qa_nudge_builder()` and calls `self._switch_to_qa(nudge)`.
- `{"type":"interrupt"}` → pushes `InterruptionFrame` (browser-initiated
  barge-in).
- `{"type":"stop"}` → pushes `EndFrame`, stops the read loop.

**`SnapKYCOutputTransport(BaseOutputTransport)`** — intercepts frames
flowing downstream and serialises to the browser:
- `OutputAudioRawFrame` → `{"type":"audio", "audio":<b64>}`. Logs "Avatar
  SPEAKING" on the first chunk of each utterance (not every chunk).
- `TranscriptionFrame` → `{"type":"user_transcript", "text": ...}` +
  boxed log (`┌─ USER said`).
- `TTSTextFrame` deltas → buffered in `_tts_buf`.
- `LLMTextFrame` deltas → buffered in `_llm_buf` (diagnostic only).
- `LLMFullResponseEndFrame` → emits `{"type":"avatar_transcript", ...}`
  from `_tts_buf` (what was actually spoken). Logs both TTS and LLM
  buffers if they diverge — flags mispronunciation vs LLM improvisation.
- `TTSStoppedFrame` → `{"type":"audio_done"}` + logs chunk count for the
  finished utterance.
- `InterruptionFrame` → `{"type":"interrupted"}` only (deliberately does
  NOT send `audio_done` on interrupt — the frontend state machine treats
  audio_done as "advance", so sending it on interrupt causes the flow
  to jump forward every time the user speaks).

**`SnapKYCTransport(BaseTransport)`** — outer wrapper. Constructs the input
and output transports lazily on first `.input()` / `.output()` call.
Provides late-bind setters (`set_speak_verbatim`, `set_switch_to_qa`)
because the LLM service isn't built until the pipeline_factory runs,
but the transport is needed to build the pipeline.

### `app/pipecat/pipeline_factory.py`  (≈240 lines)

**Assembles the Pipecat pipeline and exposes the two direct-plugin
helpers that bypass `LLMMessagesAppendFrame`.**

Two module-level helper coroutines:

**`_voicelive_speak_verbatim(llm, text, language)`** — for scripted lines.
Waits up to 15s for `llm._session_ready` (race guard for early greeting
calls before Azure handshake finishes), then sends:
```python
await llm._connection.response.create(
    response={
        "modalities": ["text", "audio"],
        "instructions": "<language directive> Read this ALOUD word for word... "
                        f"Say ONLY this text and nothing else:\n\n{text}",
    }
)
```
Azure's per-response `instructions=` overrides the session prompt for
that one response — the model receives ONE directive (read the text)
and cannot improvise a different greeting.

**`_voicelive_switch_to_qa(llm, qa_nudge)`** — for `begin_qa`. Also waits
for session-ready, then:
```python
llm._run_llm_when_session_ready = True    # auto-fire first response after reconnect
await llm.update_instructions(qa_nudge)   # swaps system prompt + reconnects
```
The reconnect is a full disconnect + reconnect with the new instructions
in force. When the reconnected session becomes ready, the plugin
auto-fires an initial response (which becomes the first curated
question).

**`build_pipeline(...)`** — the assembly function called by the router.
Builds the LLM service, registers the `finish_discussion` tool
(handler wraps the router's `on_finish_discussion` callback and logs
if the tool fires prematurely), binds `_speak_verbatim` and `_switch_to_qa`
onto the transport, creates the context aggregator via
`llm.create_context_aggregator(context)` (NOT `context.create_context_aggregator()`
— that method was removed in Pipecat 0.0.105), constructs the
`Pipeline([...])`, wraps it in a `PipelineTask` with
`allow_interruptions=True`, and returns a `BuiltPipeline` dataclass
holding task + transport + llm.

**`make_transport(ws, qa_nudge_builder)`** — thin constructor helper.
Callbacks are late-bound after `build_pipeline` builds the LLM.

### `app/routers/voice_live.py`  (replaced, ≈220 lines)

**Thin WebSocket endpoint** that owns the session's lifecycle. Replaces
the ~300-line hand-rolled relay.

Flow:
1. Accept WS, guard on `settings.voice_live_enabled`.
2. Read the first `start` message; extract `language`, `gender`,
   `avatar_name`, `doc_id`, `customer_name`.
3. Log `Voice session START: ...` marker (bracketed with `====` for
   easy grepping in `debug.log`).
4. Call `_load_brief(doc_id, customer_name, language)` — resolves the
   policy brief (curated questions, facts, summary) via
   `sample_docs.get_brief()` first, then falls back to
   `customers.get_policy_brief()`. Logs question count + each `Qn:` line.
5. Build the initial scripted-mode system prompt via
   `_scripted_instructions()`. Log the full prompt to `debug.log`.
6. Fetch admin question guardrails via `guardrails.active_text("question")`
   and close over the value.
7. Define `_qa_nudge()` closure — builds the full Q&A-mode nudge on
   demand, called when `begin_qa` fires.
8. Define the `finish_discussion` tool schema.
9. Define `_on_finish()` closure — sends `{"type":"qa_done"}` to browser
   when the finish tool fires.
10. Call `make_transport(ws, qa_nudge_builder=_qa_nudge)`.
11. Call `build_pipeline(...)` → gets a `BuiltPipeline` with task + wired
    callbacks.
12. Run the pipeline via `PipelineRunner(handle_sigint=False).run(task)`.
13. On any exit (clean or exception): cancel the task, close the WS,
    log `Voice session END`.

`_load_brief()` is defined at module scope so it can be reused / tested
in isolation.

### `app/services/voice_live.py`  (changed, ≈180 lines, was ≈308)

**Persona + instruction builders only.** All wire-format code deleted.

What lives here:
- `FINISH_TOOL_NAME = "finish_discussion"` — the constant tool name
  imported by both `routers/voice_live.py` (to define the tool schema)
  and elsewhere.
- `_persona(name)` — builds the "You are Aarav/Meera..." persona
  block. Named after the randomly picked HeyGen avatar so the LLM's
  self-references match the on-screen avatar.
- `_language_directive(language)` — "IMPORTANT — LANGUAGE: Speak ONLY in
  Hindi/English..." block. Prevents code-switching to English inside
  a Hindi session.
- `_gender_note(gender, language)` — Hindi has gendered first-person
  verb forms; ensures a male avatar uses masculine forms and vice versa.
  Empty string for English sessions.
- **`_scripted_instructions(language, avatar_name, gender)`** — assembles
  the INITIAL system prompt sent to Voice Live via `instructions=` at
  session start. Contains persona + language + gender note + the strict
  "SCRIPTED MODE READ ALOUD RULES" (5 rules explicitly telling the LLM
  to read scripts word-for-word AND rule 6 forbidding tool calls in
  scripted phase).
- **`_qa_instructions(language, brief, first_name, question_guardrails,
  avatar_name, gender)`** — assembles the Q&A-mode nudge injected on
  `begin_qa` via `llm.update_instructions()`. Contains persona + Hindi/
  gender rules + admin guardrails + first name + STRICT Q&A rules
  (one question at a time, no policy monologues, curated questions in
  order) + full curated questions list + policy facts (reference only)
  + policy summary (reference only) + finish_discussion contract. If
  the brief has NO curated questions, appends the "OVERRIDE — NO
  QUESTIONS AVAILABLE" clause telling the LLM to bail via
  `finish_discussion` (which is why brief-loading failures collapse the
  flow to immediate completion).

Deleted:
- `build_session_config()` — was the JSON payload builder for Voice
  Live `session.update`; now the plugin builds its own via `InputParams`.
- `speak_verbatim_event()` — was the `response.create` payload for
  scripted lines; now built inline in `pipeline_factory._voicelive_speak_verbatim`.
- `kickoff_qa_event()` — was the response trigger after mode switch;
  now handled by `_run_llm_when_session_ready=True` + `update_instructions`.
- `_turn_detection()` — was the VAD/EOU JSON builder; now handled by
  the plugin via `InputParams`.

### `app/main.py`  (small change — loguru file sink)

Added `os` import + loguru configuration on startup:
- Removes the default loguru handler.
- Adds a colored **stderr sink** at DEBUG level (for live tailing).
- Adds a **file sink** to `snap-kyc/backend/debug.log` at DEBUG level
  with 50 MB rotation, 5 rotations kept, `enqueue=True` for
  thread-safe writes from async tasks.

Logs an initial line: `Log file: <absolute path>` so you always know
where to look.

### `app/config.py`  (trimmed — Voice Live section)

Removed 17 fields that used to configure Voice Live from `.env`:
`AZURE_VOICE_LIVE_API_VERSION`, `AZURE_VOICE_LIVE_MODEL`,
`AZURE_VOICE_LIVE_TEMPERATURE`, `AZURE_INPUT_AUDIO_FORMAT`,
`AZURE_TRANSCRIPTION_MODEL`, `AZURE_TRANSCRIPTION_LANGUAGE`,
`AZURE_VAD_TYPE`, `AZURE_VAD_THRESHOLD`, `AZURE_VAD_PREFIX_PADDING_MS`,
`AZURE_VAD_SILENCE_DURATION_MS`, `AZURE_VAD_SPEECH_DURATION_MS`,
`AZURE_VAD_REMOVE_FILLER_WORDS`, `AZURE_EOU_MODEL`,
`AZURE_EOU_THRESHOLD_LEVEL`, `AZURE_EOU_TIMEOUT_MS`,
`AZURE_VOICE_HI_MALE`/`AZURE_VOICE_HI_FEMALE`/`AZURE_VOICE_EN_MALE`/
`AZURE_VOICE_EN_FEMALE`.

Also deleted the `azure_voice_name()` method and `azure_voice_live_ws_url()`
method — both consumed by the deleted relay code.

What remained: `AZURE_VOICE_LIVE_ENDPOINT`, `AZURE_VOICE_LIVE_KEY`,
`azure_voice_live_key` property, `voice_live_enabled` property.

### `requirements.txt`  (added 5 lines)

```
pipecat-ai[silero,websocket,azure,openai]==0.0.105
azure-ai-voicelive[aiohttp]==1.1.0
azure-identity==1.25.2
azure-core==1.38.2
loguru==0.7.3
```

Same versions as `agent-indigo` so the plugin lifts cleanly. Also bumped
existing pins for compatibility with Pipecat 0.0.105:
`pillow 11.0.0 → 11.1.0`, `pydantic 2.10.3 → 2.10.6`,
`openai 1.57.0 → 1.74.0`, `fastapi 0.115.5 → 0.115.6`.

### `.env` / `.env.example`  (Voice Live section trimmed)

`.env.example` now shows only two Voice Live lines:
```
AZURE_VOICE_LIVE_ENDPOINT=
AZURE_VOICE_LIVE_KEY=
```
Everything else — model, voices, VAD, EOU — lives in code.

`debug.log` and `debug.log.*` added to `.gitignore`.

---

## Key design decisions

### 1. Scripted lines bypass the LLM's discretion

The frontend sends `{"type":"speak", "text":"Hello EKTA, I'm ..."}` for
scripted lines (greeting, PAN request, closing, etc.). If we let the LLM
process this as a normal user turn, it improvises a completely new response
— dropping the customer name, adding call-recording notices, hallucinating
brand names.

Fix: `pipeline_factory._voicelive_speak_verbatim` calls
`llm._connection.response.create(response={"instructions": <verbatim
directive>, "modalities": ["text", "audio"]})`. Azure Voice Live's
per-response `instructions=` OVERRIDES the session's system prompt for one
response, so the model receives exactly one directive: read the text.

### 2. Q&A mode switch via full session reconnect

`begin_qa` needs the LLM to permanently switch to Q&A behavior (curated
questions, `finish_discussion` tool, admin guardrails). The plugin's
`update_instructions(new_prompt)` method sets new instructions AND
reconnects — the LLM comes back with the new prompt in force AND
`_run_llm_when_session_ready = True` auto-fires the first curated question
after reconnect.

### 3. `LLMMessagesAppendFrame` is NOT used

The plugin has:
```python
elif isinstance(frame, LLMMessagesAppendFrame):
    pass   # no-op
```

Every attempt to append messages via this frame is silently dropped. The
plugin only accepts inputs via its own connection methods. This was the
core bug: pushing scripted lines via this frame did nothing, so the LLM
generated responses purely from the session prompt (hence the "Shyam" /
"SnapKYC verification" hallucinations).

### 4. `avatar_transcript` from `TTSTextFrame`, not `LLMTextFrame`

Voice Live emits two text streams:
- `RESPONSE_TEXT_DELTA` → `LLMTextFrame` (what the model *planned* to say)
- `RESPONSE_AUDIO_TRANSCRIPT_DELTA` → `TTSTextFrame` (what TTS is *actually*
  synthesizing to audio)

We capture `TTSTextFrame` for the browser's `avatar_transcript`, so the
transcript matches what the customer actually hears. If the two streams
diverge (planned ≠ spoken), the output transport logs both as a warning.

### 5. Configuration consolidation

Only credentials live in `.env`. All Voice Live tuning
(model name, voice names, VAD/EOU params, transcription language) is
hardcoded in `pipecat/azure_voicelive_config.py`. This prevents
environment drift and makes it a single-file review to see what the LLM is
configured to do.

---

## `.env` — required values

```
# Azure Voice Live — REQUIRED (voice engine)
AZURE_VOICE_LIVE_ENDPOINT=https://your-resource.cognitiveservices.azure.com/
AZURE_VOICE_LIVE_KEY=<your key>

# OpenAI direct — REQUIRED (policy Q&A generation + vision)
OPENAI_API_KEY=sk-...

# HeyGen LiveAvatar — REQUIRED (avatar visuals)
LIVEAVATAR_API_KEY=<your key>
LIVEAVATAR_API_URL=https://api.liveavatar.com
LIVEAVATAR_MODE=LITE
LIVEAVATAR_IS_SANDBOX=false
LIVEAVATAR_MAX_SESSION_DURATION=300

# Avatar pool — 1 male + 2 female, randomly picked per session
AVATAR_MALE_ID=<liveavatar avatar id>
AVATAR_FEMALE_1_ID=<liveavatar avatar id>
AVATAR_FEMALE_2_ID=<liveavatar avatar id>

# Session language ("hi-IN" | "en-IN")
ASSISTANT_LANGUAGE=hi-IN

# CORS — include your ngrok URL if tunneling
CORS_ORIGINS=http://localhost:3000,https://localhost:3000

# Auth (JWT signing secret)
AUTH_SECRET=<long random string>

# Optional — Azure OpenAI (blank = fall back to OPENAI_API_KEY)
AZURE_OPENAI_ENDPOINT=
AZURE_OPENAI_API_KEY=
AZURE_OPENAI_VISION_DEPLOYMENT=
```

If **all three** of `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`,
`AZURE_OPENAI_VISION_DEPLOYMENT` are set, vision + policy Q&A generation
uses Azure OpenAI. Blank any one → falls back to OpenAI direct.

Voice Live is separate and always uses `AZURE_VOICE_LIVE_*`.

---

## Setup

```bash
cd snap-kyc/backend

# Python 3.11 required (Pipecat + Azure SDK have no 3.14 wheels yet)
python3.11 -m venv .venv-311
source .venv-311/bin/activate
pip install --upgrade pip
pip install -r requirements.txt

# Copy the .env template and fill in credentials
cp .env.example .env
# (edit .env)

# Optional data stores (backend degrades to in-memory if not running)
docker compose up -d       # from snap-kyc/ — starts snapkyc-mongo + snapkyc-redis
```

---

## Run

```bash
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

Health check:
```bash
curl http://localhost:8000/api/health
```

Expected:
```json
{
  "openai_configured": true,
  "azure_openai": false,      // or true if you're using Azure OpenAI
  "voice_live": true,
  "mongo": true,              // or false with in-memory fallback
  "redis": true,
  ...
}
```

---

## Debugging

### Logs

Two sinks are configured in `app/main.py`:

- **stderr** — colored, live in the terminal running uvicorn
- **`debug.log`** — persistent file in `snap-kyc/backend/`, rotated at 50 MB,
  5 rotations kept, DEBUG level. Git-ignored.

Tail:
```bash
tail -f /Users/sparsh/Desktop/heygen-voicelive-avatar/snap-kyc/backend/debug.log
```

### Per-session log signature (in order)

```
Voice session START: language=hi gender=female avatar=Meera doc_id=... customer=...
Policy brief loaded: questions=8 facts=10 summary_chars=...        ← must be > 0
  Q1: <first curated question>
  Q2: ...
Initial SYSTEM prompt (N chars) — sent to Azure as `instructions=`:
  | <persona + language directive + scripted-mode rules>
Q&A guardrails: (none)                                              ← or the admin rules
AzureVoiceLive voice resolved: en-IN-Meera:DragonHDLatestNeural
AzureVoiceLive initialized: model=gpt-4.1, ...
Registered function handler: finish_discussion
Pipeline starting (runner.run)
Transport READY -> sending ready to browser

# Greeting phase
Browser -> speak (script, N chars):
  | नमस्ते EKTA, मैं Meera हूँ, ...
Calling llm.speak_verbatim(text) — Azure response.create with instructions override
speak_verbatim -> response.create sent (N chars)
Avatar SPEAKING (first PCM chunk out)
┌─ AVATAR said [TTS transcript, N chars]:
│  नमस्ते EKTA, मैं Meera हूँ, ...                                 ← should MATCH the script
└─
Avatar STOPPED speaking (utterance chunks=X)

# Q&A phase
Browser -> begin_qa (switching model to Q&A mode)
Q&A NUDGE built (N chars) — will be pushed as system message on begin_qa:
  | <curated questions + strict rules + facts>
Calling llm.switch_to_qa(nudge) — update_instructions + reconnect
switch_to_qa -> update_instructions sent (N chars)
Voice Live: reconnecting to apply updated instructions before first response
Connected to Azure Voice Live
Voice Live session ready.
┌─ AVATAR said [TTS transcript, N chars]:
│  <Q1>
└─

# User turn
┌─ USER said (STT final, N chars):
│  <user's answer>
└─
┌─ AVATAR said [TTS transcript, N chars]:
│  <Q2>
└─

# Barge-in
Browser -> interrupt (pushing InterruptionFrame)      ← if browser detected first
   OR
Interruption -> notifying browser (clear playback)    ← if Azure server VAD detected first

# End of Q&A
Tool call: finish_discussion fired -> qa_done to browser
Pipeline completed cleanly
Voice session END (customer=...)
```

### Common failure patterns

| Symptom | Cause | Fix |
|---|---|---|
| `speak_verbatim skipped — session not ready` | Frontend sent greeting before Voice Live handshake completed | Fixed — helper waits up to 15s |
| `Policy brief has NO curated questions` | Vision/chat backend (Azure OpenAI or OpenAI) failing | Check `/api/health` — `openai_configured` and/or `azure_openai` must be `true`; test `sample_docs.get_brief()` directly |
| Avatar says wrong name (e.g. "Ananya" instead of the customer) | Customer not in DB → `first_name` unresolved → LLM defaults to policyholder name in doc | Add the customer to DB, OR scrub the doc's name from the brief |
| `finish_discussion` fires immediately in Q&A | Policy brief empty → OVERRIDE clause tells LLM to call finish | Fix policy brief loading (see above) |
| Session ends when user speaks | InterruptionFrame path sending `audio_done` (advances frontend state machine) | Fixed — interrupted signal only, no audio_done |
| `LLM/TTS divergence detected` warning | LLM planned text ≠ TTS actually-spoken text | Rare; indicates TTS mispronunciation. Try a different voice. |

### Quick sanity check — brief loading

```bash
cd /Users/sparsh/Desktop/heygen-voicelive-avatar/snap-kyc/backend
source /Users/sparsh/Desktop/heygen-voicelive-avatar/snap-env/bin/activate
python -c "
import asyncio
from app.services import sample_docs
sample_docs._BRIEF_CACHE.clear()
brief = asyncio.run(sample_docs.get_brief('Life_sheild_premium_plan_ANANYA.pdf', 'hi'))
print('questions:', len(brief.get('questions') or []))
"
```

Expected: `questions: 8` (or however many the PDF yields). If `questions: 0`,
your vision/chat backend isn't reachable.

---

## Tuning knobs

### Voice per gender

`pipecat/azure_voicelive_config.py`:

```python
AVATAR_MALE_VOICE     = "en-IN-Arjun:DragonHDLatestNeural"
AVATAR_FEMALE_VOICE   = "en-IN-Aarti:DragonHDLatestNeural"   # or Meera
AVATAR_FEMALE_VOICE_2 = "en-IN-Neerja:DragonHDLatestNeural"  # reserved
```

### Voice Live model

Same file:

```python
MODEL = "gpt-4.1"           # or "gpt-realtime", depends on your Azure deployment
```

### VAD / EOU / transcription tuning

Currently uses plugin defaults. To tune, expand the `InputParams(...)` block
in `build_azure_voice_live()`:

```python
params=InputParams(
    echo_cancellation=True,
    echo_cancellation_type="server_echo_cancellation",
    noise_reduction=True,
    noise_reduction_type="azure_deep_noise_suppression",
    turn_detection_type="azure_semantic_vad_multilingual",
    enable_input_transcription=True,
    transcription_model="azure-speech",
    transcription_language="hi-IN,en-IN",
    # add these if you need to tune:
    # vad=AzureVoiceLiveVADParams(threshold=0.5, silence_duration_ms=1200, ...),
    # eou_threshold="medium",
    # eou_timeout=2,
)
```

### Persona / scripted-mode rules

`services/voice_live.py::_scripted_instructions()` — the initial system
prompt sent to Voice Live. Contains persona, language directive, gender
note, and the strict "read aloud, do not paraphrase" rules.

### Q&A rules + curated questions injection

`services/voice_live.py::_qa_instructions()` — assembles the Q&A-mode
system prompt from persona + curated questions + policy facts + admin
guardrails + finish_discussion contract.

### Scripted line text

`snap-kyc/frontend/app/components/scripts.ts` — the text of every scripted
line sent from the frontend to the backend via `{"type":"speak"}`.

---

## Wire protocol (unchanged from the old relay)

```
Browser -> backend:
  {"type":"start", "language", "gender", "avatar_name", "doc_id", "customer_name"}  (first)
  {"type":"speak", "text"}         scripted line, said verbatim
  {"type":"begin_qa"}              switch to Q&A mode
  {"type":"interrupt"}             barge-in
  {"type":"stop"}                  end session
  <binary frame>                   raw PCM16 24kHz mono mic audio

backend -> Browser:
  {"type":"ready"}
  {"type":"audio", "audio": <b64>}
  {"type":"audio_done"}
  {"type":"interrupted"}                          ← NEW (server VAD barge-in)
  {"type":"user_transcript", "text"}
  {"type":"avatar_transcript", "text"}
  {"type":"qa_done"}                              (finish_discussion tool fired)
  {"type":"error", "message"}
```

---

## Known issues / follow-ups

1. **Customer name not in DB → avatar uses PDF's policyholder name.**
   Add customer records for test names, or scrub the PDF's name from the
   brief before injection.

2. **HeyGen sandbox 120s cap.** If `LIVEAVATAR_IS_SANDBOX=true`, sessions
   die at 2 minutes. Set to `false` for production.

3. **No reconnect on HeyGen session drop.** Backend detects it but doesn't
   attempt to reopen. Frontend shows "session ended."

4. **`AZURE_OPENAI_CHAT_DEPLOYMENT` fallback.** When Azure OpenAI is
   enabled and this is blank, vision deployment is reused for chat calls.
   Fine if you have one gpt-4o deployment serving both.

5. **Transliteration deleted.** Earlier attempt to substitute Latin
   names with Devanagari for Hindi TTS was removed — the actual bug was
   LLM improvisation, not TTS mispronunciation.
