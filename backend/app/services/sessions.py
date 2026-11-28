"""KYC session store + state-machine transitions (server is the source of truth).

Persists to MongoDB when available, else an in-memory dict (dev fallback).
Every transition appends an AuditEntry, and document retries are capped ->
MANUAL_REVIEW, per §6 of the architecture document.
"""

import logging
import uuid

from app.config import settings
from app.db import mongo
from app.models.analysis import AnalysisResult
from app.models.session import (
    AuditEntry,
    DocumentCapture,
    KycSession,
    KycState,
    KycStatus,
    SessionSummary,
    _now,
)

# A session can be resumed unless it's in a terminal state.
_TERMINAL_STATES = {KycState.COMPLETE, KycState.FAILED}
_TERMINAL_STATUSES = {KycStatus.VERIFIED, KycStatus.FAILED}

logger = logging.getLogger("snapkyc.sessions")

# In-memory fallback store (session_id -> JSON dict) when Mongo is down.
_MEMORY: dict[str, dict] = {}

# The document sequence (later made per-tenant for multi-tenancy).
_CONFIRM_STATE = {
    "pan": KycState.CONFIRM_PAN,
    "aadhaar": KycState.CONFIRM_AADHAAR,
}
_REQUEST_STATE = {
    "pan": KycState.REQUEST_PAN,
    "aadhaar": KycState.REQUEST_AADHAAR,
}
# Where to go after confirming each document.
_NEXT_AFTER_CONFIRM = {
    "pan": KycState.REQUEST_AADHAAR,
    "aadhaar": KycState.FINAL_REVIEW,
}


# --- Persistence (Mongo or in-memory) ---


async def _save(session: KycSession) -> None:
    doc = session.model_dump(mode="json")
    coll = mongo.sessions_collection()
    if coll is not None:
        await coll.replace_one({"_id": session.session_id}, {"_id": session.session_id, **doc}, upsert=True)
    else:
        _MEMORY[session.session_id] = doc


async def _update_fields(session_id: str, fields: dict) -> None:
    """Partial write of just `fields`, leaving the rest of the document alone.

    For writers that own only a slice of the session. `_save` replaces the whole
    document, so a writer holding a copy loaded before a concurrent state
    transition would silently roll that transition back — which is how a
    completed verification could revert to IN_PROGRESS.
    """
    coll = mongo.sessions_collection()
    if coll is not None:
        await coll.update_one({"_id": session_id}, {"$set": fields})
    else:
        doc = _MEMORY.get(session_id)
        if doc is not None:
            doc.update(fields)


async def _load(session_id: str) -> KycSession | None:
    coll = mongo.sessions_collection()
    if coll is not None:
        doc = await coll.find_one({"_id": session_id})
    else:
        doc = _MEMORY.get(session_id)
    if not doc:
        return None
    doc = {k: v for k, v in doc.items() if k != "_id"}
    return KycSession(**doc)


# --- Public API ---


async def create_session(
    user_name: str,
    tenant_id: str = "default",
    user_id: str | None = None,
    avatar_used: bool | None = None,
) -> KycSession:
    session = KycSession(
        session_id=uuid.uuid4().hex,
        tenant_id=tenant_id,
        user_id=user_id,
        user_name=user_name,
        avatar_used=avatar_used,
        state=KycState.GREETING,
        # Assigned up front rather than at completion so report assets (document
        # images and the session recording) always have a server-known id to
        # upload against. A session that never reaches /complete then still shows
        # up — and opens — in the admin console, instead of stranding its assets
        # under an id the server has never seen.
        transaction_id=f"SNAP-{uuid.uuid4().hex[:10].upper()}",
    )
    session.audit.append(
        AuditEntry(
            from_state=KycState.ENTRY,
            to_state=KycState.GREETING,
            event="session_created",
        )
    )
    await _save(session)
    return session


async def get_session(session_id: str) -> KycSession | None:
    return await _load(session_id)


async def get_session_by_transaction_id(transaction_id: str) -> KycSession | None:
    coll = mongo.sessions_collection()
    if coll is not None:
        doc = await coll.find_one({"transaction_id": transaction_id})
    else:
        doc = next(
            (d for d in _MEMORY.values() if d.get("transaction_id") == transaction_id),
            None,
        )
    if not doc:
        return None
    return KycSession(**{k: v for k, v in doc.items() if k != "_id"})


def _summarize(session: KycSession) -> SessionSummary:
    resumable = (
        session.state not in _TERMINAL_STATES
        and session.status not in _TERMINAL_STATUSES
    )
    captured = [
        k for k, d in session.documents.items() if d.readable and d.confirmed
    ]
    # Both ends are stored as ISO strings, so they come back tz-aware; guard
    # against a mixed pair rather than raising inside a listing.
    duration = None
    try:
        delta = (session.updated_at - session.created_at).total_seconds()
        duration = int(delta) if delta >= 0 else None
    except TypeError:
        duration = None

    return SessionSummary(
        session_id=session.session_id,
        state=session.state,
        status=session.status,
        user_name=session.user_name,
        transaction_id=session.transaction_id,
        documents_captured=captured,
        resumable=resumable,
        avatar_used=session.avatar_used,
        duration_seconds=duration,
        created_at=session.created_at,
        updated_at=session.updated_at,
    )


async def list_sessions_for_user(user_id: str) -> list[SessionSummary]:
    """Return the user's KYC sessions, newest first (history + resume flags)."""
    coll = mongo.sessions_collection()
    summaries: list[SessionSummary] = []
    if coll is not None:
        cursor = coll.find({"user_id": user_id}).sort("created_at", -1)
        async for doc in cursor:
            doc = {k: v for k, v in doc.items() if k != "_id"}
            summaries.append(_summarize(KycSession(**doc)))
    else:
        docs = [d for d in _MEMORY.values() if d.get("user_id") == user_id]
        docs.sort(key=lambda d: d.get("created_at", ""), reverse=True)
        summaries = [_summarize(KycSession(**d)) for d in docs]
    return summaries


async def list_all_sessions(with_assets: bool = False) -> list[SessionSummary]:
    """Return ALL KYC sessions, newest first (for the admin console).

    `with_assets` additionally looks up which report assets exist per session, so
    the admin table can show thumbnails without one detail request per row. It is
    opt-in because it costs a lookup per session.
    """
    coll = mongo.sessions_collection()
    summaries: list[SessionSummary] = []
    if coll is not None:
        cursor = coll.find({}).sort("created_at", -1)
        async for doc in cursor:
            doc = {k: v for k, v in doc.items() if k != "_id"}
            summaries.append(_summarize(KycSession(**doc)))
    else:
        docs = sorted(_MEMORY.values(), key=lambda d: d.get("created_at", ""), reverse=True)
        summaries = [_summarize(KycSession(**d)) for d in docs]

    if with_assets:
        from app.services import reports

        for summary in summaries:
            if not summary.transaction_id:
                continue
            try:
                summary.assets = await reports.list_asset_kinds(summary.transaction_id)
            except Exception as exc:  # noqa: BLE001
                # A listing must never fail because one session's assets are
                # unreadable - the row simply shows no thumbnails.
                logger.warning(
                    "Could not list assets for %s: %s", summary.transaction_id, exc
                )
    return summaries


async def record_consent(session_id: str) -> KycSession | None:
    session = await _load(session_id)
    if session is None:
        return None
    session.consent.given = True

    session.consent.timestamp = _now()
    session.add_audit(KycState.REQUEST_PAN, "consent_given")
    await _save(session)
    return session


async def record_capture(
    session_id: str, document_type: str, analysis: AnalysisResult
) -> KycSession | None:
    session = await _load(session_id)
    if session is None:
        return None

    doc = session.documents.get(document_type) or DocumentCapture(
        document_type=document_type
    )
    doc.attempts += 1
    doc.issues = [i.value for i in analysis.issues]

    doc.updated_at = _now()

    if analysis.readable and analysis.fields is not None:
        doc.readable = True
        doc.fields = analysis.fields.model_dump()
        session.documents[document_type] = doc
        session.add_audit(
            _CONFIRM_STATE.get(document_type, session.state),
            "capture_readable",
            f"{document_type} read on attempt {doc.attempts}",
        )
    else:
        doc.readable = False
        session.documents[document_type] = doc
        if doc.attempts >= settings.MAX_DOCUMENT_ATTEMPTS:
            session.status = KycStatus.MANUAL_REVIEW
            session.add_audit(
                KycState.MANUAL_REVIEW,
                "retry_exhausted",
                f"{document_type} failed after {doc.attempts} attempts",
            )
        else:
            # Stay in the request state; record the failed attempt for audit.
            session.add_audit(
                _REQUEST_STATE.get(document_type, session.state),
                "capture_unreadable",
                f"{document_type} attempt {doc.attempts}: {doc.issues or analysis.reason}",
            )
    await _save(session)
    return session


async def confirm_document(session_id: str, document_type: str) -> KycSession | None:
    session = await _load(session_id)
    if session is None:
        return None
    doc = session.documents.get(document_type)
    if doc is not None:
        doc.confirmed = True
    session.add_audit(
        _NEXT_AFTER_CONFIRM.get(document_type, session.state),
        "document_confirmed",
        document_type,
    )
    await _save(session)
    return session


async def save_report_data(
    session_id: str,
    transcript: list[dict] | None,
    policy_results: list[dict] | None,
) -> KycSession | None:
    """Persist the conversation transcript + graded policy answers for the report.

    Writes ONLY those fields. The frontend fires this the instant it reaches the
    complete state — concurrently with POST /complete, and again when the async
    grading lands — so a whole-document save here would race the state machine
    and could revert a VERIFIED session to IN_PROGRESS.
    """
    session = await _load(session_id)
    if session is None:
        return None
    fields: dict = {}
    if transcript is not None:
        session.transcript = transcript
        fields["transcript"] = transcript
    if policy_results is not None:
        session.policy_results = policy_results
        fields["policy_results"] = policy_results
    session.updated_at = _now()
    # Stored as an ISO string to match `_save`'s model_dump(mode="json").
    fields["updated_at"] = session.updated_at.isoformat()
    await _update_fields(session_id, fields)
    return session


async def interrupt_session(
    session_id: str,
    transcript: list[dict] | None = None,
    policy_results: list[dict] | None = None,
    reason: str | None = None,
) -> KycSession | None:
    """Mark a session ended-before-completion (explicit exit, closed tab, or a
    dropped avatar/Voice Live session), assigning a transaction id so the partial
    recording + transcript are viewable in the admin console.

    Never downgrades an already-finished verification: if the session is already
    terminal (VERIFIED/FAILED) it's returned unchanged.
    """
    session = await _load(session_id)
    if session is None:
        return None
    if session.status in _TERMINAL_STATUSES or session.state in _TERMINAL_STATES:
        return session
    if transcript is not None:
        session.transcript = transcript
    if policy_results is not None:
        session.policy_results = policy_results
    session.status = KycStatus.INTERRUPTED
    if not session.transaction_id:
        session.transaction_id = f"SNAP-{uuid.uuid4().hex[:10].upper()}"
    # Record it without changing the KYC state (we keep where the user left off,
    # so the session can still be resumed later).
    session.add_audit(session.state, "session_interrupted", reason or session.transaction_id)
    await _save(session)
    return session


async def complete_session(session_id: str) -> KycSession | None:
    session = await _load(session_id)
    if session is None:
        return None
    session.status = KycStatus.VERIFIED
    if not session.transaction_id:
        session.transaction_id = f"SNAP-{uuid.uuid4().hex[:10].upper()}"
    session.add_audit(
        KycState.COMPLETE, "session_completed", session.transaction_id
    )
    await _save(session)
    return session
