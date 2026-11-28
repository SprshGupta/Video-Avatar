"""POST /api/kyc/avatar-token — HeyGen LiveAvatar token proxy.

Mints a short-lived LiveAvatar session token server-side so the
`LIVEAVATAR_API_KEY` never reaches the browser (§9.2 of the architecture doc).
The avatar_id / LITE mode are baked into the token here — the client SDK reads
them from the token, it cannot set them itself. The avatar's VOICE is not set
here: in LITE mode we drive audio ourselves via Azure Voice Live + repeatAudio.

Token API (verified against docs.liveavatar.com):
    POST {LIVEAVATAR_API_URL}/v1/sessions/token
    header:  X-API-KEY: <LIVEAVATAR_API_KEY>
    body:    { mode, avatar_id, is_sandbox, max_session_duration, ... }
    resp:    { code, data: { session_id, session_token }, message }
"""

import logging
import random

import httpx
from fastapi import APIRouter, HTTPException

from app.config import settings

logger = logging.getLogger("snapkyc.avatar")

router = APIRouter(prefix="/api/kyc", tags=["avatar"])


# Upstream failures that a customer-facing message should distinguish. LiveAvatar
# reports these with varying status codes and wording, so match on the body text
# rather than pinning a code we haven't verified.
_TOKEN_ERROR_PATTERNS: list[tuple[tuple[str, ...], str]] = [
    (
        ("credit", "insufficient", "balance", "quota", "payment", "billing", "expired"),
        "The avatar service is out of credits. You can continue without the "
        "avatar — the verification is exactly the same.",
    ),
    (
        ("concurrent", "limit reached", "too many", "rate limit"),
        "All avatar sessions are currently busy. You can continue without the "
        "avatar, or try again in a few minutes.",
    ),
    (
        ("unauthorized", "invalid api key", "forbidden", "authentication"),
        "The avatar service rejected our credentials. You can continue without "
        "the avatar — the verification is exactly the same.",
    ),
]


def _classify_token_error(status_code: int, body: str) -> str:
    """Map an upstream token failure to a message worth showing a customer.

    Falls back to a neutral line so an unrecognised upstream error never leaks
    raw provider text into the browser.
    """
    haystack = (body or "").lower()
    for needles, message in _TOKEN_ERROR_PATTERNS:
        if any(n in haystack for n in needles):
            return message
    # 402 is unambiguous even when the body isn't.
    if status_code == 402:
        return (
            "The avatar service is out of credits. You can continue without the "
            "avatar — the verification is exactly the same."
        )
    return (
        "The avatar could not be started. You can continue without the avatar — "
        "the verification is exactly the same."
    )


@router.post("/avatar-token")
async def get_avatar_token() -> dict:
    if not settings.LIVEAVATAR_API_KEY:
        raise HTTPException(
            status_code=503,
            detail=(
                "The avatar service is not configured. You can continue "
                "without the avatar — the verification is exactly the same."
            ),
        )

    # Pick one avatar at random for this session (male / female). The avatar's
    # GENDER is returned as a provider-agnostic voice hint — the backend TTS
    # layer resolves it to a concrete voice for whichever provider is active
    # (Sarvam / Azure / OpenAI). The browser never carries a provider voice id.
    choice = random.choice(settings.avatar_pool)

    # LITE-mode token request. No voice_id: the avatar's speech is supplied by
    # us (Azure Voice Live audio -> repeatAudio), so HeyGen's own voice is unused.
    body: dict = {
        "mode": settings.LIVEAVATAR_MODE,
        "avatar_id": choice["id"],
        "is_sandbox": settings.LIVEAVATAR_IS_SANDBOX,
        "max_session_duration": settings.LIVEAVATAR_MAX_SESSION_DURATION,
    }

    url = f"{settings.LIVEAVATAR_API_URL}/v1/sessions/token"
    # LiveAvatar's API is behind Cloudflare, which can 403 (error 1010) requests
    # whose User-Agent looks like a bot — the default "python-httpx/…" UA gets
    # blocked from some datacenter IPs. Send browser-like headers to avoid it.
    headers = {
        "X-API-KEY": settings.LIVEAVATAR_API_KEY,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
    }
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(url, headers=headers, json=body)
    except httpx.HTTPError as exc:
        logger.error("LiveAvatar token request failed: %s", exc)
        raise HTTPException(
            status_code=502,
            detail=(
                "Could not reach the avatar service. You can continue without "
                "the avatar — the verification is exactly the same."
            ),
        )

    if resp.status_code >= 400:
        # Log the full upstream detail server-side; the browser gets a short,
        # classified reason (never the raw body — it can echo account internals).
        logger.error(
            "LiveAvatar token error %s: %s", resp.status_code, resp.text[:500]
        )
        raise HTTPException(
            status_code=502, detail=_classify_token_error(resp.status_code, resp.text)
        )

    data = resp.json().get("data") or {}
    session_token = data.get("session_token")
    if not session_token:
        logger.error("LiveAvatar response missing session_token: %s", resp.text[:500])
        raise HTTPException(
            status_code=502,
            detail=(
                "The avatar could not be started. You can continue without the "
                "avatar — the verification is exactly the same."
            ),
        )

    # Only the short-lived token (+ session_id + the avatar's gender) go to the
    # browser. The gender is sent to the Voice Live relay, which resolves it to a
    # matching Azure voice server-side (see app/pipecat/azure_voicelive_config.py::resolve_voice).
    return {
        "session_token": session_token,
        "session_id": data.get("session_id"),
        "voice": choice["gender"],
    }
