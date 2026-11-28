# SnapKYC — Claude Code Build Prompts

**Companion to:** SnapKYC Architecture Document (v2.1)
**Stack:** Next.js frontend + FastAPI/Python backend + MongoDB + Redis
**External APIs:** HeyGen LiveAvatar (LITE mode) + OpenAI GPT-4o Vision

---

## How to use this document

Feed these prompts to Claude Code **one phase at a time, in order**. Do not paste them all at once — each phase builds on a working previous phase, and reviewing/testing between phases is what keeps the build clean.

Before Phase 1, do this **setup prompt** once so Claude Code has the shared context:

> **Setup / context prompt:**
> "I'm building SnapKYC, a guided identity-verification web app. A HeyGen avatar (LITE mode — I drive its speech with scripted text) guides a user through showing ID documents (PAN, Aadhaar) to their webcam. Captured frames go to OpenAI GPT-4o Vision to check readability and extract fields, which are shown for user confirmation. Stack: Next.js frontend, FastAPI/Python backend, MongoDB (motor), Redis (redis-py), httpx, Pydantic, Pillow, official openai SDK. Scope is *lighter* identity verification — no liveness/V-CIP — but I still mask Aadhaar and log consent. Keep all API keys server-side; the browser only ever gets short-lived tokens. I'll build in phases; only implement what each phase prompt asks for, and stop for my review before moving on."

Keep the architecture document open alongside — refer Claude Code to specific sections when useful (e.g. the state machine in §6, the Pydantic contract in §12b).

---

## Phase 1 — Camera + Capture Skeleton (Frontend only)

**Goal:** prove the webcam → rectangle overlay → capture → preview loop with no AI and no avatar.

> **Prompt:**
> "Create a Next.js page for SnapKYC that does the following, and nothing more:
> 1. A start screen with a single text input for the user's name and a 'Start' button (disabled until a name is entered).
> 2. On start, request webcam access with `navigator.mediaDevices.getUserMedia({ video: true })` and show the live feed in a `<video>` element. Handle permission-denied gracefully with a clear message. Remind me in a comment that this only works over HTTPS or localhost.
> 3. Overlay a centered guide rectangle on top of the video (absolutely-positioned div or canvas) — this is where the user will hold their document. Make its size/position easy to adjust via constants.
> 4. A 'Capture' button that grabs the current video frame to an offscreen canvas, **crops to just the rectangle region**, and produces a JPEG data URL.
> 5. A preview panel beside the video that displays the captured cropped image.
> Use React state only — no backend calls yet, no localStorage. Keep components clean and typed. Add a short README note on how to run it over HTTPS locally."

**Review checklist before Phase 2:** camera shows, rectangle is visible and adjustable, capture produces a correctly-cropped image in the preview.

---

## Phase 2 — OpenAI Document Reading (FastAPI backend)

**Goal:** a backend endpoint that takes a captured frame and returns readability + extracted fields as validated JSON.

> **Prompt:**
> "Scaffold a FastAPI backend for SnapKYC using this structure (create the folders/files, stub what isn't needed yet):
> ```
> snapkyc-backend/
> ├── app/
> │   ├── main.py            # FastAPI app + CORS for the Next.js origin
> │   ├── config.py          # Pydantic BaseSettings: OPENAI_API_KEY, LIVEAVATAR_API_KEY, MONGO_URI, REDIS_URL
> │   ├── routers/analysis.py
> │   ├── services/openai_service.py
> │   ├── services/validation.py
> │   └── models/analysis.py
> ├── requirements.txt
> └── .env.example
> ```
> Implement:
> 1. `models/analysis.py` — Pydantic models: `IssueType` enum (blurry, glare, partial, too_far, wrong_document), `ExtractedFields` (document_type, name, number, dob — all optional), and `AnalysisResult` (readable: bool, issues: list[IssueType], reason: str|None, fields: ExtractedFields|None).
> 2. `services/openai_service.py` — a function that takes a base64 image + a document type ('pan' | 'aadhaar') and calls **GPT-4o Vision** in **one combined call** asking it to (a) judge readability and list issues, and (b) extract fields — returning JSON only (use `response_format={'type':'json_object'}`). Parse the response into `AnalysisResult`; on parse failure, return `readable=False` with reason 'analysis_failed'.
> 3. `services/validation.py` — validate a PAN against regex `^[A-Z]{5}[0-9]{4}[A-Z]$`, validate an Aadhaar as 12 digits with the **Verhoeff checksum**, and a `mask_aadhaar` helper that returns `XXXX XXXX 1234`. If validation fails, flag it in the result.
> 4. `routers/analysis.py` — `POST /api/kyc/analyze` accepting `{ image_base64, document_type }`, running the OpenAI call + validation, masking the number before returning, and returning the `AnalysisResult`.
> Use the async `openai` client and `httpx` where needed. Read secrets from `.env`. Don't build MongoDB/Redis/avatar yet — stub or omit. Give me curl commands to test `/api/kyc/analyze`."

**Then connect it:** 
> "In the Next.js app, on 'Capture', POST the cropped image and a hardcoded `document_type: 'pan'` to `/api/kyc/analyze`, and display the returned `readable`, `issues`, and extracted `fields` beside the preview."

**Review checklist:** real card → readable=true + correct fields; blurry/partial card → readable=false with sensible issues; invalid PAN format is flagged; Aadhaar returns masked.

---

## Phase 3 — HeyGen Avatar Integration (LITE mode)

**Goal:** avatar renders, speaks scripted lines, and sits in a PIP corner.

> **Prompt:**
> "Add HeyGen LiveAvatar (LITE mode) to SnapKYC.
> **Backend:** add `routers/avatar.py` with `POST /api/kyc/avatar-token` that calls `POST https://api.liveavatar.com/v1/sessions/token` with header `X-API-KEY: <LIVEAVATAR_API_KEY>` (from settings) using `httpx`, and returns `{ session_token }`. The key must never reach the browser.
> **Frontend:** install `@heygen/liveavatar-web-sdk`. Create an `Avatar` component that:
> 1. Fetches a session token from `/api/kyc/avatar-token`.
> 2. Initializes the SDK in LITE mode, starts the session, and attaches the returned media stream to a `<video>` element (the avatar's face).
> 3. Exposes a `speak(text)` method that sends scripted text for the avatar to say (LITE mode — do NOT use any built-in LLM; I supply every line).
> 4. Listens for avatar 'started talking' / 'stopped talking' events and exposes an `isSpeaking` state.
> 5. Can move between a large centered view and a small **PIP** view (fixed bottom-right corner, ~240px wide, rounded) via a prop.
> 6. Closes the session on unmount to stop consuming credits.
> Reference the official demo at github.com/heygen-com/liveavatar-web-sdk (apps/demo) for correct SDK usage. Add a temporary test button that makes the avatar say a sample line. Read the avatar_id and voice_id from config so I can swap them."

**Review checklist:** avatar appears and speaks the test line; PIP toggle works; no HeyGen key in any network call visible to the browser; session closes on leaving the page.

---

## Phase 4 — State Machine (tie it all together)

**Goal:** the full guided flow end-to-end.

> **Prompt:**
> "Implement the SnapKYC guided flow as a state machine. The **backend is the source of truth** for session state and audit; the frontend reflects it.
> **Backend:** add `models/session.py` (Pydantic: `KycSession`, `DocumentCapture`, `AuditEntry`; a `KycState` enum: ENTRY, GREETING, CONSENT, REQUEST_PAN, CONFIRM_PAN, REQUEST_AADHAAR, CONFIRM_AADHAAR, FINAL_REVIEW, COMPLETE, MANUAL_REVIEW, FAILED), `db/mongo.py` (motor client + a `sessions` collection), and `routers/session.py` with:
> - `POST /api/kyc/session` → create a session with the user's name, return session_id, initial state.
> - `PATCH /api/kyc/session/{id}/consent` → record consent + timestamp.
> - `PATCH /api/kyc/session/{id}/capture` → attach an analysis result for a document, increment attempt count, advance or stay per readability.
> - `PATCH /api/kyc/session/{id}/confirm` → user confirms extracted fields; advance to next document or final review.
> - `POST /api/kyc/session/{id}/complete` → mark VERIFIED, persist final record.
> Every transition writes an `AuditEntry`. Cap document retries at 3 → transition to MANUAL_REVIEW.
> **Frontend:** drive the UI from session state. For each state, define the exact scripted line the avatar speaks (greeting uses the user's name; re-prompts are chosen based on the `issues` returned — e.g. glare → 'reduce glare and hold it flat', too_far → 'move it closer'). Flow: greeting → 'are you ready?' (wait for Yes) → move avatar to PIP → REQUEST_PAN (show rectangle, capture, analyze, loop on failure) → CONFIRM_PAN (show fields, avatar asks to confirm) → same for Aadhaar → FINAL_REVIEW (show all) → COMPLETE (avatar thanks user by name) → close avatar session + stop camera.
> Keep all avatar lines in a single editable `scripts.ts` map keyed by state so I can reword them without touching logic."

**Review checklist:** walk the full flow with real docs; failure re-prompts match the actual issue; retry cap routes to manual review; audit entries are written; completion persists a record and closes the session.

---

## Phase 5 — Hardening

**Goal:** production-readiness for a sellable product.

> **Prompt:**
> "Harden SnapKYC for production:
> 1. **Redis** (`db/redis.py`, redis-py async): store live session state with a TTL; buffer captured images in Redis with a **short TTL** and delete them once analysis + confirmation complete (don't persist raw images to MongoDB by default).
> 2. **Rate limiting:** cap `/api/kyc/analyze` calls per session (e.g. 15) to control OpenAI cost and abuse; return a clear error when exceeded.
> 3. **Consent logging:** ensure the consent step writes an auditable record (session_id, timestamp, user name, consent=true).
> 4. **Aadhaar masking everywhere:** confirm no full Aadhaar is ever stored or returned; only masked.
> 5. **Error UX:** handle avatar session failure, camera loss mid-flow, OpenAI timeouts, and network errors with user-friendly states and a retry path.
> 6. **Session cleanup:** guarantee the LiveAvatar session closes on completion, failure, timeout, and page-close (beforeunload) so credits aren't wasted.
> 7. **Config for cost control:** on-demand capture only (no auto-capture); cropped frames only.
> Add basic structured logging for the audit trail. Do not add new features — only hardening."

**Review checklist:** images expire from Redis and never hit MongoDB; rate limit triggers correctly; abandoned sessions close the avatar; no unmasked Aadhaar anywhere in DB or responses.

---

## Phase 6 (optional) — Advanced / Product Polish

**Goal:** features that raise the product's market value. Pick what you need.

> **Prompt (multi-tenancy — do this early if selling to multiple clients):**
> "Add multi-tenant support to SnapKYC. Introduce a `tenant` concept: each client has a config record (which documents are required and their order, avatar_id + voice_id, brand name/logo, allowed origins, per-tenant rate limits). Scope every MongoDB query and audit entry by tenant_id. Add an API-key-per-tenant auth scheme on the backend. Keep the existing single-flow behavior working as the default tenant."

> **Prompt (other enhancements — request individually):**
> - "Add auto-capture: periodically sample frames and auto-submit when a readable document is detected, replacing the manual Capture button (make it a toggle, keep manual as fallback)."
> - "Add multi-language support: make the avatar greet and guide in Hindi as well as English, selectable at session start; keep scripted lines in per-language `scripts` maps."
> - "Add a lightweight admin dashboard (separate Next.js route) showing sessions, statuses, and audit trails per tenant."

---

## Suggested order of work

1. Setup prompt → **Phase 1** (frontend camera loop)
2. **Phase 2** (OpenAI reading) → connect to Phase 1
3. **Phase 3** (avatar)
4. **Phase 4** (state machine — the real product)
5. **Phase 5** (hardening — required before selling)
6. **Phase 6** multi-tenancy (do this **before your first paying client**), then optional polish

Test with real PAN/Aadhaar cards under varied lighting throughout — the readability gate is the make-or-break UX of the whole product.

---

*End of build prompts.*
