# SnapKYC — Frontend (Phase 1)

Phase 1 is **frontend only**: it proves the webcam → guide-rectangle overlay →
capture → cropped-preview loop. There is **no backend, no AI, and no avatar**
yet, and nothing is persisted (React state only — no `localStorage`).

## What it does

1. **Start screen** — a single name input and a **Start** button (disabled until
   a name is entered).
2. **Camera** — requests the webcam via `getUserMedia` and shows the live feed.
   Permission denial and other failures are handled with a clear on-screen
   message.
3. **Guide rectangle** — a centered overlay box marking where to hold the
   document. Its size/position live in `app/components/constants.ts`
   (`GUIDE_RECT`) and are easy to adjust.
4. **Capture** — grabs the current video frame to an offscreen canvas, **crops
   to just the rectangle region**, and produces a JPEG data URL.
5. **Preview** — shows the captured cropped image beside the video.

## Phase 2 — backend connection

On **Capture**, the cropped frame is now POSTed to the backend's
`/api/kyc/analyze` (with a hardcoded `document_type: 'pan'`), and the returned
`readable` / `issues` / extracted `fields` are shown beside the preview.

- Start the backend first (see `../backend/README.md`) on
  `http://localhost:8000`.
- Override the backend URL with `NEXT_PUBLIC_API_BASE_URL` if needed
  (e.g. in `.env.local`).

## Phase 3 — HeyGen avatar (LITE mode)

`app/components/Avatar.tsx` renders a HeyGen LiveAvatar in **LITE mode**: it
fetches a short-lived token from the backend, starts a session
(`voiceChat: false` → no mic, no HeyGen LLM), attaches the avatar's video+audio
to a `<video>`, and exposes an imperative `speak(text)` (SDK `repeat()` — the
avatar says your exact scripted text). It reports `isSpeaking` via
`onSpeakingChange`, supports a **center** ↔ **PIP** `view` prop, and closes the
session on unmount so credits aren't wasted.

Test it at **`/avatar-test`** (a temporary Phase 3 harness — the main flow wires
the avatar in Phase 4). Requires the backend running with a valid
`LIVEAVATAR_API_KEY` + `LIVEAVATAR_AVATAR_ID`.

## Run it

```bash
cd frontend
npm install
npm run dev          # http://localhost:3000
```

`localhost` is treated as a secure origin, so the camera works with plain
`npm run dev`.

## Running over HTTPS locally

The camera (`getUserMedia`) **only works on HTTPS or `localhost`**. Plain
`http://` on a LAN IP (e.g. `http://192.168.1.20:3000`) will silently withhold
the camera. To test on another device or over HTTPS:

**Option A — Next.js built-in HTTPS (Next 14+):**

```bash
npm run dev:https    # runs `next dev --experimental-https`
```

Next generates a locally-trusted self-signed certificate and serves on
`https://localhost:3000` (and your LAN IP over HTTPS). Accept the certificate
prompt in the browser the first time.

**Option B — mkcert + a reverse proxy** (if you prefer your own certs):

```bash
mkcert -install
mkcert localhost 192.168.1.20
# then serve the app behind a proxy (caddy/nginx/local-ssl-proxy) using those certs
```

## Where to tune things

- **Guide rectangle** size/position: `app/components/constants.ts` → `GUIDE_RECT`
- **JPEG quality** of the crop: `CAPTURE_JPEG_QUALITY`
- **Camera constraints** (e.g. front vs. back camera): `VIDEO_CONSTRAINTS`

## Project layout

```
frontend/
├── app/
│   ├── layout.tsx
│   ├── page.tsx                 # state: start screen <-> camera view
│   ├── globals.css
│   └── components/
│       ├── StartScreen.tsx      # name input + Start
│       ├── CameraCapture.tsx    # webcam + overlay + capture + preview
│       └── constants.ts         # GUIDE_RECT + crop math (single source of truth)
├── package.json
├── tsconfig.json
└── next.config.mjs
```
