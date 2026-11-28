"""Pydantic models for the server-side KYC session + audit trail (§6, §7.4)."""

from datetime import datetime, timezone
from enum import Enum

from pydantic import BaseModel, Field

from app.models.analysis import AnalysisResult


def _now() -> datetime:
    return datetime.now(timezone.utc)


class KycState(str, Enum):
    ENTRY = "ENTRY"
    GREETING = "GREETING"
    CONSENT = "CONSENT"
    REQUEST_PAN = "REQUEST_PAN"
    CONFIRM_PAN = "CONFIRM_PAN"
    REQUEST_AADHAAR = "REQUEST_AADHAAR"
    CONFIRM_AADHAAR = "CONFIRM_AADHAAR"
    FINAL_REVIEW = "FINAL_REVIEW"
    COMPLETE = "COMPLETE"
    MANUAL_REVIEW = "MANUAL_REVIEW"
    FAILED = "FAILED"


class KycStatus(str, Enum):
    IN_PROGRESS = "IN_PROGRESS"
    VERIFIED = "VERIFIED"
    MANUAL_REVIEW = "MANUAL_REVIEW"
    FAILED = "FAILED"
    # Ended before completing (explicit exit, closed tab, or a dropped avatar /
    # Voice Live session). Partial data (docs/transcript/recording captured so
    # far) is still saved and viewable in the admin console.
    INTERRUPTED = "INTERRUPTED"


class AuditEntry(BaseModel):
    timestamp: datetime = Field(default_factory=_now)
    from_state: KycState | None = None
    to_state: KycState
    event: str
    detail: str | None = None


class DocumentCapture(BaseModel):
    document_type: str
    attempts: int = 0
    readable: bool = False
    confirmed: bool = False
    # Extracted fields, already masked (Aadhaar) by the analysis pipeline.
    fields: dict | None = None
    issues: list[str] = Field(default_factory=list)
    updated_at: datetime = Field(default_factory=_now)


class Consent(BaseModel):
    given: bool = False
    timestamp: datetime | None = None


class KycSession(BaseModel):
    session_id: str
    tenant_id: str = "default"
    # Linked user account (null for anonymous/guest sessions).
    user_id: str | None = None
    user_name: str
    state: KycState = KycState.GREETING
    status: KycStatus = KycStatus.IN_PROGRESS
    consent: Consent = Field(default_factory=Consent)
    documents: dict[str, DocumentCapture] = Field(default_factory=dict)
    audit: list[AuditEntry] = Field(default_factory=list)
    # Human-readable receipt id, assigned on completion.
    transaction_id: str | None = None
    # Whether the customer ran this session WITH the visual avatar. Recorded
    # because it changes what the recording contains (avatar picture-in-picture
    # or voice only) and what the session cost, and it cannot be inferred later.
    avatar_used: bool | None = None
    # Saved for the admin report: the avatar<->user conversation + monitoring
    # events, and the graded policy answers.
    transcript: list[dict] = Field(default_factory=list)
    policy_results: list[dict] = Field(default_factory=list)
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)

    def add_audit(
        self, to_state: KycState, event: str, detail: str | None = None
    ) -> None:
        self.audit.append(
            AuditEntry(
                from_state=self.state, to_state=to_state, event=event, detail=detail
            )
        )
        self.state = to_state
        self.updated_at = _now()


# --- Request/response bodies ---


class CreateSessionRequest(BaseModel):
    user_name: str = Field(min_length=1, max_length=120)
    tenant_id: str = "default"
    # True when the customer chose "Start with avatar".
    avatar_used: bool | None = None


class SessionSummary(BaseModel):
    """Compact history entry for the account dashboard."""

    session_id: str
    state: KycState
    status: KycStatus
    user_name: str
    transaction_id: str | None = None
    documents_captured: list[str] = Field(default_factory=list)
    resumable: bool
    # None when unknown (sessions recorded before this was tracked).
    avatar_used: bool | None = None
    # Wall-clock from session creation to the last write. Approximate by nature:
    # a late report-data save nudges it, so treat it as call length, not billing.
    duration_seconds: int | None = None
    # Stored report assets ("pan", "aadhaar", "selfie", "video") so the admin
    # list can show thumbnails without a detail request per row.
    assets: list[str] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class CaptureRequest(BaseModel):
    document_type: str
    analysis: AnalysisResult


class ConfirmRequest(BaseModel):
    document_type: str
