"""Authentication: password hashing (bcrypt), JWT tokens, and the user store.

Users persist in MongoDB when available, else an in-memory dict (dev fallback).
"""

import logging
import uuid
from datetime import datetime, timedelta, timezone

import bcrypt
import jwt

from app.config import settings
from app.db import mongo
from app.models.user import User

logger = logging.getLogger("snapkyc.auth")

_ALGO = "HS256"

# In-memory fallback: email(lower) -> user dict, and id -> user dict.
_MEM_BY_EMAIL: dict[str, dict] = {}
_MEM_BY_ID: dict[str, dict] = {}


# --- Passwords ---


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("utf-8"))
    except ValueError:
        return False


# --- Tokens ---


def create_token(user_id: str) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": user_id,
        "iat": now,
        "exp": now + timedelta(hours=settings.AUTH_TOKEN_TTL_HOURS),
    }
    return jwt.encode(payload, settings.AUTH_SECRET, algorithm=_ALGO)


def decode_token(token: str) -> str | None:
    """Return the user_id (sub) if the token is valid, else None."""
    try:
        payload = jwt.decode(token, settings.AUTH_SECRET, algorithms=[_ALGO])
        return payload.get("sub")
    except jwt.PyJWTError:
        return None


# --- User store ---


def _users_collection():
    coll = mongo.sessions_collection()
    # Reuse the same DB; the collection name is "users".
    return coll.database["users"] if coll is not None else None


async def get_user_by_email(email: str) -> User | None:
    key = email.strip().lower()
    coll = _users_collection()
    if coll is not None:
        doc = await coll.find_one({"email": key})
    else:
        doc = _MEM_BY_EMAIL.get(key)
    if not doc:
        return None
    return User(**{k: v for k, v in doc.items() if k != "_id"})


async def get_user_by_id(user_id: str) -> User | None:
    coll = _users_collection()
    if coll is not None:
        doc = await coll.find_one({"_id": user_id})
    else:
        doc = _MEM_BY_ID.get(user_id)
    if not doc:
        return None
    return User(**{k: v for k, v in doc.items() if k != "_id"})


async def create_user(
    name: str, email: str, password: str, role: str = "user"
) -> User | None:
    """Create a user. Returns None if the email is already registered."""
    key = email.strip().lower()
    if await get_user_by_email(key) is not None:
        return None

    user = User(
        id=uuid.uuid4().hex,
        name=name.strip(),
        email=key,
        password_hash=hash_password(password),
        role=role,
    )
    doc = user.model_dump(mode="json")
    coll = _users_collection()
    if coll is not None:
        await coll.replace_one({"_id": user.id}, {"_id": user.id, **doc}, upsert=True)
    else:
        _MEM_BY_EMAIL[key] = {"_id": user.id, **doc}
        _MEM_BY_ID[user.id] = {"_id": user.id, **doc}
    return user


async def ensure_admin(email: str, password: str) -> None:
    """Seed the super-admin account on startup if it doesn't already exist."""
    if not email or not password:
        return
    existing = await get_user_by_email(email)
    if existing is not None:
        return
    await create_user("Super Admin", email, password, role="admin")
    logger.info("Seeded super-admin account: %s", email.strip().lower())
