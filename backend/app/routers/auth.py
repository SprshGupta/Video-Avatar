"""Auth endpoints: signup, login, current user, and the user's KYC history."""

import logging

from fastapi import APIRouter, Depends, HTTPException

from app.core.deps import get_current_user
from app.models.session import SessionSummary
from app.models.user import (
    AuthResponse,
    LoginRequest,
    SignupRequest,
    User,
    UserPublic,
)
from app.services import auth, sessions

logger = logging.getLogger("snapkyc.auth")

router = APIRouter(prefix="/api/auth", tags=["auth"])


def _public(user: User) -> UserPublic:
    return UserPublic(id=user.id, name=user.name, email=user.email, role=user.role)


@router.post("/signup", response_model=AuthResponse)
async def signup(req: SignupRequest) -> AuthResponse:
    user = await auth.create_user(req.name, req.email, req.password)
    if user is None:
        raise HTTPException(status_code=409, detail="That email is already registered.")
    return AuthResponse(token=auth.create_token(user.id), user=_public(user))


@router.post("/login", response_model=AuthResponse)
async def login(req: LoginRequest) -> AuthResponse:
    user = await auth.get_user_by_email(req.email)
    if user is None or not auth.verify_password(req.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Invalid email or password.")
    return AuthResponse(token=auth.create_token(user.id), user=_public(user))


@router.get("/me", response_model=UserPublic)
async def me(user: User = Depends(get_current_user)) -> UserPublic:
    return _public(user)


@router.get("/me/sessions", response_model=list[SessionSummary])
async def my_sessions(user: User = Depends(get_current_user)) -> list[SessionSummary]:
    return await sessions.list_sessions_for_user(user.id)
