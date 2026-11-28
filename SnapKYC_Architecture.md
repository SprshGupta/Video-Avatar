# SnapKYC — Guided Identity Verification with HeyGen Avatar Assistant
## Technical Architecture & Implementation Document

**Product:** SnapKYC — *snap-and-verify identity in under a minute*
**Version:** 2.1 (Python / FastAPI stack)
**Prepared for:** Dharmendra Kumar / Whilter AI
**Date:** July 2026
**Scope:** Lighter identity verification (not regulated financial V-CIP KYC)

---

## 1. Executive Summary

**SnapKYC** is a web portal that runs a **guided, live-camera identity verification** flow. A HeyGen avatar acts as a virtual assistant: it greets the user by name, confirms readiness, then walks them step-by-step through presenting identity documents (PAN card, Aadhaar card, etc.) to the camera. Documents are captured, read by AI (OpenAI Vision / GPT-4o), and displayed beside the live video. If a document is unreadable or badly positioned, the avatar re-prompts and an on-screen rectangle guides placement. Once captured, extracted details are shown for user confirmation. On success, the avatar thanks the user and the session completes.

**Core design decision:** The avatar is a **scripted presenter driven by your own state machine**, *not* a free-form conversational AI. You control exactly what it says at each step. This is critical for a compliance flow — you never want an avatar improvising during identity verification.

---

## 2. Key Architectural Decision: Avatar Mode

HeyGen has migrated "Interactive Avatar" to **LiveAvatar** (`@heygen/liveavatar-web-sdk`). The old `@heygen/streaming-avatar` package is deprecated. LiveAvatar offers two integration modes:

| Mode | Who runs the AI pipeline (ASR→LLM→TTS) | Fit for this project |
|------|----------------------------------------|----------------------|
| **FULL mode** | HeyGen runs the whole conversational stack | ❌ Overkill — you don't want the avatar "thinking" during KYC |
| **LITE mode** | **You** bring your own logic; HeyGen only renders speech + video you drive | ✅ **This is what you want** |

In **LITE mode** you call a "speak this text" command at each step. The avatar just says exactly what you tell it. Your application logic (the state machine) decides *what* it says and *when*. Cost is also lower in Lite mode (~1 credit = 1 minute vs 30 seconds in Full).

> The document reading, quality checks, and detail extraction are handled **entirely by your OpenAI key** — completely separate from HeyGen. HeyGen is purely the "face + voice" layer.

---

## 3. High-Level System Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                         BROWSER (Next.js)                          │
│                                                                    │
│  ┌──────────────┐   ┌───────────────┐   ┌─────────────────────┐  │
│  │ User Webcam   │   │ HeyGen        │   │ Captured Document   │  │
│  │ (getUserMedia)│   │ LiveAvatar    │   │ Preview Panel       │  │
│  │  + rectangle  │   │ (PIP video)   │   │ + extracted fields  │  │
│  │   overlay     │   │               │   │                     │  │
│  └──────┬───────┘   └───────┬───────┘   └──────────┬──────────┘  │
│         │                   │                        │             │
│         │  frame capture    │ speak() commands       │             │
│         ▼                   ▲                        ▲             │
│  ┌────────────────────────────────────────────────────────────┐  │
│  │         KYC State Machine (client orchestrator)              │  │
│  └────────────────────────┬───────────────────────────────────┘  │
└───────────────────────────┼───────────────────────────────────────┘
                            │ HTTPS (REST / WebSocket)
                            ▼
┌───────────────────────────────────────────────────────────────────┐
│                   BACKEND (FastAPI / Python)                         │
│                                                                      │
│  ┌────────────────┐  ┌──────────────────┐  ┌────────────────────┐  │
│  │ Session &       │  │ HeyGen Token      │  │ Document Analysis   │  │
│  │ KYC Orchestrator│  │ Proxy             │  │ Service             │  │
│  │ (state, audit)  │  │ (mints LA token)  │  │ (calls OpenAI)      │  │
│  └───────┬────────┘  └────────┬─────────┘  └──────────┬─────────┘  │
│          │                    │                        │            │
│          ▼                    ▼                        ▼            │
│    ┌──────────┐        ┌────────────┐         ┌──────────────┐     │
│    │ MongoDB   │        │ HeyGen /    │         │ OpenAI API    │     │
│    │ (motor,   │        │ LiveAvatar  │         │ (GPT-4o       │     │
│    │  async)   │        │ API         │         │  Vision)      │     │
│    └──────────┘        └────────────┘         └──────────────┘     │
│    ┌──────────┐                                                     │
│    │ Redis     │  (session state / rate-limit / temp doc buffers)   │
│    │ (redis-py)│                                                     │
│    └──────────┘                                                     │
└───────────────────────────────────────────────────────────────────┘
```

Backend swapped from Spring Boot to **FastAPI (Python)**. Frontend, data stores, and external APIs are unchanged.

---

## 4. Technology Stack

### Frontend
- **Next.js** (React) — you already use this
- **`@heygen/liveavatar-web-sdk`** — avatar streaming (LITE mode)
- **`getUserMedia` / MediaDevices API** — access user's webcam
- **Canvas API** — capture frames from the live video, draw the rectangle guide overlay
- **WebSocket client** (or polling) — receive state transitions / quality feedback from backend if you do server-side analysis

### Backend (FastAPI / Python)
- **FastAPI** — async, Pydantic-validated, auto-generated API docs. Async fits an I/O-bound app that mostly waits on OpenAI + HeyGen.
- **Uvicorn** — ASGI server
- **openai** (official Python SDK) — GPT-4o Vision calls; Python-first, best examples/docs
- **Pydantic** — enforces the `{readable, issues, fields}` analysis contract and all request/response models
- **motor** — async MongoDB driver (or **beanie** as an async ODM on top)
- **redis-py** (async) — session state, rate limiting, temp image buffers
- **httpx** — async HTTP client for the HeyGen token proxy
- **Pillow** — crop/encode captured frames (optional server-side; can also be done client-side)

> **Why Python over Spring Boot for this project:** the backend is thin (token proxy + OpenAI relay + validation + persistence), and the bulk of the work is AI/vision orchestration where Python's ecosystem is denser and more current. It also aligns with your Agentic RMS (FastAPI + LangGraph) direction. Spring Boot would only win on raw ship-speed *for you today* given your Java background — but this is a contained, low-risk place to add Python/AI reps.

### Data
- **MongoDB** — KYC sessions, extracted document data, audit log, verification status
- **Redis** — live session state, rate limiting, temporary encrypted document image buffers (short TTL)

### External APIs
- **HeyGen LiveAvatar API** (`api.liveavatar.com`) — avatar
- **OpenAI API** — GPT-4o Vision for document reading (you have the key)

---

## 5. What You Need — Accounts, Keys, Assets

### Accounts & Credentials
1. **HeyGen / LiveAvatar account** — sign up at `app.liveavatar.com` (same login as HeyGen). Get your **LiveAvatar API key** from the developers page.
   - The token/secret mechanism was removed; you mint session tokens via `POST https://api.liveavatar.com/v1/sessions/token` with header `X-API-KEY`.
   - A **paid plan (Pro/Scale/Enterprise)** is required to remove the HeyGen watermark from your embedded avatar. Pro is ~$19/month for 150 credits (~75 min Full / ~150 min Lite streaming). For KYC each session is short (2–4 min), so estimate credits against expected daily volume.
   - Free/sandbox tier: 1 concurrent session, 2-min max — fine for development, **not** for production concurrency.
2. **OpenAI API key** — ✅ you have this. You'll use **GPT-4o** (vision-capable) for document reading.
3. **Domain with HTTPS** — `getUserMedia` (camera) **only works on HTTPS or localhost**. Mandatory.

### Avatar Asset
4. **A LiveAvatar** — either pick a **public avatar** from the LiveAvatar dashboard, or create a **custom avatar** (needs ≥2 min of consented video footage). For a professional KYC assistant, a clean, neutral custom or public business avatar works well. Note down its **avatar ID** and a chosen **voice ID**.

### Compliance / Legal (do NOT skip — this is real identity data)
5. **Data protection compliance** — India's **DPDP Act 2023** (Digital Personal Data Protection Act) governs handling Aadhaar/PAN data. Key points:
   - **Aadhaar handling is heavily regulated** — masking of the Aadhaar number (showing only last 4 digits) is standard practice; full Aadhaar storage has strict UIDAI rules. Consider whether you legally need full Aadhaar or just verification.
   - Obtain **explicit user consent** before capture (the avatar's "are you ready?" step should be backed by a logged consent record).
   - **Encrypt data at rest and in transit**; define a retention/deletion policy.
   - If this is for regulated financial KYC, you may need to align with **RBI KYC / Video-based Customer Identification Process (V-CIP)** norms, which have specific requirements (live location, random action prompts, RE official involvement). **Confirm your regulatory category before building.**

> ⚠️ I'm not a lawyer — treat the compliance section as a checklist of things to verify with a compliance/legal advisor, not legal advice. The technical build is the easy part; getting Aadhaar/PAN handling legally right matters more.

---

## 6. The KYC State Machine

The heart of the system. Every avatar utterance and UI change is a function of the current state. Keep the **server** as source of truth; the client reflects it.

```
[ENTRY] ──user enters name──> [GREETING]
   │
   ▼
[GREETING]  avatar: "Hello {name}, welcome. I'll help you verify your identity."
   │        avatar: "Are you ready to begin?"  → wait for user Yes
   ▼
[CONSENT]   log consent + timestamp
   │
   ▼  avatar moves to PIP (picture-in-picture)
[REQUEST_PAN]  avatar: "Please hold your PAN card inside the box."
   │           show rectangle overlay on user webcam
   │
   ├── capture frame → analyze (OpenAI) ──┐
   │                                       │
   │   ┌───────────────────────────────────┘
   │   ▼
   │  readable & valid? ──NO──> avatar: "I couldn't read it clearly.
   │   │                          Please hold it flat inside the box."
   │   │                          (loop back, retry ≤ N times)
   │   YES
   ▼
[CONFIRM_PAN]  show extracted fields beside camera
   │           avatar: "I read: PAN ABCDE1234F, Name .... Is this correct?"
   │           user: Yes / No
   │             No → retry capture
   ▼
[REQUEST_AADHAAR]  (same capture → analyze → confirm loop)
   ▼
[CONFIRM_AADHAAR]
   ▼
[REQUEST_<OTHER_DOCS...>]   (repeat for each required document)
   ▼
[FINAL_REVIEW]  show all captured docs + fields together
   │            avatar: "Please confirm all details are correct."
   ▼
[COMPLETE]   avatar: "Thank you {name}, your KYC verification is complete."
   │          persist final record, mark status VERIFIED
   ▼
[END]  close LiveAvatar session (free credits), stop camera
```

**Retry / failure handling:** cap retries per document (e.g. 3). After N failures, transition to a `[MANUAL_REVIEW]` or `[FAILED]` state where the avatar politely explains and the session is flagged for human review — never leave the user stuck in a loop.

---

## 7. Component Deep-Dives

### 7.1 Camera + Rectangle Overlay (Frontend)

- Use `navigator.mediaDevices.getUserMedia({ video: true })` to get the webcam stream into a `<video>` element.
- Overlay a **`<canvas>` or absolutely-positioned `<div>`** on top of the video to draw the guide rectangle. This is the "hold your document here" box.
- **Frame capture:** draw the current `<video>` frame to an offscreen `<canvas>`, then `canvas.toDataURL('image/jpeg', 0.9)` → base64 → send to backend for analysis.
- **Cropping:** crop to just the rectangle region before sending, so OpenAI only sees the document area (better accuracy, lower token cost).
- Capture strategy options:
  - **On-demand:** capture one frame when the user says/clicks "captured" — simplest.
  - **Auto-detect:** periodically capture frames (e.g. every 1–2s) and let the analysis decide when a good one is present — smoother UX, more API calls/cost.
  - **Recommended:** start with on-demand + a "Capture" button the avatar tells them to use; upgrade to auto-detect later.

### 7.2 HeyGen LiveAvatar Integration

**Backend token proxy (FastAPI)** — never expose your HeyGen key to the browser:

```python
# routers/avatar.py
@router.post("/api/kyc/avatar-token")
async def get_avatar_token():
    async with httpx.AsyncClient() as client:
        r = await client.post(
            "https://api.liveavatar.com/v1/sessions/token",
            headers={"X-API-KEY": settings.LIVEAVATAR_API_KEY},
        )
    data = r.json()["data"]
    return {"session_token": data["session_token"]}
```

**Frontend (LITE mode):**
1. Fetch `session_token` from your backend.
2. Initialize the SDK with the token, start the session, attach the returned media stream to a `<video>` element (this is the avatar's face).
3. At each state-machine step, issue a **speak command** with the exact scripted text for that step.
4. Move the avatar `<video>` into a small **PIP** container (CSS: fixed/absolute, corner, rounded, ~200–280px wide) after the greeting.
5. On `[END]`, close the session to stop consuming credits.

> The SDK is event-driven. Listen for "avatar started/stopped talking" events to sequence UI (e.g. don't show the "Capture" button until the avatar finished the instruction). Reference: `github.com/heygen-com/liveavatar-web-sdk` has runnable Next.js demo apps — clone `apps/demo` as your starting point.

### 7.3 Document Analysis Service (Backend + OpenAI)

This service does **two jobs** in one or two GPT-4o Vision calls:

**Job A — Quality/readability gate.** Send the cropped frame with a prompt like:
> "You are a document quality checker. Is this image a clear, fully-visible, readable {PAN card / Aadhaar card}? Respond ONLY as JSON: `{ readable: boolean, reason: string, issues: [\"blurry\"|\"glare\"|\"partial\"|\"too_far\"|\"wrong_document\"] }`"

If `readable=false`, the state machine maps `reason`/`issues` → a specific avatar re-prompt ("Move it closer", "Reduce glare", "Show the full card").

**Job B — Field extraction.** Once readable, extract structured fields:
> "Extract these fields from the {document}. Respond ONLY as JSON: `{ documentType, name, number, dob, ... }`. Do not guess; use null for unreadable fields."

**Implementation notes:**
- Use GPT-4o's **structured JSON output** (`response_format={"type": "json_object"}`) so parsing is robust; validate the result into a **Pydantic model** so malformed responses are caught.
- **Combine A and B** into one call to save latency/cost: ask for readability AND fields in one JSON response. Recommended.
- Do this **server-side** (FastAPI calls OpenAI via the `openai` Python SDK) so your OpenAI key stays secret and every analysis is auditable.
- **Validate extracted numbers** with format rules: PAN = `^[A-Z]{5}[0-9]{4}[A-Z]$` (regex), Aadhaar = 12 digits + **Verhoeff checksum**. Catches OCR errors before showing the user.
- **Mask Aadhaar** in storage/display (show `XXXX XXXX 1234`).

### 7.4 Session & Audit (Backend)

Every KYC session in MongoDB should record: session id, user name, consent timestamp, each document's capture attempts, analysis results, extracted (masked) fields, user confirmations, final status, and timestamps. This audit trail is essential for a compliance flow.

---

## 8. Data Flow: One Document Capture (Sequence)

```
User          Frontend            FastAPI           OpenAI        HeyGen
 │   ready      │                   │                 │             │
 │─────────────>│  speak(instruct)  │                 │             │
 │              │──────────────────────────────────────────────────>│
 │              │  show rectangle   │                 │   avatar speaks
 │  positions   │                   │                 │             │
 │  document    │                   │                 │             │
 │  clicks      │                   │                 │             │
 │  Capture     │  crop+encode      │                 │             │
 │─────────────>│  POST /analyze    │                 │             │
 │              │──────────────────>│  vision call    │             │
 │              │                   │────────────────>│             │
 │              │                   │<────────────────│             │
 │              │                   │ readable? fields?             │
 │              │<──────────────────│                 │             │
 │         readable=false           │                 │             │
 │              │  speak(reposition)│                 │             │
 │              │──────────────────────────────────────────────────>│
 │              │  (loop)           │                 │             │
 │         readable=true            │                 │             │
 │              │  show fields      │                 │             │
 │              │  speak(confirm?)  │                 │             │
 │              │──────────────────────────────────────────────────>│
 │  Yes         │  persist          │                 │             │
 │─────────────>│──────────────────>│ save to MongoDB │             │
```

---

## 9. Security & Privacy Requirements

1. **HTTPS everywhere** — mandatory for camera; also protects document images in transit.
2. **Keys server-side only** — HeyGen and OpenAI keys never reach the browser. Frontend only ever gets short-lived session tokens.
3. **Ephemeral images** — do not persist raw document images longer than needed. Buffer in Redis with short TTL, or process-and-discard. Store only extracted (masked) fields unless legally required to retain images (and if so, encrypt them).
4. **Aadhaar masking** — never store/display full Aadhaar unless UIDAI-authorized; mask to last 4 digits.
5. **Consent logging** — the "are you ready?" step must produce an auditable consent record with timestamp.
6. **Rate limiting** (Redis) — cap analysis calls per session to control OpenAI cost and abuse.
7. **Liveness consideration** — a static photo of a document held to a webcam can be spoofed. For high-assurance KYC, add liveness checks (random action prompts, face-match to photo ID). Decide your assurance level upfront.

---

## 10. Recommended Build Phases

**Phase 1 — Camera + capture skeleton.** Next.js page: name entry → webcam feed → rectangle overlay → capture button → send frame to backend → echo it back in the preview panel. No avatar, no AI yet. Proves the camera/crop/preview loop.

**Phase 2 — OpenAI document reading.** FastAPI `/analyze` endpoint calling GPT-4o Vision, returning a Pydantic-validated `{readable, issues, fields}` object. Wire it to Phase 1's capture. Add PAN/Aadhaar format + checksum validation.

**Phase 3 — Avatar integration.** Backend token proxy + LiveAvatar SDK in LITE mode. Get the avatar rendering and speaking scripted lines. Implement PIP.

**Phase 4 — State machine.** Tie it all together: greeting → consent → per-document capture/analyze/confirm loops → final review → completion. Server-side state + audit.

**Phase 5 — Hardening.** Retry caps, failure/manual-review path, rate limiting, encryption, masking, consent logging, error UX, session cleanup (close avatar session to save credits).

**Phase 6 (optional) — Advanced.** Auto-capture (no button), liveness/anti-spoofing, face-match, multi-language avatar (LiveAvatar supports many languages — useful for Hindi/regional users).

---

## 11. Cost Considerations

- **HeyGen LiveAvatar:** ~$0.25/min (Full) or ~$0.10/min (Lite). At ~3 min/session in Lite mode ≈ **$0.30/session** just for avatar streaming. Multiply by expected volume.
- **OpenAI GPT-4o Vision:** priced per image + tokens. A few images per session at cropped resolution is cheap (fractions of a cent to a few cents per session), but auto-capture (many frames) multiplies this — another reason to start on-demand.
- **Watermark removal** requires a paid LiveAvatar plan.

---

## 12. Key Risks & Mitigations

| Risk | Mitigation |
|------|-----------|
| Avatar improvises / says wrong thing | Use **LITE mode** with fully scripted text — avatar never generates its own words |
| Camera blocked (no HTTPS) | Enforce HTTPS; graceful error if permission denied |
| OCR misreads ID number | Regex + checksum validation; always show fields for **user confirmation** before accepting |
| Aadhaar/PAN data mishandling | DPDP/UIDAI compliance, masking, encryption, consent logging — verify with legal |
| Spoofing (photo of a document) | Add liveness/action prompts if high-assurance is required |
| Runaway avatar/OpenAI cost | Close sessions on completion; rate-limit; on-demand capture; cropped frames |
| User stuck in retry loop | Cap retries → manual-review fallback state |

---

## 12b. FastAPI Starter Project Layout

A suggested structure you can hand to Claude Code as the scaffolding target:

```
snapkyc-backend/
├── app/
│   ├── main.py                 # FastAPI app, CORS, router registration
│   ├── config.py               # Settings (Pydantic BaseSettings): keys, URLs, TTLs
│   │
│   ├── routers/
│   │   ├── avatar.py           # POST /api/kyc/avatar-token  (HeyGen token proxy)
│   │   ├── analysis.py         # POST /api/kyc/analyze       (frame → OpenAI → fields)
│   │   └── session.py          # POST /api/kyc/session, PATCH /confirm, POST /complete
│   │
│   ├── services/
│   │   ├── heygen_service.py   # httpx call to mint LiveAvatar session token
│   │   ├── openai_service.py   # GPT-4o Vision call: readability + field extraction
│   │   ├── validation.py       # PAN regex, Aadhaar Verhoeff checksum, masking
│   │   └── state_machine.py    # KYC state transitions (server = source of truth)
│   │
│   ├── models/
│   │   ├── analysis.py         # Pydantic: AnalysisResult{readable, issues, fields}
│   │   ├── session.py          # Pydantic: KycSession, DocumentCapture, AuditEntry
│   │   └── enums.py            # KycState, DocumentType, IssueType
│   │
│   ├── db/
│   │   ├── mongo.py            # motor client + collections
│   │   └── redis.py            # redis-py async client (session state, rate limit, buffers)
│   │
│   └── core/
│       ├── security.py         # rate limiting, key handling
│       └── logging.py          # audit logging
│
├── requirements.txt            # fastapi, uvicorn, openai, pydantic, motor,
│                               # redis, httpx, pillow, python-dotenv
├── .env.example                # LIVEAVATAR_API_KEY, OPENAI_API_KEY, MONGO_URI, REDIS_URL
└── Dockerfile
```

**Core Pydantic contract** (the piece that makes the whole flow robust):

```python
# models/analysis.py
from enum import Enum
from pydantic import BaseModel

class IssueType(str, Enum):
    blurry = "blurry"; glare = "glare"; partial = "partial"
    too_far = "too_far"; wrong_document = "wrong_document"

class ExtractedFields(BaseModel):
    document_type: str | None = None
    name: str | None = None
    number: str | None = None       # masked before persistence
    dob: str | None = None

class AnalysisResult(BaseModel):
    readable: bool
    issues: list[IssueType] = []
    reason: str | None = None
    fields: ExtractedFields | None = None
```

The `/analyze` endpoint calls OpenAI, parses the JSON response into `AnalysisResult`, runs `validation.py`, and returns it. The frontend state machine maps `readable=False` + `issues` → the correct scripted avatar re-prompt.

---

## 13. Open Questions to Resolve Before Coding

1. ~~Regulatory category~~ ✅ **Resolved: lighter identity verification** (not RBI V-CIP). Liveness/RE-official/random-action requirements are out of scope. Still keep Aadhaar masking + consent logging.
2. **Which documents** are required, and in what order?
3. **Do you need to store document images**, or only extracted verified data? (For a sellable product, "extracted data only, images discarded" is the cleanest default for privacy.)
4. **Multi-tenancy:** since you're selling to multiple clients, plan tenant isolation early — per-client config (which docs, branding, avatar choice) and data separation in MongoDB.
5. **Concurrency:** How many simultaneous users at peak across all clients? (Drives LiveAvatar plan tier — free tier = 1 concurrent, unusable in production.)
6. **Language:** English only, or Hindi/regional avatar too?
7. **Cost pass-through model:** per-verification billing with markup, subscription tiers, or clients bring their own HeyGen/OpenAI keys? (Decide before pricing — every session has real variable cost.)

---

*End of document.*
