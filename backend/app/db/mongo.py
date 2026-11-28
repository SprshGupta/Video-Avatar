"""MongoDB (motor) client with graceful degradation.

If MongoDB is unreachable at startup, `sessions_collection()` returns None and
callers fall back to an in-memory store — so the app still runs in dev without a
database. In production, Mongo holds the durable KYC sessions + audit trail.
"""

import logging

from motor.motor_asyncio import AsyncIOMotorClient, AsyncIOMotorCollection

from app.config import settings

logger = logging.getLogger("snapkyc.mongo")

_client: AsyncIOMotorClient | None = None
_available = False


async def connect() -> None:
    """Connect and ping Mongo once at startup; record availability."""
    global _client, _available
    try:
        _client = AsyncIOMotorClient(
            settings.MONGO_URI, serverSelectionTimeoutMS=1500
        )
        await _client.admin.command("ping")
        _available = True
        logger.info("MongoDB connected: %s/%s", settings.MONGO_URI, settings.MONGO_DB_NAME)
    except Exception as exc:  # noqa: BLE001
        _available = False
        logger.warning("MongoDB unavailable (%s) — using in-memory fallback.", exc)


async def close() -> None:
    if _client is not None:
        _client.close()


def is_available() -> bool:
    return _available


def sessions_collection() -> AsyncIOMotorCollection | None:
    if not _available or _client is None:
        return None
    return _client[settings.MONGO_DB_NAME]["sessions"]


def guardrails_collection() -> AsyncIOMotorCollection | None:
    if not _available or _client is None:
        return None
    return _client[settings.MONGO_DB_NAME]["guardrails"]
