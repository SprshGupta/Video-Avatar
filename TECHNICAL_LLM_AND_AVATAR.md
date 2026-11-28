# SnapKYC — LLM & Avatar Technical Reference

_How the AI layers actually work: which models, which versions, how they're wired, and what they cost._

> Scope: this document explains the **LLM (OpenAI)** and **avatar (HeyGen LiveAvatar)** subsystems only — not the whole app. Everything here is taken from the live code (`backend/app/services/openai_service.py`, `backend/app/routers/avatar.py`, `backend/app/routers/analysis.py`, `backend/app/config.py`, `frontend/app/components/Avatar.tsx`).

---

## 1. The big picture

SnapKYC uses **two independent AI providers**, each doing a different job:

| Layer | Provider | What it does |
|-------|----------|--------------|
| **Brain** (understanding + language) | **OpenAI** | Reads documents, matches faces, writes what the avatar says, quizzes on the policy, grades answers |
| **Face + Voice** (presentation) | **HeyGen LiveAvatar** + **OpenAI TTS** | Shows a talking human avatar and lip-syncs the spoken audio |

The crucial design decision: **the avatar has no brain of its own.** We run it in **LITE mode**, which means HeyGen never runs its own LLM and never listens to a microphone. HeyGen only renders a face and lip-syncs whatever audio we hand it. **All intelligence is ours (OpenAI); HeyGen is purely a visual mouthpiece.**

```
                        ┌────────────────────────────────────────────┐
                        │                 BROWSER                      │
                        │  camera │ mic (Web Speech) │ <video> avatar  │
                        └───┬───────────┬────────────────────▲────────┘
                            │ images    │ user speech→text    │ video+audio stream
                            ▼           ▼                     │
                        ┌────────────────────────────────┐    │
                        │        FastAPI backend          │    │
                        │                                 │    │
                        │  OpenAI GPT-4o  (vision)  ──────┼─┐  │
                        │  OpenAI GPT-4o-mini (chat) ─────┼─┤  │
                        │  OpenAI gpt-4o-mini-tts  ───────┼─┼──┼─► PCM audio
                        │  HeyGen token proxy  ───────────┼─┼──┘
                        └─────────────────────────────────┘ │
                                    │ mints session token    │
                                    ▼                         │
                        ┌─────────────────────────────────┐  │
                        │   HeyGen LiveAvatar (LITE)       │──┘ renders + lip-syncs
                        └─────────────────────────────────┘
```

---

## 2. The LLM layer (OpenAI)

### 2.1 Models in use

Configured in `backend/app/config.py`. All are overridable via `.env` — code never hard-codes a model name.

| Config key | Default value | Used for |
|-----------|---------------|----------|
| `OPENAI_MODEL` | **`gpt-4o`** | Vision: document reading, OCR, face matching |
| `OPENAI_CHAT_MODEL` | **`gpt-4o-mini`** | Language: conversation, policy brief, grading |
| `OPENAI_TTS_MODEL` | **`gpt-4o-mini-tts`** | Text-to-speech (the avatar's voice) |
| `OPENAI_TTS_VOICE` | **`nova`** | Default voice (per-avatar override — see §3.4) |

**On versioning:** `gpt-4o` and `gpt-4o-mini` are *rolling aliases* — OpenAI points them at their current stable snapshot (e.g. `gpt-4o-2024-08-06`). We use the alias deliberately so we always get the latest stable snapshot without a code change. To **pin** a specific snapshot for reproducibility, set the exact dated ID in `.env` (e.g. `OPENAI_MODEL=gpt-4o-2024-11-20`).

> Note: the repo also defines model names for the newest Claude/GPT families elsewhere, but the KYC pipeline as shipped runs entirely on the GPT-4o family above.

### 2.2 Why two different chat models?

- **`gpt-4o` (full)** — used only where we need **vision** and high accuracy: is this a real PAN card? what's the number? is the selfie the same person as the ID photo? These are correctness-critical and worth the higher cost.
- **`gpt-4o-mini`** — used for **text-only** tasks: generating friendly spoken lines, turning a policy PDF into a Q&A brief, grading answers. These are cheap, high-volume, and don't need the flagship model.

This split is the single biggest cost lever in the system (see §4).

### 2.3 Every OpenAI call, one by one

All live in `backend/app/services/openai_service.py`. Every function is **fail-safe** — on any network/parse/auth error it returns a safe default instead of throwing, so a KYC session never crashes because OpenAI hiccuped.

| Function | Model | Temp | Max tokens | Input | Output | When it runs |
|----------|-------|------|-----------|-------|--------|--------------|
| `analyze_document()` | `gpt-4o` | 0 | — | prompt + 1 image (`detail:"high"`) | JSON: readable / issues / authenticity / fields / number bbox | Each PAN/Aadhaar capture attempt |
| `match_faces()` | `gpt-4o` | 0 | — | prompt + 2 images (selfie + ID) | JSON: same_person / confidence / reason | After selfie capture |
| `ocr_image()` | `gpt-4o` | 0 | — | prompt + 1 image | Plain transcribed text | When a policy PDF needs OCR (admin-side, cached) |
| `converse()` | `gpt-4o-mini` | 0.6 | 200 | system + context + ≤12 history turns | JSON: `{speech, done}` | Open-floor policy Q&A / dynamic lines |
| `build_policy_brief()` | `gpt-4o-mini` | 0.2 | 900 | policy text (≤14k chars) | JSON: summary / facts / questions[] | Once per policy doc — **cached** |
| `grade_policy_answers()` | `gpt-4o-mini` | 0 | 800 | summary + facts + Q/A pairs | JSON: per-answer correct + expected | Once at end of session |
| `synthesize_speech()` | `gpt-4o-mini-tts` | — | — | text line | Raw PCM audio (24kHz/16-bit/mono) | Every line the avatar speaks |

Key detail on **`response_format={"type":"json_object"}`** — every non-TTS call forces the model to emit a single JSON object. We parse it into strict Pydantic models and drop anything unexpected, so a hallucinated field or malformed reply can never corrupt the flow.

### 2.4 The conversation model ("Aria")

The avatar's persona is a fixed **system prompt** (`_CHAT_SYSTEM_PROMPT`). Highlights of what it enforces:

- **Short** replies (1–2 sentences) because they're read aloud.
- **Grounded**: it may only use customer details and policy facts we pass in. It's explicitly told *never* to invent verification results, account numbers, balances, or policy details, and never to mention another customer.
- **On-rails**: it does **not** control the KYC steps. The app's **state machine** decides what happens (capture PAN → Aadhaar → selfie → policy → done); the LLM only produces the words. This is the "hybrid control" design — deterministic flow, natural language.
- **Safe**: never asks for passwords, OTPs, full card numbers, or CVV; deflects anything off-topic.

Each turn also gets a **step hint** (`_STEP_HINTS`) telling it what's happening right now (`greeting`, `pan_capture`, `policy_discussion`, etc.), plus the customer context and recent dialogue (capped at 12 turns to bound token cost).

### 2.5 Policy Q&A: how questions come from the actual PDF

To guarantee questions are grounded in the selected document (and not improvised):

1. `build_policy_brief()` reads the policy text **once** and produces `{summary, facts, questions[]}`. Questions are engineered to be **value-eliciting** ("What is your sum assured?") rather than yes/no, and must map to a real fact in the document.
2. The result is **cached** (per doc), so repeat sessions on the same policy pay the LLM cost only once.
3. The frontend fetches these curated questions (`GET /api/kyc/policy-questions`) and the avatar asks them **verbatim** — the LLM doesn't get a chance to drift.
4. At the end, `grade_policy_answers()` compares what the customer said against the `facts` and returns ✓/✗ + the expected value, which is saved to the report.

### 2.6 Text-to-speech (the voice)

`synthesize_speech()` calls `gpt-4o-mini-tts` and requests **`response_format="pcm"`** — raw 16-bit / 24 kHz / mono PCM. This exact format matters: it's what HeyGen's `repeatAudio()` needs to lip-sync (see §3.3). Audio is generated per line, and the frontend **caches** each line's audio and can **prefetch** it (e.g. warm the greeting while the avatar is still connecting) so speech starts with no gap.

---

## 3. The avatar layer (HeyGen LiveAvatar)

### 3.1 What HeyGen actually provides

A **real-time streaming video avatar** — a photorealistic talking human rendered live and delivered to the browser over WebRTC via the `@heygen/liveavatar-web-sdk`. We use it in **LITE mode**:

- `voiceChat: false` → **no microphone**, **no HeyGen LLM**. HeyGen never "thinks."
- We push audio into it; it lip-syncs. That's the whole contract.

Config — the two columns show the **code default** (`config.py`) and the **live value** currently set in `backend/.env`:

| Key | Code default | **Live (`.env`)** | Meaning |
|-----|--------------|-------------------|---------|
| `LIVEAVATAR_API_URL` | `https://api.liveavatar.com` | (default) | HeyGen LiveAvatar API base |
| `LIVEAVATAR_MODE` | `LITE` | `LITE` | We drive every line; no server-side LLM |
| `LIVEAVATAR_IS_SANDBOX` | `true` | **`false`** | `false` = **paid production tier** (multiple concurrent sessions, real per-minute billing). `true` = free dev tier: 1 concurrent session, 2-min cap |
| `LIVEAVATAR_MAX_SESSION_DURATION` | `120` | **`250`** | Max seconds per session before it auto-ends |
| `LIVEAVATAR_API_KEY` | _(secret, .env)_ | _(secret)_ | Never sent to the browser |

> **This deployment runs in production mode:** `LIVEAVATAR_IS_SANDBOX=false`, so sessions are **billed per minute** and are not subject to the sandbox's 1-concurrent / 2-minute limits. Sessions auto-end at **250 seconds**. (Sandbox mode is free but limited to one concurrent session and a hard 2-minute cap — only useful for local dev.)

> **Don't confuse `MODE` with `IS_SANDBOX`** — they're unrelated. `MODE` (`LITE`/`FULL`) decides **how much of the avatar's brain HeyGen runs**; `IS_SANDBOX` (`true`/`false`) decides **billing tier** (free-dev vs paid-production). We run **LITE + production** (`IS_SANDBOX=false`).

### 3.1a LITE vs FULL mode — what's the difference?

This is the single most important architectural choice in the avatar layer. HeyGen's LiveAvatar can run in two fundamentally different modes:

| | **LITE** (what we use) | **FULL** |
|---|------------------------|----------|
| **Who does the thinking?** | **We do.** HeyGen runs *no* LLM. | **HeyGen does.** HeyGen runs its own conversational LLM. |
| **Microphone / listening** | **Off** (`voiceChat:false`). HeyGen never hears the user. | **On.** HeyGen does its own speech-to-text on the user's mic. |
| **What we send it** | The exact **audio** (or text) to speak — nothing else. | A goal/knowledge base; HeyGen decides what to say. |
| **How it speaks** | Lip-syncs our audio via `repeatAudio()`. | Generates its own reply, its own TTS, its own audio. |
| **Who controls the words** | **100% us** — every sentence is ours, deterministic. | HeyGen's LLM — words vary, harder to constrain. |
| **Voice** | **Our** TTS (OpenAI `gpt-4o-mini-tts`), any voice we pick. | HeyGen's built-in voices. |
| **Cost** | Lower — you pay for streaming minutes only; the "brain" is your own cheap OpenAI calls. | Higher — you also pay for HeyGen's LLM + STT + TTS per session. |
| **Best for** | Regulated / scripted flows where every word must be controlled and auditable (**exactly KYC**). | Open-ended chatbots / demos where you want a plug-and-play talking assistant with minimal backend. |

**In plain terms:**

- **LITE = a puppet.** HeyGen gives you a photorealistic mouth and face. You feed it audio; it moves its lips to match. It has no idea what it's saying, can't hear the user, and never improvises. All intelligence lives in *your* backend.
- **FULL = an autonomous agent.** HeyGen gives you a complete talking AI: it listens to the user's microphone, transcribes it, runs its own LLM to decide a response, synthesizes speech, and lip-syncs — all inside HeyGen. You mostly just configure a persona/knowledge base.

**Why SnapKYC deliberately chose LITE:**

1. **Control & compliance.** In KYC, the assistant must *never* invent a verification result, a policy figure, or go off-script. With LITE, every spoken word originates from our own state machine + OpenAI prompts that we fully control and audit. FULL would hand word choice to HeyGen's LLM — unacceptable for a regulated identity flow.
2. **Grounding.** Policy questions must come from the *specific* selected PDF (curated, verbatim). LITE lets us inject exactly those; FULL's LLM wouldn't reliably stay grounded.
3. **Cost.** We avoid paying HeyGen for a second LLM + STT + TTS — our `gpt-4o-mini` + `gpt-4o-mini-tts` do that far cheaper.
4. **Flexibility.** We pick the TTS voice per avatar (gender-matched), swap OpenAI models, and reuse the same brain across other channels — none of which FULL allows.

The trade-off: LITE means **we** are responsible for the whole conversation loop — capturing the user's speech (we use the browser's Web Speech API), deciding the next line (our state machine + OpenAI), and generating audio (OpenAI TTS). FULL would give all of that for "free" from HeyGen, at the cost of control. For KYC, control wins.

### 3.2 The token proxy (why the API key is safe)

`backend/app/routers/avatar.py` — `POST /api/kyc/avatar-token`:

1. Browser asks the backend for a session token (never has the API key).
2. Backend picks an avatar from the pool (§3.4), then `POST`s to `{LIVEAVATAR_API_URL}/v1/sessions/token` with the `X-API-KEY` header and `{mode, avatar_id, is_sandbox, max_session_duration}`.
3. It returns **only** `{session_token, session_id, voice}` to the browser — a short-lived token, plus which TTS voice to use.

The `avatar_id` and mode are **baked into the token server-side** — the client SDK reads them from the token and cannot change them.

**Cloudflare gotcha (already fixed):** HeyGen's API sits behind Cloudflare, which returns *error 1010* and 403s requests whose User-Agent looks like a bot (the default `python-httpx/…`). From datacenter IPs (like our EKS pods) this blocked token minting and surfaced as a **502** on the deployed site. Fix: the token request sends **browser-like headers** (a real Chrome `User-Agent`). This is in the code and commented.

### 3.3 How a line gets spoken (the full round-trip)

`frontend/app/components/Avatar.tsx` exposes an imperative handle: `speak()`, `prefetch()`, `interrupt()`, `stop()`.

```
state machine wants to say X
        │
        ▼
Avatar.speak(X)
        │   1. loadTts(X): cache hit? → use it.
        │      else POST /api/kyc/tts {text:X, voice} → base64 PCM → cache it
        ▼
   got audio?  ──no──►  fallbackSpeak(X)  (browser SpeechSynthesis, prefers a female voice)
        │yes
        ▼
   poll up to ~4s for session.state === CONNECTED
        │
        ▼
   session.repeatAudio(base64 PCM)  ──►  HeyGen lip-syncs & streams video+audio to <video>
```

Notes:

- **Why `repeatAudio` and not "speak text"?** In LITE mode HeyGen's text-speak path is disabled — we *must* supply audio. That's the entire reason the TTS layer exists.
- **The 4-second poll** avoids a race: the stream can be "ready" a beat before the session is `CONNECTED`. Rather than immediately falling back to the (wrong-gendered) browser voice, `speak()` waits.
- **`stop()`** ends the session so we stop consuming HeyGen minutes. It's called on unmount and when the user hits "Stop Verification." A `disposed` guard also tears down any session orphaned by React StrictMode's double-mount in dev — so we never leave a paid session running.

### 3.4 The 3-avatar random pool (and strict voice matching)

Every session randomly picks **one of three avatars** (`settings.avatar_pool`, chosen in the token route via `random.choice`):

| Avatar | ID | Gender | TTS voice |
|--------|-----|--------|-----------|
| Silas (customer support) | `dc2935cf-5863-4f08-943b-c7478aea59fb` | male | `ash` |
| June (HR) | `65f9e3c9-d48b-4118-b73a-4ae2e3cbb8f0` | female | `nova` |
| Katya (sitting) | `073b60a9-89a8-45aa-8902-c358f64d2852` | female | `shimmer` |

If none are configured, it falls back to the single `LIVEAVATAR_AVATAR_ID` + `OPENAI_TTS_VOICE`.

**Strict gender/voice matching:** the voice is chosen *in the same token response* as the avatar and returned together (`{session_token, voice}`). The frontend sets `voiceRef` **only after** confirming the setup wasn't superseded (`if (disposed) return;`). This was a deliberate fix for a StrictMode double-mount race that once made a **female avatar speak with a male voice** — now a discarded init can never leak its voice into the surviving session.

- OpenAI TTS voices: **male** = `onyx` / `echo` / `ash`; **female** = `nova` / `shimmer` / `coral` / `sage`.

---

## 4. Costs

> ⚠️ **These are estimates for planning, not a bill.** Provider pricing changes and depends on your plan, region, and negotiated rates. Always confirm against your **OpenAI usage dashboard** and **HeyGen plan** before quoting real numbers. Figures below reflect published list prices around the project's build window.

### 4.1 Per-request unit prices (approximate list prices)

| Item | Approx. price |
|------|---------------|
| `gpt-4o` input | ~$2.50 / 1M tokens |
| `gpt-4o` output | ~$10.00 / 1M tokens |
| `gpt-4o` image (`detail:"high"`) | ~700–1,100 tokens per image (billed as input) |
| `gpt-4o-mini` input | ~$0.15 / 1M tokens |
| `gpt-4o-mini` output | ~$0.60 / 1M tokens |
| `gpt-4o-mini-tts` | ~$0.015 / minute of audio (token-based; ≈ a few cents per session) |
| **HeyGen LiveAvatar (interactive streaming)** | **Sandbox: free.** Production: **billed per minute of active session** (plan-dependent, roughly ~$0.10–$0.30/min on typical interactive-avatar tiers) |

### 4.2 Illustrative cost of one completed verification

Assuming: 1 PAN + 1 Aadhaar capture (+1 retry), 1 face match, ~2–4 minutes of avatar time, ~5–8 spoken questions plus greeting.

| Component | Calls | Est. cost |
|-----------|-------|-----------|
| Document analysis (`gpt-4o` vision) | ~3 | ~$0.015 |
| Face match (`gpt-4o` vision, 2 images) | 1–2 | ~$0.010 |
| Policy brief (`gpt-4o-mini`) | cached → ~0 after first | ~$0.002 (first only) |
| Answer grading + open-floor chat (`gpt-4o-mini`) | few | ~$0.002 |
| TTS (`gpt-4o-mini-tts`) | per line | ~$0.02–0.05 |
| **HeyGen avatar streaming** | 2–4 min | **~$0.20–1.20** ← dominant |
| **Total per verification** | | **≈ $0.25 – $1.30** |

**Takeaways:**

1. **The avatar streaming minutes dominate the cost** — far more than all OpenAI calls combined. The cheapest lever is keeping sessions short and calling `stop()` promptly (both already done).
2. **OpenAI is cheap** because vision (the expensive model) is used sparingly and everything conversational runs on `gpt-4o-mini`.
3. **The policy brief is cached**, so a batch of customers on the same policy pays the brief cost once.

### 4.3 Built-in cost/abuse guards

| Guard | Where | Effect |
|-------|-------|--------|
| `ANALYZE_RATE_LIMIT = 15` | `analysis.py` / Redis | Caps `/analyze` calls per session → 429 beyond that (stops runaway vision spend) |
| History cap (12 turns) | `converse()` | Bounds chat input tokens |
| `max_tokens` on chat/brief/grade | `openai_service.py` | Bounds output tokens (200 / 900 / 800) |
| Policy-brief cache | `sample_docs` / `customers` | One brief per doc, reused |
| TTS cache + prefetch | `Avatar.tsx` | Each unique line synthesized once |
| `LIVEAVATAR_MAX_SESSION_DURATION = 250` | token request | Hard cap on avatar seconds per session (~4 min) |
| `stop()` on unmount / "Stop Verification" | `Avatar.tsx` | Ends avatar billing immediately |

---

## 5. Configuration quick-reference

Everything is set in `backend/.env` (never committed). The relevant keys:

```dotenv
# OpenAI
OPENAI_API_KEY=sk-...            # secret
OPENAI_MODEL=gpt-4o             # vision (docs, faces, OCR)
OPENAI_CHAT_MODEL=gpt-4o-mini   # conversation, brief, grading
OPENAI_TTS_MODEL=gpt-4o-mini-tts
OPENAI_TTS_VOICE=nova           # default; per-avatar voices override

# HeyGen LiveAvatar
LIVEAVATAR_API_KEY=...           # secret — never sent to the browser
LIVEAVATAR_API_URL=https://api.liveavatar.com
LIVEAVATAR_MODE=LITE
LIVEAVATAR_IS_SANDBOX=false        # production (this deployment); true = free dev tier
LIVEAVATAR_MAX_SESSION_DURATION=250

# Avatar pool (1 male + 2 female, chosen at random)
AVATAR_MALE_ID=dc2935cf-...      AVATAR_MALE_VOICE=ash
AVATAR_FEMALE_1_ID=65f9e3c9-...  AVATAR_FEMALE_1_VOICE=nova
AVATAR_FEMALE_2_ID=073b60a9-...  AVATAR_FEMALE_2_VOICE=shimmer
```

**To change the presenter:** edit the avatar IDs/voices — no code change.
**To pin model versions:** set the dated snapshot IDs (e.g. `gpt-4o-2024-11-20`).
**Production status:** already live (`LIVEAVATAR_IS_SANDBOX=false`) against a real HeyGen plan — sessions are billed per minute. Keep secret keys rotated.

---

## 6. One-paragraph summary

SnapKYC's intelligence is **entirely OpenAI's**: `gpt-4o` handles the vision-critical work (reading PAN/Aadhaar cards, matching the selfie to the ID photo), while the cheaper `gpt-4o-mini` writes the avatar's conversational lines, turns policy PDFs into grounded Q&A, and grades answers. `gpt-4o-mini-tts` turns those lines into PCM audio. **HeyGen LiveAvatar runs in LITE mode as a pure visual mouthpiece** — no LLM, no mic — lip-syncing the audio we send via `repeatAudio()`; its API key never leaves the server, and each session randomly picks one of three gender-matched avatars. Cost per completed verification is roughly **$0.25–$1.30**, and it's **dominated by HeyGen's per-minute streaming**, not by OpenAI — which is exactly why sessions are kept short and torn down promptly.
