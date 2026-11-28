"""KYC analysis endpoints (document vision, chat, policy questions/grading)."""

import asyncio
import logging

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.config import settings
from app.models.analysis import AnalysisResult, AnalyzeRequest, DocumentType
from app.services.openai_service import (
    analyze_document,
    converse,
    grade_policy_answers,
    match_faces,
)
from app.services import customers, sample_docs
from app.services.ratelimit import check_and_increment
from app.services.validation import apply_validation

logger = logging.getLogger("snapkyc.analysis")

router = APIRouter(prefix="/api/kyc", tags=["analysis"])


@router.post("/analyze", response_model=AnalysisResult)
async def analyze(req: AnalyzeRequest) -> AnalysisResult:
    """Run the vision analysis, then format-validate + mask the extracted number.

    Rate-limited per session (when session_id is supplied) to cap OpenAI cost.
    The Aadhaar number is masked here so a full Aadhaar never leaves the server.
    """
    if req.session_id:
        allowed, count = await check_and_increment(req.session_id)
        if not allowed:
            raise HTTPException(
                status_code=429,
                detail=(
                    f"Analysis limit reached for this session "
                    f"({count - 1}/{settings.ANALYZE_RATE_LIMIT}). "
                    "Please restart or contact support."
                ),
            )

    result = await analyze_document(req.image_base64, req.document_type)
    result = apply_validation(result, req.document_type)
    return result


class FaceMatchRequest(BaseModel):
    selfie_base64: str = Field(min_length=1)
    document_base64: str = Field(min_length=1)
    document_type: DocumentType


@router.post("/face-match")
async def face_match(req: FaceMatchRequest) -> dict:
    """Verify the live selfie is the same person as the ID portrait on a card."""
    label = (
        "Indian PAN card"
        if req.document_type == DocumentType.pan
        else "Indian Aadhaar card"
    )
    return await match_faces(req.selfie_base64, req.document_base64, label)


@router.get("/policy-questions")
async def policy_questions(
    doc_id: str | None = None,
    name: str | None = None,
    language: str | None = None,
) -> dict:
    """Return the curated, document-grounded questions for the selected policy
    (or the customer's onboarded doc), in the requested language. The app asks
    these VERBATIM so every question comes from the actual PDF."""
    brief = None
    if doc_id:
        brief = await sample_docs.get_brief(doc_id, language)
    if (not brief or not brief.get("questions")) and name:
        customer = await customers.get_by_name(name)
        if customer is not None:
            brief = await customers.get_policy_brief(customer, language)
    brief = brief or {"summary": "", "questions": []}
    return {"summary": brief.get("summary", ""), "questions": brief.get("questions", [])}


class PolicyGradeRequest(BaseModel):
    doc_id: str | None = Field(default=None, max_length=200)
    name: str | None = Field(default=None, max_length=120)
    qa: list[dict] = Field(default_factory=list)  # [{question, answer}]
    language: str | None = Field(default=None, max_length=10)


@router.post("/policy-grade")
async def policy_grade(req: PolicyGradeRequest) -> dict:
    """Grade the customer's policy answers against the selected document.

    Also passes the raw policy TEXT so grading can verify values that aren't in
    the structured facts, and match them ignoring formatting (e.g. a policy
    number written with or without hyphens).
    """
    brief = None
    policy_text = ""
    if req.doc_id:
        brief = await sample_docs.get_brief(req.doc_id, req.language)
        policy_text = sample_docs.read_text(req.doc_id)
    if (not brief or not brief.get("facts")) and req.name:
        customer = await customers.get_by_name(req.name)
        if customer is not None:
            brief = await customers.get_policy_brief(customer, req.language)
            policy_text = await customers.get_policy_text(customer)
    brief = brief or {"summary": "", "facts": {}}
    results = await grade_policy_answers(
        brief.get("summary", ""),
        brief.get("facts", {}),
        req.qa,
        req.language,
        policy_text,
    )
    return {"results": results}


@router.get("/customer-lookup")
async def customer_lookup(name: str) -> dict:
    """Public lookup at the start of KYC (by name). Returns ONLY the first name
    and whether a policy exists — the rest of the record stays server-side."""
    customer = await customers.get_by_name(name)
    if customer is None:
        return {"found": False}
    # Pre-warm the (LLM-built) policy brief in the background so the discussion
    # starts instantly after the documents are captured.
    if customer.policy_docs:
        asyncio.create_task(customers.get_policy_brief(customer))
    return {
        "found": True,
        "first_name": customer.first_name,
        "has_policy": bool(customer.policy_docs),
    }


class ChatTurn(BaseModel):
    role: str  # "avatar" | "user"
    text: str


class ChatRequest(BaseModel):
    current_step: str = Field(default="greeting", max_length=40)
    user_context: dict = Field(default_factory=dict)
    history: list[ChatTurn] = Field(default_factory=list)
    user_message: str | None = Field(default=None, max_length=1000)
    # If provided, the customer's full details (and, for the policy step, the
    # extracted policy text) are loaded SERVER-SIDE and merged into the context
    # — so the LLM can personalize without the browser ever holding the PII.
    customer_name: str | None = Field(default=None, max_length=120)
    # The sample policy PDF the user selected at the start (backend/app/docs).
    # When set, the policy discussion is built from THIS document.
    doc_id: str | None = Field(default=None, max_length=200)
    # Session language ("hi" | "en"). Falls back to server ASSISTANT_LANGUAGE.
    language: str | None = Field(default=None, max_length=10)


@router.post("/chat")
async def chat(req: ChatRequest) -> dict:
    """Generate the avatar's next spoken line from user context + dialogue.

    Returns {"speech", "done"}. The KYC flow is still driven by the app's state
    machine — this only produces language (and, for the policy step, questions).
    """
    context = dict(req.user_context or {})
    customer = None
    if req.customer_name:
        customer = await customers.get_by_name(req.customer_name)
        if customer is not None:
            # Server-side record is authoritative; the browser never sees this.
            context.update(
                {
                    "name": customer.name,
                    "first_name": customer.first_name,
                    "email": customer.email,
                    "dob": customer.dob,
                    "address": customer.address,
                }
            )
    if req.current_step in ("policy_discussion", "policy_qa"):
        # A selected sample PDF takes priority; else the customer's onboarded doc.
        brief = None
        if req.doc_id:
            brief = await sample_docs.get_brief(req.doc_id, req.language)
        if (not brief or not brief.get("questions")) and customer is not None:
            brief = await customers.get_policy_brief(customer, req.language)
        if brief:
            context["policy_summary"] = brief.get("summary")
            context["policy_facts"] = brief.get("facts")
            context["policy_questions"] = brief.get("questions")
    history = [t.model_dump() for t in req.history]
    return await converse(
        context, req.current_step, history, req.user_message, req.language
    )
