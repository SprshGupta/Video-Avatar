"""Shared FastAPI dependencies for authentication."""

from fastapi import Header, HTTPException

from app.models.user import User
from app.services import auth


async def _user_from_header(authorization: str | None) -> User | None:
    if not authorization or not authorization.lower().startswith("bearer "):
        return None
    token = authorization[7:].strip()
    user_id = auth.decode_token(token)
    if not user_id:
        return None
    return await auth.get_user_by_id(user_id)


async def get_current_user(authorization: str | None = Header(default=None)) -> User:
    """Require a valid Bearer token; 401 otherwise."""
    user = await _user_from_header(authorization)
    if user is None:
        raise HTTPException(status_code=401, detail="Not authenticated.")
    return user


async def get_current_user_optional(
    authorization: str | None = Header(default=None),
) -> User | None:
    """Return the user if a valid token is present, else None (guest allowed)."""
    return await _user_from_header(authorization)


async def get_current_admin(authorization: str | None = Header(default=None)) -> User:
    """Require a valid Bearer token belonging to an admin; 401/403 otherwise."""
    user = await _user_from_header(authorization)
    if user is None:
        raise HTTPException(status_code=401, detail="Not authenticated.")
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Admin access required.")
    return user
