"""Super-admin endpoints: onboard and manage the customer directory.

All routes require an admin Bearer token (get_current_admin).
"""

import logging

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import Response

from app.config import settings
from app.core.deps import get_current_admin
from app.models.customer import CustomerAdminView, PivcProfile, CustomerCreate
from app.models.guardrail import Guardrail, GuardrailCreate, GuardrailUpdate
from app.models.report import ReportMeta
from app.models.session import SessionSummary
from app.models.user import User
from app.services import customers, guardrails, reports, sessions

logger = logging.getLogger("snapkyc.admin")

router = APIRouter(prefix="/api/admin", tags=["admin"])

# Cap uploaded policy docs (defensive). Configurable via MAX_UPLOAD_MB.
_MAX_DOC_BYTES = settings.MAX_UPLOAD_MB * 1024 * 1024


def _view(c) -> CustomerAdminView:
    return CustomerAdminView(
        id=c.id,
        name=c.name,
        mobile=c.mobile,
        email=c.email,
        dob=c.dob,
        address=c.address,
        policy_docs=c.policy_docs,
        pivc=c.pivc,
        created_at=c.created_at,
    )


@router.post("/customers", response_model=CustomerAdminView)
async def create_customer(
    req: CustomerCreate, admin: User = Depends(get_current_admin)
) -> CustomerAdminView:
    customer = await customers.create_customer(req, created_by=admin.id)
    if customer is None:
        raise HTTPException(
            status_code=409, detail="A customer with that mobile number already exists."
        )
    return _view(customer)


@router.patch("/customers/{customer_id}/pivc", response_model=CustomerAdminView)
async def update_pivc(
    customer_id: str,
    req: PivcProfile,
    admin: User = Depends(get_current_admin),
) -> CustomerAdminView:
    """Set the declarations the verification call reads back to this customer.

    These come from the proposal form, not the policy PDF, so they cannot be
    extracted — an admin has to enter them before a verification call can run.
    """
    customer = await customers.update_pivc_profile(customer_id, req)
    if customer is None:
        raise HTTPException(status_code=404, detail="Customer not found.")
    return _view(customer)


@router.get("/customers", response_model=list[CustomerAdminView])
async def list_customers(
    q: str | None = None, admin: User = Depends(get_current_admin)
) -> list[CustomerAdminView]:
    return [_view(c) for c in await customers.list_customers(q)]


@router.get("/customers/{customer_id}", response_model=CustomerAdminView)
async def get_customer(
    customer_id: str, admin: User = Depends(get_current_admin)
) -> CustomerAdminView:
    customer = await customers.get_by_id(customer_id)
    if customer is None:
        raise HTTPException(status_code=404, detail="Customer not found.")
    return _view(customer)


@router.delete("/customers/{customer_id}")
async def delete_customer(
    customer_id: str, admin: User = Depends(get_current_admin)
) -> dict:
    ok = await customers.delete_customer(customer_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Customer not found.")
    return {"deleted": True}


@router.post("/customers/{customer_id}/policy-doc", response_model=CustomerAdminView)
async def upload_policy_doc(
    customer_id: str,
    file: UploadFile = File(...),
    admin: User = Depends(get_current_admin),
) -> CustomerAdminView:
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file.")
    if len(data) > _MAX_DOC_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File too large (max {settings.MAX_UPLOAD_MB} MB).",
        )
    doc = await customers.add_policy_doc(
        customer_id, file.filename or "document", file.content_type or "", data
    )
    if doc is None:
        raise HTTPException(status_code=404, detail="Customer not found.")
    customer = await customers.get_by_id(customer_id)
    return _view(customer)


@router.get("/customers/{customer_id}/policy-doc/{doc_id}")
async def download_policy_doc(
    customer_id: str, doc_id: str, admin: User = Depends(get_current_admin)
) -> Response:
    result = await customers.get_policy_doc(customer_id, doc_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Document not found.")
    meta, data = result
    return Response(
        content=data,
        media_type=meta.content_type,
        headers={"Content-Disposition": f'inline; filename="{meta.filename}"'},
    )


# --- Verification reports (all sessions, admin-wide) ---


@router.get("/reports", response_model=list[SessionSummary])
async def list_reports(admin: User = Depends(get_current_admin)) -> list[SessionSummary]:
    """Every KYC session/verification, newest first."""
    # with_assets so each row can show a selfie thumbnail / recording badge
    # without the table firing a detail request per session.
    return await sessions.list_all_sessions(with_assets=True)


@router.get("/reports/{transaction_id}", response_model=ReportMeta)
async def get_report(
    transaction_id: str, admin: User = Depends(get_current_admin)
) -> ReportMeta:
    session = await sessions.get_session_by_transaction_id(transaction_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    kinds = await reports.list_asset_kinds(transaction_id)
    fields = {k: (d.fields if d else None) for k, d in session.documents.items()}
    return ReportMeta(
        transaction_id=transaction_id,
        user_name=session.user_name,
        status=session.status.value,
        created_at=session.created_at,
        fields=fields,
        assets=kinds,
        transcript=session.transcript,
        policy_results=session.policy_results,
    )


# --- Guardrails (constrain the policy questions + answer grading) ---


@router.get("/guardrails", response_model=list[Guardrail])
async def list_guardrails(admin: User = Depends(get_current_admin)) -> list[Guardrail]:
    return await guardrails.list_guardrails()


@router.post("/guardrails", response_model=Guardrail)
async def create_guardrail(
    req: GuardrailCreate, admin: User = Depends(get_current_admin)
) -> Guardrail:
    return await guardrails.create_guardrail(req, created_by=admin.id)


@router.patch("/guardrails/{guardrail_id}", response_model=Guardrail)
async def update_guardrail(
    guardrail_id: str, req: GuardrailUpdate, admin: User = Depends(get_current_admin)
) -> Guardrail:
    g = await guardrails.update_guardrail(guardrail_id, req)
    if g is None:
        raise HTTPException(status_code=404, detail="Guardrail not found.")
    return g


@router.delete("/guardrails/{guardrail_id}")
async def delete_guardrail(
    guardrail_id: str, admin: User = Depends(get_current_admin)
) -> dict:
    ok = await guardrails.delete_guardrail(guardrail_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Guardrail not found.")
    return {"deleted": True}


@router.get("/reports/{transaction_id}/asset/{kind}")
async def get_report_asset(
    transaction_id: str, kind: str, admin: User = Depends(get_current_admin)
) -> Response:
    """Admin-scoped asset view (bypasses the owner check the public route uses)."""
    result = await reports.get_asset_with_type(transaction_id, kind)
    if result is None:
        raise HTTPException(status_code=404, detail="Asset not found.")
    data, content_type = result
    return Response(
        content=data,
        media_type=content_type,
        headers={"Cache-Control": "private, no-store"},
    )
