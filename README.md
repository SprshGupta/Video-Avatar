# Video Avatar KYC (SnapKYC)

Guided, live-camera identity verification and policy verification calls, presented by a real-time talking video avatar and backed by vision LLMs.

![Python](https://img.shields.io/badge/Python-3.11-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688?logo=fastapi&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-14-000000?logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-7-47A248?logo=mongodb&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)

---

## Table of Contents

1. [Overview](#overview)
2. [Key Features](#key-features)
3. [Tech Stack](#tech-stack)
4. [Architecture](#architecture)
5. [Directory Structure](#directory-structure)
6. [File Reference](#file-reference)
7. [Getting Started](#getting-started)
8. [How to Run](#how-to-run)
9. [Usage / API Reference](#usage--api-reference)
10. [Configuration](#configuration)
11. [Deployment](#deployment)
12. [Troubleshooting / Notes](#troubleshooting--notes)
13. [Credits](#credits)

---

## Overview

SnapKYC is a web portal that replaces a form-based KYC upload with a **guided conversation**. A photorealistic avatar greets the user by name, asks for consent, and then walks them through holding identity documents (PAN, Aadhaar) up to the webcam. Each frame is read by a vision model, which checks readability and authenticity (physical card vs. screen or photocopy) and extracts fields. Formats and checksums are validated, Aadhaar numbers are masked, a live selfie is matched against the ID photo, and the session ends with an encrypted, auditable report.

The same stack also runs a **Pre-Issuance Verification Call (PIVC)**. This is a scripted, compliance-grade confirmation call for an insurance policy. The avatar reads fixed compliance wording, asks identity and product-declaration questions, discusses the selected policy document, grades the customer's answers against that document, and confirms with an OTP.

**Who it is for:** teams that need lightweight, self-serve identity verification or policy-confirmation calls with a human-feeling front end, where **every spoken word must be controlled and auditable**. This is lighter identity verification, not regulated V-CIP.

**Core design decision:** the avatar has no brain of its own. HeyGen LiveAvatar runs in **LITE mode**: no HeyGen LLM and no HeyGen microphone. It only lip-syncs PCM audio that this app produces. A server-side state machine decides what happens next, and the LLM only supplies wording.

---

## Key Features

- **Avatar-guided flow** with HeyGen LiveAvatar (LITE mode, WebRTC). A random avatar is picked per session from a 1-male and 2-female pool, with a gender-matched voice. There is also an **audio-only mode** that skips the avatar.
- **Real-time voice pipeline** built on Pipecat and Azure Voice Live (speech-to-text, LLM and text-to-speech over one WebSocket). It supports barge-in, verbatim playback of scripted lines, and Hindi/English (`hi-IN`, `en-IN`).
- **Document vision** (`POST /api/kyc/analyze`). A single vision call returns readability, issues (blurry, glare, partial, too far, wrong document), authenticity, extracted fields and a bounding box for the number.
- **Validation and masking.** PAN is checked by regex, Aadhaar by the Verhoeff checksum, and the Aadhaar number is masked to `XXXX XXXX 1234` before it leaves the server.
- **Face match** between the live selfie and the ID portrait (`POST /api/kyc/face-match`).
- **Client-side face monitoring** with MediaPipe FaceLandmarker. It logs sustained head movement and detects more than one face in frame.
- **Server-side KYC state machine.** States run from `ENTRY` through `GREETING`, `CONSENT`, `REQUEST_PAN`/`CONFIRM_PAN`, `REQUEST_AADHAAR`/`CONFIRM_AADHAAR` and `FINAL_REVIEW` to `COMPLETE`. A session can also end in `MANUAL_REVIEW` or `FAILED`. Retries are capped, and every transition writes an audit entry.
- **Policy Q&A grounded in the selected PDF.** A brief (`{summary, facts, questions[]}`) is generated once per document and cached. Questions are asked verbatim, and answers are graded against the document's facts.
- **PIVC script held as data** (`app/prompts/pivc_script.py`). Compliance wording is rendered verbatim, and a demo OTP step closes the call.
- **Admin console.** Admins onboard customers, upload policy documents, edit PIVC declarations, manage guardrails for the policy discussion, and review every session's report (transcript, graded answers, images, recording).
- **Encrypted report storage.** Images and session recordings are encrypted with AES-256-GCM and stored on a local or persistent volume.
- **Accounts.** Users sign up and log in with bcrypt password hashing and JWT tokens, and can see their own KYC history.
- **Cost and abuse guards.** `/analyze` is rate-limited per session through Redis, chat history and token output are capped, policy briefs are cached, and avatar sessions have a duration cap.
- **Graceful degradation.** MongoDB and Redis are optional for a demo, and the backend falls back to in-memory storage when they are absent.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 14 (App Router, `output: "standalone"`), React 18, TypeScript 5 |
| Avatar | `@heygen/liveavatar-web-sdk` (LITE mode, `repeatAudio()` lip-sync) |
| In-browser vision | `@mediapipe/tasks-vision` (FaceLandmarker), Canvas, `getUserMedia` |
| In-browser speech | Web Speech API (`SpeechRecognition`), Web Audio (audio-only playback) |
| Backend API | FastAPI 0.115, Uvicorn, Pydantic 2, pydantic-settings |
| Voice pipeline | Pipecat 0.0.105 and Azure Voice Live (`azure-ai-voicelive`); realtime model default `gpt-4.1` |
| Vision / chat LLM | Azure OpenAI (primary) or OpenAI (fallback) through the `openai` SDK; defaults `gpt-4o` (vision) and `gpt-4o-mini` (chat) |
| Data | MongoDB (`motor`, async), Redis (`redis` async) |
| Security | PyJWT, bcrypt, `cryptography` (AES-256-GCM) |
| Documents | `pypdf` (policy text extraction), with vision OCR as a fallback |
| Logging | loguru (console and rotating `debug.log`) |
| Packaging / CI / CD | Docker (`python:3.11-slim`, `node:20-alpine`), Docker Compose (local data stores), Jenkins, AWS ECR, Kubernetes (EKS with an ALB ingress) |

---

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser (Next.js)"]
        CAM["Webcam + guide overlay<br/>CameraCapture / VerifyFlow"]
        MP["MediaPipe face monitor"]
        AV["HeyGen LiveAvatar &lt;video&gt;<br/>(LITE, repeatAudio)"]
        VL["voiceLive.ts<br/>WS client"]
    end

    subgraph Backend["FastAPI backend"]
        API["REST routers<br/>analysis / session / report / admin / auth / pivc"]
        TOK["/api/kyc/avatar-token<br/>token proxy"]
        WS["/api/kyc/voice-live<br/>WebSocket"]
        PIPE["Pipecat pipeline<br/>SnapKYCTransport ⇄ AzureVoiceLiveLLMService"]
        SM["Session state machine<br/>+ audit trail"]
        ENC["Report store<br/>AES-256-GCM"]
    end

    OAI["Azure OpenAI / OpenAI<br/>vision + chat"]
    AVL["Azure Voice Live<br/>STT + LLM + TTS"]
    HG["HeyGen LiveAvatar API"]
    MDB[("MongoDB")]
    RDS[("Redis")]

    CAM -- "cropped JPEG (base64)" --> API
    API -- "vision / chat" --> OAI
    API --> SM --> MDB
    API -- "rate limit, session TTL" --> RDS
    API --> ENC
    AV -- "request token" --> TOK -- "X-API-KEY (server only)" --> HG
    HG -- "WebRTC video" --> AV
    VL <-- "JSON control + PCM 24 kHz" --> WS --> PIPE <--> AVL
    VL -- "PCM utterances" --> AV
    MP -. "movement events" .-> API
```

**How it works:**

1. The browser asks the backend for a short-lived **LiveAvatar session token**. The HeyGen API key never reaches the browser, and the avatar ID and mode are fixed into the token on the server.
2. The browser opens a WebSocket to `/api/kyc/voice-live` and sends a `start` frame (language, avatar gender, avatar name, policy `doc_id`, customer name). The backend builds a Pipecat pipeline around Azure Voice Live with the persona, the PIVC script and any admin guardrails as instructions.
3. Scripted lines are sent as `{"type":"speak"}` and read verbatim. Free Q&A starts with `{"type":"begin_qa"}`. Voice Live streams PCM audio back, and the browser passes each utterance to HeyGen `repeatAudio()` for lip-sync, or plays it directly in audio-only mode.
4. When a document is shown, the browser crops the guide rectangle and posts it to `/api/kyc/analyze`. The backend runs the vision model, validates and masks the number, and returns an `AnalysisResult`. The flow then re-prompts, confirms or moves on.
5. Each step is recorded through the `/api/kyc/session/*` endpoints, which act as the server-side state machine and audit log. Images, the transcript, graded answers and the recording are saved, encrypted, under a transaction ID for the report and the admin console.

---

## Directory Structure

```text
Video-Avatar/
├── README.md                          # This file
├── .gitignore                         # Root ignore rules (secrets, build output, venvs, logs, report_store)
├── .gitattributes                     # Forces PDFs/images/video to binary so CRLF conversion can't corrupt them
├── SnapKYC_Architecture.md            # Original design document: avatar mode choice, state machine, security, phases
├── TECHNICAL_LLM_AND_AVATAR.md        # Deep dive into the LLM and avatar layers (models, token proxy, cost model)
├── SnapKYC_Build_Prompts.md           # Phase-by-phase build prompts used to scaffold the project
├── docker-compose.yml                 # Local MongoDB 7 + Redis 7 for development (data stores only)
├── Jenkinsfile                        # CI/CD: detect changed dir → build/push images to ECR → kubectl apply + rollout
├── deployment.yml                     # K8s: namespace, Redis (+PVC), backend (+report-store PVC), frontend, Services
├── ingress.yml                        # K8s ALB ingress: /api and /docs → backend, / → frontend, HTTPS redirect
│
├── backend/                           # FastAPI service (Python 3.11)
│   ├── Dockerfile                     # python:3.11-slim image, runs uvicorn on :8000
│   ├── .dockerignore                  # Keeps venv/.env/caches out of the image
│   ├── .gitignore                     # Backend-local ignores (venv, .env, debug.log, report_store)
│   ├── .env.example                   # Minimal local-dev env template
│   ├── .env.production.example        # Fully commented production env template (every setting)
│   ├── requirements.txt               # Pinned Python dependencies (FastAPI, openai, motor, redis, pipecat, azure…)
│   ├── README.md                      # Backend notes from the analyze/avatar/session phases (partly outdated, see Notes)
│   ├── README2.md                     # Voice pipeline write-up: Pipecat + Azure Voice Live migration, file walkthrough
│   ├── run.ps1                        # ▶ Windows: start uvicorn from the venv, freeing the port first
│   ├── stop.ps1                       # Windows: kill whatever holds the backend port
│   ├── azure_hi_test.wav              # Small Hindi audio sample used for manual voice testing
│   ├── tools/
│   │   ├── dump_prompts.py            # ▶ Regenerates app/prompts/docs/*.md from the live prompt builders
│   │   └── make_sample_policies.py    # ▶ Regenerates the text-layer sample policy PDFs in app/docs/
│   └── app/
│       ├── main.py                    # ▶ FastAPI entry point: logging, lifespan (Mongo/Redis/admin seed), CORS, routers, /api/health
│       ├── config.py                  # Pydantic Settings: every env var and its default
│       ├── core/
│       │   ├── deps.py                # Auth dependencies (current user, optional user, admin-only)
│       │   └── lang.py                # Language normalisation shared by chat and voice layers
│       ├── db/
│       │   ├── mongo.py               # motor client with graceful in-memory fallback
│       │   └── redis.py               # async Redis client with graceful fallback
│       ├── models/
│       │   ├── analysis.py            # AnalyzeRequest / AnalysisResult / ExtractedFields / IssueType / DocumentType
│       │   ├── session.py             # KycState enum, KycSession, DocumentCapture, Consent, AuditEntry
│       │   ├── customer.py            # Customer directory + PivcProfile (declarations read back on the call)
│       │   ├── guardrail.py           # Admin-authored guardrails for the policy discussion
│       │   ├── report.py              # Report asset metadata
│       │   └── user.py                # User, signup/login requests, auth response
│       ├── routers/
│       │   ├── analysis.py            # /api/kyc/analyze, face-match, policy-questions, policy-grade, customer-lookup, chat
│       │   ├── avatar.py              # /api/kyc/avatar-token: HeyGen LiveAvatar token proxy + avatar pool pick
│       │   ├── voice_live.py          # WS /api/kyc/voice-live: handshake, prompt assembly, PipelineRunner
│       │   ├── session.py             # /api/kyc/session/*: server-side state machine transitions
│       │   ├── report.py              # /api/kyc/report/*: store/fetch/delete encrypted images + recording
│       │   ├── pivc.py                # /api/kyc/pivc/script and /verify-otp for the verification call
│       │   ├── policy_docs.py         # /api/kyc/policy-docs: list, download, inline view, pre-warm the brief
│       │   ├── admin.py               # /api/admin/*: customers, policy docs, PIVC profile, guardrails, reports
│       │   └── auth.py                # /api/auth/*: signup, login, me, my sessions
│       ├── services/
│       │   ├── openai_service.py      # All LLM calls: analyze_document, match_faces, ocr_image, converse, build_policy_brief, grade_policy_answers
│       │   ├── voice_live.py          # Persona + instruction builders for the voice assistant
│       │   ├── sessions.py            # Session store + state-machine transitions + audit writes
│       │   ├── validation.py          # PAN regex, Aadhaar Verhoeff checksum, masking
│       │   ├── reports.py             # Redact (Aadhaar) → encrypt → store report images; retrieve/delete
│       │   ├── crypto.py              # AES-256-GCM helpers keyed by REPORT_MASTER_KEY
│       │   ├── storage.py             # Blob storage backend (local directory; S3 marked TODO)
│       │   ├── customers.py           # Customer directory + uploaded policy-document storage
│       │   ├── sample_docs.py         # Bundled sample policy PDFs and cached briefs
│       │   ├── guardrails.py          # Guardrail store + injection into prompts
│       │   ├── pivc.py                # Builds the render context for the verification call
│       │   ├── ratelimit.py           # Per-session /analyze limiter (Redis, in-memory fallback)
│       │   └── auth.py                # bcrypt hashing, JWT issue/verify, user store, admin seed
│       ├── pipecat/
│       │   ├── azure_voicelive.py     # Pipecat LLMService plugin for Azure Voice Live (vendored)
│       │   ├── azure_voicelive_config.py # Voice Live model, voices, VAD/transcription tuning
│       │   ├── snapkyc_transport.py   # Pipecat transport over the browser WebSocket (JSON control + PCM)
│       │   └── pipeline_factory.py    # Builds the pipeline; speak_verbatim / switch_to_qa helpers
│       ├── prompts/
│       │   ├── pivc_script.py         # Verification-call script held as data (verbatim compliance copy)
│       │   ├── builders.py            # Turns script data into voice-model instructions
│       │   └── docs/                  # GENERATED prompt documentation (01–05 + README), do not hand-edit
│       └── docs/                      # Sample policy PDFs used by the policy-discussion demo
│
└── frontend/                          # Next.js 14 app
    ├── Dockerfile                     # Multi-stage node:20-alpine build → standalone server.js on :3000
    ├── .dockerignore
    ├── .gitignore
    ├── .env.example                   # NEXT_PUBLIC_* flags (API URL, language, local mode, audio-only)
    ├── README.md                      # Frontend notes from the camera/avatar phases, plus local HTTPS tips
    ├── package.json                   # Scripts: dev, dev:https, build, start, lint
    ├── package-lock.json
    ├── next.config.mjs                # reactStrictMode + output: "standalone"
    ├── tsconfig.json
    ├── public/
    │   └── voice-live-worklet.js      # AudioWorklet for mic capture → PCM for the voice WebSocket
    └── app/
        ├── layout.tsx                 # Root layout
        ├── globals.css                # Global styles
        ├── icon.svg                   # Favicon
        ├── page.tsx                   # ▶ Landing page (hero, flow and architecture diagrams)
        ├── verify/page.tsx            # ▶ Verification entry (supports ?resume=<session_id>)
        ├── login/page.tsx             # User login
        ├── signup/page.tsx            # User signup
        ├── account/page.tsx           # User's KYC history; resume unfinished sessions
        ├── report/[transactionId]/page.tsx # Per-session report (fetches encrypted assets as blobs)
        ├── admin/
        │   ├── page.tsx               # ▶ Admin console (reports, customers, guardrails tabs)
        │   ├── login/page.tsx         # Admin login
        │   ├── ReportsPanel.tsx       # Session list + report viewer
        │   ├── GuardrailsPanel.tsx    # Create/edit/toggle guardrails
        │   └── PivcProfilePanel.tsx   # Edit a customer's verification-call declarations
        ├── avatar-test/page.tsx       # Temporary harness: avatar renders/speaks, PIP toggle, no key leak
        ├── components/
        │   ├── verify/VerifyFlow.tsx  # Main client orchestrator: steps, auto-capture, retries, avatar sync
        │   ├── verify/ConversationPane.tsx # Live transcript pane
        │   ├── verify/DocumentPanel.tsx    # Captured document + extracted fields
        │   ├── verify/Report.tsx      # End-of-session summary
        │   ├── verify/useFaceMonitor.ts    # MediaPipe face-movement / multi-face monitor
        │   ├── VoiceAvatar.tsx        # Voice Live + avatar (or audio-only Web Audio playback)
        │   ├── Avatar.tsx             # LiveAvatar wrapper: playAudio (PCM lip-sync) / interrupt / stop / getStream
        │   ├── CameraCapture.tsx      # Webcam + guide rectangle + crop
        │   ├── StartScreen.tsx        # Name entry; start with/without avatar
        │   ├── BrandLogo.tsx          # Logo component
        │   ├── constants.ts           # GUIDE_RECT, JPEG quality, camera constraints
        │   ├── scripts.ts             # Client-side spoken line templates
        │   └── useSpeechRecognition.ts # Web Speech API wrapper with button fallback
        └── lib/
            ├── voiceLive.ts           # WebSocket client for /api/kyc/voice-live
            ├── auth.ts                # Token storage + auth fetch helpers
            ├── admin.ts               # Admin API client
            ├── chat.ts                # /api/kyc/chat client
            ├── pivc.ts                # PIVC script / OTP client
            └── useIsMobile.ts         # Responsive helper hook
```

---

## File Reference

▶ marks entry points you run directly.

| File | Purpose | How / when to run |
|---|---|---|
| ▶ `backend/app/main.py` | FastAPI app (all routers and `/api/health`) | `cd backend && uvicorn app.main:app --reload --port 8000` |
| ▶ `backend/run.ps1` | Windows launcher that uses `.venv` Python and frees the port first | `cd backend; .\run.ps1` (`-NoReload`, `-Port 8001`) |
| `backend/stop.ps1` | Windows: stop the backend and free the port | `cd backend; .\stop.ps1` |
| ▶ `backend/tools/dump_prompts.py` | Regenerates `app/prompts/docs/*.md` from the prompt builders | `cd backend && python tools/dump_prompts.py` after any prompt change |
| ▶ `backend/tools/make_sample_policies.py` | Regenerates the sample policy PDFs in `app/docs/` | `cd backend && python tools/make_sample_policies.py` |
| `backend/app/config.py` | All settings and defaults | Edit via `backend/.env`, not in code |
| `backend/app/pipecat/azure_voicelive_config.py` | Voice Live model, voices and VAD | Edit to change voices or tuning |
| `backend/app/prompts/pivc_script.py` | Verification-call wording | Edit for script changes, then run `dump_prompts.py` |
| `backend/Dockerfile` | Backend image | `docker build -t snapkyc-backend ./backend` |
| ▶ `frontend/package.json` | Next.js scripts | `cd frontend && npm run dev` |
| `frontend/app/avatar-test/page.tsx` | Avatar smoke test | Open `http://localhost:3000/avatar-test` |
| `frontend/Dockerfile` | Frontend image (API URL baked in at build time) | `docker build --build-arg NEXT_PUBLIC_API_BASE_URL=... -t snapkyc-frontend ./frontend` |
| ▶ `docker-compose.yml` | Local MongoDB and Redis | `docker compose up -d` from the repo root |
| `Jenkinsfile` | CI/CD pipeline | Run by Jenkins on push |
| `deployment.yml`, `ingress.yml` | Kubernetes manifests | `kubectl apply -f deployment.yml -f ingress.yml` |

---

## Getting Started

### Prerequisites

| Tool | Version | Why |
|---|---|---|
| Python | 3.11 (matches the `backend/Dockerfile` base image) | Backend; Pipecat and the Azure SDKs need a modern 3.x |
| Node.js | 20 (matches the `frontend/Dockerfile` base image) | Frontend |
| Docker + Docker Compose | recent | Optional local MongoDB and Redis, and container builds |
| Azure Voice Live resource | — | Voice pipeline (without it, `/api/health` reports `voice_live: false`) |
| Azure OpenAI deployment **or** OpenAI API key | — | Document vision, face match, chat, policy brief and grading |
| HeyGen LiveAvatar API key | — | Video avatar (not needed in audio-only mode) |
| HTTPS or `localhost` | — | Browsers only allow `getUserMedia` (camera) on secure origins |

### Clone

```bash
git clone <your-fork-url> Video-Avatar
cd Video-Avatar
```

### Backend install

```bash
cd backend
python3.11 -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
cp .env.example .env                 # full list of options: .env.production.example
```

### Frontend install

```bash
cd frontend
npm install
cp .env.example .env.local
```

### Environment variables

Backend (`backend/.env`, read by `app/config.py`):

| Variable | Required | Description |
|---|---|---|
| `ENVIRONMENT` | recommended | `local`/`dev` enables local-only behaviour; defaults to `production` |
| `AZURE_VOICE_LIVE_ENDPOINT` | yes (voice) | Voice Live resource host (no scheme); blank disables the voice pipeline |
| `AZURE_VOICE_LIVE_KEY` | yes (voice) | Voice Live key; also the fallback key for Azure OpenAI |
| `AZURE_VOICE_LIVE_MODEL` | no | Realtime model override (default in `azure_voicelive_config.py`) |
| `AZURE_OPENAI_ENDPOINT` | one of Azure/OpenAI | Azure OpenAI endpoint (primary path for vision and chat) |
| `AZURE_OPENAI_API_KEY` | no | Azure OpenAI key (falls back to the Voice Live key) |
| `AZURE_OPENAI_API_VERSION` | no | API version (default `2024-10-21`) |
| `AZURE_OPENAI_VISION_DEPLOYMENT` | with Azure | Vision deployment name; must be set to enable Azure mode |
| `AZURE_OPENAI_CHAT_DEPLOYMENT` | no | Chat deployment (falls back to the vision deployment) |
| `OPENAI_API_KEY` | one of Azure/OpenAI | api.openai.com fallback key |
| `OPENAI_MODEL` / `OPENAI_CHAT_MODEL` | no | Fallback models (default `gpt-4o` / `gpt-4o-mini`) |
| `LIVEAVATAR_API_KEY` | yes (avatar) | HeyGen LiveAvatar key; stays on the server |
| `LIVEAVATAR_API_URL` | no | API base (default `https://api.liveavatar.com`) |
| `LIVEAVATAR_AVATAR_ID` | no | Single-avatar fallback when the pool is empty |
| `LIVEAVATAR_MODE` | no | `LITE` (default); this app is designed for LITE only |
| `LIVEAVATAR_IS_SANDBOX` | no | `true` = free dev tier (1 concurrent session, 2-minute cap); `false` = paid tier |
| `LIVEAVATAR_MAX_SESSION_DURATION` | no | Seconds per avatar session (default 120) |
| `AVATAR_MALE_ID`, `AVATAR_FEMALE_1_ID`, `AVATAR_FEMALE_2_ID` | no | Avatar pool; gender selects the matching voice |
| `ASSISTANT_LANGUAGE` | no | `hi-IN` (default) or `en-IN`; keep in sync with the frontend |
| `MONGO_URI` / `MONGO_DB_NAME` | no | MongoDB (default `mongodb://localhost:27017` / `snapkyc`) |
| `REDIS_URL` | no | Redis (default `redis://localhost:6379/0`) |
| `CORS_ORIGINS` | yes (prod) | Comma-separated allowed browser origins |
| `AUTH_SECRET` | **yes (prod)** | JWT signing secret; the code default is a demo value |
| `AUTH_TOKEN_TTL_HOURS` | no | Token lifetime (default 720) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | **yes (prod)** | Super-admin seeded on startup; the code defaults are demo values |
| `REPORT_MASTER_KEY` | **yes (prod)** | Key for encrypting report images (32+ random bytes) |
| `REPORT_STORAGE_BACKEND` / `REPORT_STORE_DIR` | no | `local` + directory (`report_store`; `/data/report_store` in k8s) |
| `PIVC_DEMO_OTP` | no | Fixed OTP for the demo verification call; replace with a real OTP service |
| `ANALYZE_RATE_LIMIT`, `SESSION_TTL_SECONDS`, `MAX_DOCUMENT_ATTEMPTS`, `MAX_UPLOAD_MB` | no | Guards and limits (15 / 3600 / 3 / 50) |

Frontend (`frontend/.env.local`). Every `NEXT_PUBLIC_*` value is compiled into the browser bundle, so it is public:

| Variable | Required | Description |
|---|---|---|
| `NEXT_PUBLIC_API_BASE_URL` | no | Backend URL (default `http://localhost:8000`) |
| `NEXT_PUBLIC_ASSISTANT_LANG` | no | `hi` or `en`; must match the backend's `ASSISTANT_LANGUAGE` |
| `NEXT_PUBLIC_LOCAL_MODE` | no | Shortens the greeting for local development (never affects PIVC) |
| `NEXT_PUBLIC_AUDIO_ONLY` | no | Default to audio-only (no HeyGen); the start screen can override it per session |

No model weights need to be downloaded. All models are called as hosted APIs. The MediaPipe FaceLandmarker model and WASM files load in the browser at runtime.

---

## How to Run

### 1. Data stores (optional but recommended)

```bash
# from the repo root
docker compose up -d          # snapkyc-mongo on :27017, snapkyc-redis on :6379
docker compose down           # stop (add -v to wipe the Mongo volume)
```

Without these, the backend runs on in-memory storage. Sessions, history and rate limits are then lost on restart.

### 2. Backend (API on :8000)

```bash
cd backend
source .venv/bin/activate
uvicorn app.main:app --reload --port 8000
```

On Windows, `cd backend; .\run.ps1` does the same, and `.\stop.ps1` stops it. Interactive API docs are at http://localhost:8000/docs, and the health check is at `curl http://localhost:8000/api/health`. Logs go to the console and to `backend/debug.log` (rotated at 50 MB).

### 3. Frontend (UI on :3000)

```bash
cd frontend
npm run dev                 # http://localhost:3000
npm run dev:https           # self-signed HTTPS, for testing the camera from another device on the LAN
```

Main pages:

- `/` is the landing page.
- `/verify` runs a verification.
- `/admin` is the admin console; sign in with `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
- `/avatar-test` is the avatar smoke test.

### 4. Production build without Docker

```bash
cd frontend && npm run build && npm start
cd backend  && uvicorn app.main:app --host 0.0.0.0 --port 8000
```

### 5. Docker images

```bash
docker build -t snapkyc-backend ./backend
docker run --env-file backend/.env -p 8000:8000 snapkyc-backend

docker build --build-arg NEXT_PUBLIC_API_BASE_URL=http://localhost:8000 -t snapkyc-frontend ./frontend
docker run -p 3000:3000 snapkyc-frontend
```

`docker-compose.yml` only starts MongoDB and Redis. It does not build or run the app images.

### 6. Maintenance scripts

```bash
cd backend
python tools/dump_prompts.py          # regenerate app/prompts/docs/ after any prompt change
python tools/make_sample_policies.py  # regenerate sample policy PDFs in app/docs/
```

### Tests and lint

There is no automated test suite in this repository. `cd frontend && npm run lint` runs the Next.js linter.

---

## Usage / API Reference

All routes are served by `backend/app/main.py`. Full schemas are at `/docs` (Swagger).

### Health

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Status, environment, and whether OpenAI, Voice Live, Azure OpenAI, Mongo and Redis are configured or available |

### KYC: analysis and avatar

| Method | Path | Description |
|---|---|---|
| POST | `/api/kyc/analyze` | Frame → vision analysis → validated, masked `AnalysisResult` (rate-limited per `session_id`) |
| POST | `/api/kyc/face-match` | Selfie vs. ID portrait → same-person verdict |
| GET | `/api/kyc/policy-questions` | Curated questions grounded in the selected policy document |
| POST | `/api/kyc/policy-grade` | Grade answers against the document's facts |
| GET | `/api/kyc/customer-lookup` | Public lookup by name (returns first name only) |
| POST | `/api/kyc/chat` | Next spoken line from context and dialogue |
| POST | `/api/kyc/avatar-token` | Mint a LiveAvatar session token; returns `{session_token, session_id, voice}` (`voice` = avatar gender) |
| WS | `/api/kyc/voice-live` | Real-time voice pipeline (see protocol below) |

### KYC: sessions (state machine)

| Method | Path | Description |
|---|---|---|
| POST | `/api/kyc/session` | Create a session `{user_name}` (linked to the user if a token is sent) |
| GET | `/api/kyc/session/{id}` | Full session, including the audit trail |
| PATCH | `/api/kyc/session/{id}/consent` | Log consent and timestamp |
| PATCH | `/api/kyc/session/{id}/capture` | Record a capture attempt; capped retries lead to `MANUAL_REVIEW` |
| PATCH | `/api/kyc/session/{id}/confirm` | Confirm a document and advance |
| POST | `/api/kyc/session/{id}/complete` | Mark `VERIFIED` |
| POST | `/api/kyc/session/{id}/interrupt` | End early and keep the partial transcript |
| PATCH | `/api/kyc/session/{id}/report-data` | Save the transcript and graded answers |

### Reports, policy documents, PIVC

| Method | Path | Description |
|---|---|---|
| POST | `/api/kyc/report/{tx}/asset` | Store an image (Aadhaar redacted, then encrypted) |
| POST | `/api/kyc/report/{tx}/video` | Store the session recording (encrypted) |
| GET | `/api/kyc/report/{tx}` | Report metadata |
| GET | `/api/kyc/report/{tx}/asset/{kind}` | Decrypted asset (owner only) |
| DELETE | `/api/kyc/report/{tx}` | Delete a report |
| GET | `/api/kyc/policy-docs` | List sample policy documents |
| GET | `/api/kyc/policy-docs/{doc_id}/download` | Download a PDF |
| GET | `/api/kyc/policy-docs/{doc_id}/view` | View a PDF inline (for an iframe) |
| GET | `/api/kyc/policy-docs/{doc_id}/warm` | Pre-build the policy brief in the background |
| GET | `/api/kyc/pivc/script` | Rendered verification-call lines plus a readiness verdict |
| POST | `/api/kyc/pivc/verify-otp` | Check the verification-call OTP |

### Auth and admin

| Method | Path | Description |
|---|---|---|
| POST | `/api/auth/signup` | Create an account; returns `{token, user}` |
| POST | `/api/auth/login` | Log in; returns `{token, user}` |
| GET | `/api/auth/me` | Current user |
| GET | `/api/auth/me/sessions` | The current user's KYC sessions |
| GET/POST | `/api/admin/customers` | List or create customers |
| GET/DELETE | `/api/admin/customers/{id}` | Get or delete a customer |
| PATCH | `/api/admin/customers/{id}/pivc` | Set PIVC declarations |
| POST | `/api/admin/customers/{id}/policy-doc` | Upload a policy document |
| GET | `/api/admin/customers/{id}/policy-doc/{doc_id}` | Fetch an uploaded document |
| GET | `/api/admin/reports` | All sessions, newest first |
| GET | `/api/admin/reports/{tx}` | Report metadata |
| GET | `/api/admin/reports/{tx}/asset/{kind}` | Asset (admin scope) |
| GET/POST | `/api/admin/guardrails` | List or create guardrails |
| PATCH/DELETE | `/api/admin/guardrails/{id}` | Update or delete a guardrail |

### Example: analyze a document

```bash
IMG=$(base64 < pan_sample.jpg | tr -d '\n')
curl -X POST http://localhost:8000/api/kyc/analyze \
  -H "Content-Type: application/json" \
  -d "{\"image_base64\":\"$IMG\",\"document_type\":\"pan\"}"
```

`image_base64` accepts raw base64 or a full `data:image/jpeg;base64,…` URL. `document_type` is `pan` or `aadhaar`, and the optional `session_id` turns on rate limiting. Example response:

```json
{
  "readable": true,
  "issues": [],
  "reason": null,
  "fields": { "document_type": "pan", "name": "JOHN DOE", "number": "ABCDE1234F", "dob": "01/01/1990" },
  "authenticity": "...",
  "number_bbox": null
}
```

Validation failures come back as `readable: false` with `reason` set to `invalid_pan_format`, `invalid_aadhaar_checksum` or `analysis_failed`. Aadhaar numbers are always masked.

### Voice WebSocket protocol (`/api/kyc/voice-live`)

| Direction | Message | Meaning |
|---|---|---|
| client → server | `{"type":"start","language","gender","avatar_name","doc_id","customer_name"}` | Must be the first frame |
| client → server | binary | Microphone PCM16, 24 kHz, mono |
| client → server | `{"type":"speak","text":...}` | Speak a scripted line verbatim |
| client → server | `{"type":"begin_qa"}` | Switch to policy Q&A instructions |
| client → server | `{"type":"interrupt"}` / `{"type":"stop"}` | Barge-in / end the session |
| server → client | `{"type":"audio","audio":<b64>}` | TTS PCM chunk |
| server → client | `{"type":"user_transcript"}` / `{"type":"avatar_transcript"}` | Transcripts |
| server → client | `{"type":"audio_done"}` / `{"type":"interrupted"}` | Utterance finished / cut off |
| server → client | `{"type":"error","message":...}` | For example, when Voice Live is not configured |

The full reference is in `backend/app/pipecat/snapkyc_transport.py` and `backend/README2.md`.

---

## Configuration

| Where | What |
|---|---|
| `backend/.env` → `app/config.py` | Credentials, data stores, limits, avatar pool, language, auth and encryption keys |
| `backend/.env.production.example` | Fully commented template covering every backend setting |
| `backend/app/pipecat/azure_voicelive_config.py` | Voice Live default model (`gpt-4.1`), Azure voices per avatar gender, VAD, echo/noise suppression, `hi-IN,en-IN` transcription |
| `backend/app/prompts/pivc_script.py`, `builders.py` | Verification-call wording and instruction assembly (compliance copy, read verbatim) |
| `backend/app/services/openai_service.py` | LLM prompts, temperatures and `max_tokens` caps |
| Admin console, Guardrails tab | Runtime guardrails injected into the policy-discussion prompt |
| `frontend/.env.local` | `NEXT_PUBLIC_*` flags (see above) |
| `frontend/app/components/constants.ts` | Guide rectangle (`GUIDE_RECT`), capture JPEG quality, camera constraints |
| `frontend/next.config.mjs` | `output: "standalone"` (required by the frontend Dockerfile) |

---

## Deployment

The pipeline is **Jenkins → AWS ECR → Kubernetes (EKS, AWS Load Balancer Controller)**.

- **`Jenkinsfile`** diffs `HEAD~1..HEAD` and decides whether `backend/`, `frontend/` or the root config changed. It then builds `linux/amd64` images, pushes them to ECR and runs `kubectl apply -f deployment.yml` and `kubectl apply -f ingress.yml`. Finally it runs `kubectl rollout restart` on `snapkyc-backend` and/or `snapkyc-frontend` in namespace `snapkyc`. The frontend build passes `NEXT_PUBLIC_API_BASE_URL` as a build argument.
- **`deployment.yml`** defines:
  - the `snapkyc` namespace
  - Redis 7 with AOF persistence on a 2 Gi PVC
  - the backend: 1 replica, `envFrom` secret `snapkyc-secrets`, a 5 Gi `report-store` PVC at `/data/report_store`, and `/api/health` probes
  - the frontend: 1 replica, with `/` probes
  - ClusterIP Services for each

  MongoDB is external or managed and is **not** deployed here.
- **`ingress.yml`** sets up an internet-facing ALB with an ACM certificate and an HTTP→HTTPS redirect. `/api` and `/docs` route to the backend, and `/` routes to the frontend.

Create the backend secret before the first deploy. `secrets.yaml` is git-ignored on purpose.

```bash
kubectl create namespace snapkyc
kubectl -n snapkyc create secret generic snapkyc-secrets --from-env-file=backend/.env
kubectl apply -f deployment.yml
kubectl apply -f ingress.yml
```

Before deploying to your own account, replace the ECR registry, image names, ACM certificate ARN and ingress host in `Jenkinsfile`, `deployment.yml` and `ingress.yml`.

---

## Troubleshooting / Notes

- **The camera doesn't start.** `getUserMedia` only works on HTTPS or `localhost`. Use `npm run dev:https` when testing from another device.
- **"Voice Live is not configured".** `AZURE_VOICE_LIVE_ENDPOINT` and/or `AZURE_VOICE_LIVE_KEY` are unset. `GET /api/health` → `voice_live` shows the state.
- **Vision calls fail with 404.** In Azure mode, the `model` argument is the **deployment name**. Azure mode only turns on when the endpoint, key and `AZURE_OPENAI_VISION_DEPLOYMENT` are all set.
- **502 from `/api/kyc/avatar-token` in the cluster.** HeyGen's Cloudflare front blocks bot-like User-Agents from datacenter IPs. The token request already sends browser-like headers (`routers/avatar.py`); if it still fails, check the API key and plan.
- **The sandbox avatar cuts off after 2 minutes.** `LIVEAVATAR_IS_SANDBOX=true` is the free tier (1 concurrent session, 2-minute cap).
- **Windows: the backend "won't start or stop".** Bare `uvicorn` can pick up the system Python, which lacks pipecat and loguru, and still hold the port. Use `run.ps1` / `stop.ps1`.
- **The backend loses data on restart.** MongoDB or Redis is unreachable and the app fell back to in-memory storage. Check `/api/health`.
- **Demo defaults must be overridden.** `AUTH_SECRET`, `ADMIN_EMAIL`/`ADMIN_PASSWORD`, `REPORT_MASTER_KEY` and `PIVC_DEMO_OTP` have insecure demo defaults in `config.py`. Set real values in production.
- **Report storage is local only.** `REPORT_STORAGE_BACKEND=s3` is marked TODO in the code.
- **Some docs are out of date.** `backend/README.md` and `TECHNICAL_LLM_AND_AVATAR.md` describe an earlier voice path: OpenAI `gpt-4o-mini-tts` through `POST /api/kyc/tts`. That route no longer exists. Speech now comes from Azure Voice Live through `/api/kyc/voice-live`. Also, `config.py` notes that LiveAvatar caps session duration at 120 s.
- **Compliance.** This handles identity data (PAN/Aadhaar). Masking, consent logging and encryption are implemented, but data-protection obligations (for example, India's DPDP Act and UIDAI rules) should be reviewed with legal or compliance before production use.
- **Debug logging.** Loguru writes DEBUG logs to `backend/debug.log`, which is git-ignored. Logs may contain transcripts, so treat them as sensitive.

---

## Credits

- [Pipecat](https://github.com/pipecat-ai/pipecat): real-time voice pipeline framework
- [HeyGen LiveAvatar Web SDK](https://github.com/heygen-com/liveavatar-web-sdk): streaming avatar
- [Azure AI Voice Live](https://learn.microsoft.com/azure/ai-services/speech-service/voice-live) and Azure OpenAI / OpenAI: speech and LLM services
- [MediaPipe Tasks Vision](https://developers.google.com/mediapipe): in-browser face landmarks
- `backend/app/pipecat/azure_voicelive.py` is a vendored Azure Voice Live plugin for Pipecat, reused from an earlier internal voice-agent project

No LICENSE file is present in this repository.
