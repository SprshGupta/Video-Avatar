"""Persistent report endpoints: store/retrieve/delete report images.

Owner-scoped: if the underlying session belongs to a user, only that user may
access it; anonymous (guest) sessions are reachable via the unguessable
transaction id (capability).
"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from app.core.deps import get_current_user_optional
from app.models.report import ReportMeta, StoreAssetRequest
from app.models.session import KycSession
from app.models.user import User
from app.services import reports, sessions

logger = logging.getLogger("snapkyc.report")

router = APIRouter(prefix="/api/kyc/report", tags=["report"])


async def _authorize(transaction_id: str, user: User | None) -> KycSession:
    session = await sessions.get_session_by_transaction_id(transaction_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    if session.user_id:  # owned session -> require that exact user
        if user is None or user.id != session.user_id:
            raise HTTPException(status_code=403, detail="Not authorized for this report.")
    return session


@router.post("/{transaction_id}/asset")
async def upload_asset(
    transaction_id: str,
    req: StoreAssetRequest,
    user: User | None = Depends(get_current_user_optional),
) -> dict:
    session = await _authorize(transaction_id, user)
    asset = await reports.store_asset(
        transaction_id, session.user_id, req.kind, req.image_base64, req.number_bbox
    )
    # `stored=false` for Aadhaar means the redaction fail-safe declined it.
    return {"stored": asset is not None, "kind": req.kind}


# Max session-recording size accepted (demo guard).
_MAX_VIDEO_BYTES = 60 * 1024 * 1024


@router.post("/{transaction_id}/video")
async def upload_video(
    transaction_id: str,
    request: Request,
    user: User | None = Depends(get_current_user_optional),
) -> dict:
    """Store the session recording (raw webm/mp4 body, encrypted server-side)."""
    session = await _authorize(transaction_id, user)
    data = await request.body()
    if not data:
        raise HTTPException(status_code=400, detail="Empty video body.")
    if len(data) > _MAX_VIDEO_BYTES:
        raise HTTPException(status_code=413, detail="Recording too large.")
    content_type = request.headers.get("content-type") or "video/webm"
    await reports.store_video(transaction_id, session.user_id, data, content_type)
    return {"stored": True, "kind": "video", "bytes": len(data)}


@router.get("/{transaction_id}", response_model=ReportMeta)
async def get_report(
    transaction_id: str,
    user: User | None = Depends(get_current_user_optional),
) -> ReportMeta:
    session = await _authorize(transaction_id, user)
    kinds = await reports.list_asset_kinds(transaction_id)
    fields = {k: (d.fields if d else None) for k, d in session.documents.items()}
    return ReportMeta(
        transaction_id=transaction_id,
        user_name=session.user_name,
        status=session.status.value,
        created_at=session.created_at,
        fields=fields,
        assets=kinds,
    )


@router.get("/{transaction_id}/asset/{kind}")
async def get_asset(
    transaction_id: str,
    kind: str,
    user: User | None = Depends(get_current_user_optional),
) -> Response:
    await _authorize(transaction_id, user)
    result = await reports.get_asset_with_type(transaction_id, kind)
    if result is None:
        raise HTTPException(status_code=404, detail="Asset not found.")
    data, content_type = result
    return Response(
        content=data,
        media_type=content_type,
        headers={"Cache-Control": "private, no-store"},
    )


@router.delete("/{transaction_id}")
async def delete_report(
    transaction_id: str,
    user: User | None = Depends(get_current_user_optional),
) -> dict:
    await _authorize(transaction_id, user)
    deleted = await reports.delete_report(transaction_id)
    return {"deleted": deleted}
