# SnapKYC — Backend (Phase 2)

FastAPI backend that reads a captured document frame with **GPT-4o Vision** and
returns a validated `{readable, issues, reason, fields}` object. Aadhaar numbers
are masked before they leave the server.

Phase 2 scope only: the `/api/kyc/analyze` endpoint. MongoDB, Redis, and the
HeyGen avatar proxy are **not** wired yet (config placeholders exist for later
phases).

## Setup

```bash
cd backend
python -m venv .venv
# Windows PowerShell:  .venv\Scripts\Activate.ps1
# Git Bash:            source .venv/Scripts/activate
pip install -r requirements.txt

cp .env.example .env      # then set OPENAI_API_KEY
```

## Run

```bash
uvicorn app.main:app --reload --port 8000
```

Interactive docs: http://localhost:8000/docs

## Endpoints

- `GET  /api/health` — liveness + whether an OpenAI key is configured.
- `POST /api/kyc/analyze` — body `{ "image_base64": "...", "document_type": "pan" | "aadhaar" }`.
  `image_base64` accepts a raw base64 string **or** a full data URL
  (`data:image/jpeg;base64,...`), which is what the frontend sends.
- `POST /api/kyc/avatar-token` (Phase 3) — mints a short-lived HeyGen LiveAvatar
  session token. Requires `LIVEAVATAR_API_KEY` + `LIVEAVATAR_AVATAR_ID` in `.env`.
  Returns `{ "session_token": "...", "session_id": "..." }`. The API key never
  reaches the browser. Returns `503` if unconfigured, `502` on upstream errors.
- `POST /api/kyc/tts` — text → base64 PCM (24kHz) audio for the LITE-mode avatar.
- **Session state machine (server = source of truth):**
  - `POST /api/kyc/session` → create a session `{ user_name }`.
  - `GET  /api/kyc/session/{id}` → full session incl. audit trail.
  - `PATCH /api/kyc/session/{id}/consent` → log consent + timestamp.
  - `PATCH /api/kyc/session/{id}/capture` → record a document capture `{ document_type, analysis }`; caps retries → `MANUAL_REVIEW`.
  - `PATCH /api/kyc/session/{id}/confirm` → confirm a document, advance.
  - `POST /api/kyc/session/{id}/complete` → mark `VERIFIED`.
  Every transition writes an `AuditEntry`.

## Data stores + docker-compose

MongoDB (durable sessions + audit) and Redis (per-session `/analyze` rate limit,
default 15) are used when available and **degrade gracefully to in-memory** if
not. Start them with:

```bash
docker compose up -d      # from the repo root — starts snapkyc-mongo + snapkyc-redis
```

`GET /api/health` reports `{ mongo, redis }` availability. Liveness/anti-spoofing:
the vision call also assesses `authenticity` (physical / screen / photocopy) and
rejects presentation attacks as not-readable so the flow re-prompts for the
original card.

Response (`AnalysisResult`):

```json
{
  "readable": true,
  "issues": [],
  "reason": null,
  "fields": {
    "document_type": "pan",
    "name": "JOHN DOE",
    "number": "ABCDE1234F",
    "dob": "01/01/1990"
  }
}
```

- Invalid **PAN** format → `readable: false, reason: "invalid_pan_format"`.
- Invalid **Aadhaar** checksum → `readable: false, reason: "invalid_aadhaar_checksum"`.
- Aadhaar `number` is always returned masked: `"XXXX XXXX 1234"`.
- If the model response can't be parsed → `readable: false, reason: "analysis_failed"`.

## Test with curl

Health:

```bash
curl http://localhost:8000/api/health
```

Analyze a raw base64 string:

```bash
curl -X POST http://localhost:8000/api/kyc/analyze \
  -H "Content-Type: application/json" \
  -d '{"image_base64":"<BASE64_JPEG_HERE>","document_type":"pan"}'
```

Analyze a local image file (base64-encode it inline):

```bash
# macOS/Linux
IMG=$(base64 -w0 pan_sample.jpg)
curl -X POST http://localhost:8000/api/kyc/analyze \
  -H "Content-Type: application/json" \
  -d "{\"image_base64\":\"$IMG\",\"document_type\":\"pan\"}"
```

```powershell
# Windows PowerShell
$img = [Convert]::ToBase64String([IO.File]::ReadAllBytes("pan_sample.jpg"))
$body = @{ image_base64 = $img; document_type = "pan" } | ConvertTo-Json
Invoke-RestMethod -Uri http://localhost:8000/api/kyc/analyze -Method Post -ContentType "application/json" -Body $body
```

Aadhaar (note the masked number in the response):

```bash
curl -X POST http://localhost:8000/api/kyc/analyze \
  -H "Content-Type: application/json" \
  -d '{"image_base64":"<BASE64_JPEG_HERE>","document_type":"aadhaar"}'
```

Avatar token (Phase 3):

```bash
curl -X POST http://localhost:8000/api/kyc/avatar-token
# -> {"session_token":"<jwt>","session_id":"<uuid>"}
```

> **Note on the token request body:** the LITE-mode fields sent to LiveAvatar
> (`mode`, `avatar_id`, `is_sandbox`, `max_session_duration`, optional
> `voice_id`) are set in `app/routers/avatar.py` from config. The endpoint URL,
> `X-API-KEY` header, and `data.session_token` response path are verified against
> `docs.liveavatar.com`; confirm the exact voice-config fields against your
> LiveAvatar plan if you customize the voice.
