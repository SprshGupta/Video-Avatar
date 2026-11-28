"""Server-side KYC session state machine (§6). The server is the source of truth;
every transition is persisted with an audit entry.
"""

import json

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from app.core.deps import get_current_user_optional
from app.models.session import (
    CaptureRequest,
    ConfirmRequest,
    CreateSessionRequest,
    KycSession,
)
from app.models.user import User
from app.services import sessions

router = APIRouter(prefix="/api/kyc/session", tags=["session"])


class ReportDataRequest(BaseModel):
    transcript: list[dict] = Field(default_factory=list)
    policy_results: list[dict] = Field(default_factory=list)


def _summary(s: KycSession) -> dict:
    """Compact response the frontend uses to reflect server state."""
    return {
        "session_id": s.session_id,
        "state": s.state,
        "status": s.status,
        "transaction_id": s.transaction_id,
        "documents": {
            k: {
                "attempts": v.attempts,
                "readable": v.readable,
                "confirmed": v.confirmed,
                "fields": v.fields,
            }
            for k, v in s.documents.items()
        },
    }


@router.post("")
async def create_session(
    req: CreateSessionRequest,
    user: User | None = Depends(get_current_user_optional),
) -> dict:
    # If a valid token is present, link the session to that user (for history).
    s = await sessions.create_session(
        req.user_name,
        req.tenant_id,
        user_id=user.id if user else None,
        avatar_used=req.avatar_used,
    )
    return _summary(s)


@router.get("/{session_id}")
async def get_session(session_id: str) -> KycSession:
    s = await sessions.get_session(session_id)
    if s is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    return s


@router.patch("/{session_id}/consent")
async def consent(session_id: str) -> dict:
    s = await sessions.record_consent(session_id)
    if s is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    return _summary(s)


@router.patch("/{session_id}/capture")
async def capture(session_id: str, req: CaptureRequest) -> dict:
    s = await sessions.record_capture(session_id, req.document_type, req.analysis)
    if s is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    return _summary(s)


@router.patch("/{session_id}/confirm")
async def confirm(session_id: str, req: ConfirmRequest) -> dict:
    s = await sessions.confirm_document(session_id, req.document_type)
    if s is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    return _summary(s)


@router.post("/{session_id}/complete")
async def complete(session_id: str) -> dict:
    s = await sessions.complete_session(session_id)
    if s is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    return _summary(s)


@router.post("/{session_id}/interrupt")
async def interrupt(session_id: str, request: Request) -> dict:
    """Mark a session ended-before-completion and save the partial transcript.

    Reads the raw body (not a typed model) so it works with BOTH fetch (an
    explicit "End verification" click, application/json) and
    navigator.sendBeacon on tab close (text/plain, which avoids a CORS
    preflight the beacon can't perform). Body is optional:
    {reason?, transcript?, policy_results?}.
    """
    transcript = None
    policy_results = None
    reason = None
    try:
        raw = await request.body()
        if raw:
            data = json.loads(raw)
            if isinstance(data, dict):
                transcript = data.get("transcript")
                policy_results = data.get("policy_results")
                reason = data.get("reason")
    except (json.JSONDecodeError, UnicodeDecodeError):
        pass  # best-effort: still mark the session interrupted with no extra data
    s = await sessions.interrupt_session(session_id, transcript, policy_results, reason)
    if s is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    return _summary(s)


@router.patch("/{session_id}/report-data")
async def report_data(session_id: str, req: ReportDataRequest) -> dict:
    """Persist the transcript + graded policy answers for the admin report."""
    s = await sessions.save_report_data(session_id, req.transcript, req.policy_results)
    if s is None:
        raise HTTPException(status_code=404, detail="Session not found.")
    return {"saved": True}
