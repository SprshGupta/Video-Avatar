"""Redis (async) client with graceful degradation.

Used for the per-session rate limiter (and future short-TTL image buffers). If
Redis is unreachable, `get_client()` returns None and the rate limiter falls
back to an in-process counter — fine for a single dev instance, not for a
multi-instance production deployment.
"""

import logging

import redis.asyncio as aioredis

from app.config import settings

logger = logging.getLogger("snapkyc.redis")

_client: aioredis.Redis | None = None
_available = False


async def connect() -> None:
    global _client, _available
    try:
        _client = aioredis.from_url(
            settings.REDIS_URL, encoding="utf-8", decode_responses=True
        )
        await _client.ping()
        _available = True
        logger.info("Redis connected: %s", settings.REDIS_URL)
    except Exception as exc:  # noqa: BLE001
        _available = False
        _client = None
        logger.warning("Redis unavailable (%s) — using in-memory fallback.", exc)


async def close() -> None:
    if _client is not None:
        await _client.aclose()


def is_available() -> bool:
    return _available


def get_client() -> aioredis.Redis | None:
    return _client if _available else None
