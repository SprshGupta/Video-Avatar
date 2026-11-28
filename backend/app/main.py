"""SnapKYC FastAPI app entrypoint.

CORS for the Next.js origin + routers for analysis, avatar token proxy, and the
server-side KYC session state machine. MongoDB + Redis are connected on startup
and degrade gracefully to in-memory if unavailable.
"""

import logging
import os
import sys
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from loguru import logger

from app.config import settings
from app.db import mongo, redis
from app.routers import (
    admin,
    analysis,
    auth,
    avatar,
    pivc,
    policy_docs,
    report,
    session,
    voice_live,
)
from app.services import auth as auth_service

# stdlib logging for FastAPI/uvicorn/pymongo (unchanged).
logging.basicConfig(level=logging.INFO)

# loguru for the voice pipeline (Pipecat + our transport + Azure Voice Live
# plugin all emit via loguru). DEBUG level surfaces the plugin's per-event
# diagnostic logs (Voice Live session updates, VAD state, transcription events,
# tool-call arguments) — invaluable when debugging why a scripted line was
# paraphrased or why finish_discussion fired at the wrong moment.
logger.remove()

# Console sink — colored, for live tailing while developing.
logger.add(
    sys.stderr,
    level="DEBUG",
    format=(
        "<green>{time:YYYY-MM-DD HH:mm:ss.SSS}</green> | "
        "<level>{level:<8}</level> | "
        "<cyan>{name}:{function}:{line}</cyan> - <level>{message}</level>"
    ),
    backtrace=True,
    diagnose=False,  # don't leak local vars in tracebacks (secrets/PII)
)

# File sink — persistent debug.log for after-the-fact inspection. Rotates at
# 50 MB, retains the 5 most recent files. Same DEBUG level so nothing is lost
# between console and file.
_LOG_PATH = os.path.join(os.path.dirname(os.path.dirname(__file__)), "debug.log")
logger.add(
    _LOG_PATH,
    level="DEBUG",
    format=(
        "{time:YYYY-MM-DD HH:mm:ss.SSS} | {level:<8} | "
        "{name}:{function}:{line} - {message}"
    ),
    rotation="50 MB",
    retention=5,
    enqueue=True,      # thread-safe writes from async tasks
    backtrace=True,
    diagnose=False,
)
logger.info("Log file: {}", _LOG_PATH)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await mongo.connect()
    await redis.connect()
    # Seed the super-admin account (demo default; override via .env).
    await auth_service.ensure_admin(settings.ADMIN_EMAIL, settings.ADMIN_PASSWORD)
    yield
    await mongo.close()
    await redis.close()


app = FastAPI(title="SnapKYC API", version="0.3.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(analysis.router)
app.include_router(avatar.router)
app.include_router(session.router)
app.include_router(auth.router)
app.include_router(report.router)
app.include_router(admin.router)
app.include_router(pivc.router)
app.include_router(policy_docs.router)
app.include_router(voice_live.router)


@app.get("/api/health")
async def health() -> dict:
    return {
        "status": "ok",
        "environment": settings.ENVIRONMENT,
        "is_local": settings.is_local,
        "openai_configured": bool(settings.OPENAI_API_KEY),
        # Voice Live + Azure OpenAI use separate env vars from OPENAI_API_KEY, so
        # surface them here to diagnose deployments (e.g. "Voice Live is not
        # configured" = voice_live is false because its endpoint/key are unset).
        "voice_live": settings.voice_live_enabled,
        "azure_openai": settings.use_azure_openai,
        "mongo": mongo.is_available(),
        "redis": redis.is_available(),
    }
##  uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload