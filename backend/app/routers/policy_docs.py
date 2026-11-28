"""Sample policy-document endpoints (list / download / pre-warm the brief).

The user selects one at the start; the avatar's policy discussion is built from
it (see /api/kyc/chat with doc_id).
"""

import asyncio

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from app.services import sample_docs

router = APIRouter(prefix="/api/kyc", tags=["policy-docs"])


@router.get("/policy-docs")
async def list_policy_docs() -> dict:
    return {"docs": sample_docs.list_docs()}


@router.get("/policy-docs/{doc_id}/download")
async def download_policy_doc(doc_id: str) -> FileResponse:
    path = sample_docs.resolve(doc_id)
    if path is None:
        raise HTTPException(status_code=404, detail="Document not found.")
    return FileResponse(str(path), media_type="application/pdf", filename=doc_id)


@router.get("/policy-docs/{doc_id}/view")
async def view_policy_doc(doc_id: str) -> FileResponse:
    """Serve the PDF INLINE so it can be embedded in an <iframe>."""
    path = sample_docs.resolve(doc_id)
    if path is None:
        raise HTTPException(status_code=404, detail="Document not found.")
    return FileResponse(
        str(path), media_type="application/pdf", content_disposition_type="inline"
    )


@router.get("/policy-docs/{doc_id}/warm")
async def warm_policy_doc(doc_id: str) -> dict:
    """Build the policy brief in the background so the discussion starts fast."""
    if sample_docs.resolve(doc_id) is None:
        raise HTTPException(status_code=404, detail="Document not found.")
    asyncio.create_task(sample_docs.get_brief(doc_id))
    return {"ok": True}
