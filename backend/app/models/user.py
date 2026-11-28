"""User account models for signup / login."""

from datetime import datetime, timezone

from pydantic import BaseModel, EmailStr, Field


def _now() -> datetime:
    return datetime.now(timezone.utc)


class User(BaseModel):
    """Internal user record (stored in Mongo). Never return password_hash."""

    id: str
    name: str
    email: str
    password_hash: str
    role: str = "user"  # "user" | "admin"
    created_at: datetime = Field(default_factory=_now)


class UserPublic(BaseModel):
    """Safe user view returned to the client."""

    id: str
    name: str
    email: str
    role: str = "user"


class SignupRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    email: EmailStr
    password: str = Field(min_length=6, max_length=200)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str


class AuthResponse(BaseModel):
    token: str
    user: UserPublic
