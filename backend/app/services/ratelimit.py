"""Per-session rate limiter for /analyze — caps OpenAI cost + abuse (§9.6).

Uses Redis INCR + EXPIRE so the count is shared across server instances and
expires with the session. Falls back to an in-process counter if Redis is down
(fine for a single dev instance, not for horizontal scaling).
"""

import logging

from app.config import settings
from app.db import redis

logger = logging.getLogger("snapkyc.ratelimit")

# In-memory fallback counter (session_id -> count) when Redis is unavailable.
_MEMORY: dict[str, int] = {}


async def check_and_increment(session_id: str) -> tuple[bool, int]:
    """Increment the session's analyze counter. Returns (allowed, current_count)."""
    limit = settings.ANALYZE_RATE_LIMIT
    key = f"ratelimit:analyze:{session_id}"
    client = redis.get_client()

    if client is not None:
        try:
            count = await client.incr(key)
            if count == 1:
                await client.expire(key, settings.SESSION_TTL_SECONDS)
            return count <= limit, count
        except Exception as exc:  # noqa: BLE001 — never let the limiter break analyze
            logger.warning("Redis rate-limit error (%s) — allowing request.", exc)
            return True, 0

    count = _MEMORY.get(session_id, 0) + 1
    _MEMORY[session_id] = count
    return count <= limit, count
