"""GET /api/kyc/pivc/script - the scripted lines the browser drives.

Steps 1 and 2's opening lines are spoken verbatim by the app (not improvised by
the model), so the browser needs the text. It is rendered HERE rather than
duplicated in the frontend: the script is compliance copy and must have exactly
one source, `app/prompts/pivc_script.py`.

The response also reports whether a PIVC can run at all for this customer, and
why not, so the frontend can fall back to the existing policy-brief flow instead
of starting a call it cannot finish.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter
from pydantic import BaseModel, Field

from app.config import settings

from app.prompts.builders import MissingScriptField, render
from app.prompts.pivc_script import (
    STEP_01,
    STEP_01_DILIGENCE,
    STEP_02,
    STEP_03_PHOTO,
    STEP_04,
    STEP_05_CLOSE,
    STEP_05_OTP,
)
from app.services import customers, pivc, sample_docs

logger = logging.getLogger("snapkyc.pivc")

router = APIRouter(prefix="/api/kyc/pivc", tags=["pivc"])

# Shown as the calling agent. The avatar's own display name is passed in by the
# browser so the voice and the script agree on who is speaking.
DEFAULT_INSURER = "Axis Max Life Insurance"


@router.get("/script")
async def pivc_script(
    name: str = "",
    doc_id: str | None = None,
    agent_name: str = "",
    language: str | None = None,
) -> dict:
    """Render the spoken lines for steps 1-2, plus a readiness verdict."""
    customer = await customers.get_by_name(name) if name else None

    brief = None
    if doc_id:
        brief = await sample_docs.get_brief(doc_id, language)
    if (not brief or not brief.get("facts")) and customer is not None:
        brief = await customers.get_policy_brief(customer, language)

    context = pivc.build_context(
        customer,
        brief,
        agent_name=agent_name or "your verification assistant",
        insurer_name=DEFAULT_INSURER,
        customer_name=name,
    )
    available, reasons = pivc.pivc_available(context)

    lines: dict[str, str] = {}
    if available:
        try:
            # Keyed by step so the frontend speaks them at the right moment
            # rather than relying on list position.
            lines = {
                "greeting": render(STEP_01, context),
                "diligence": render(STEP_01_DILIGENCE, context),
                "verification_intro": render(STEP_02, context),
                "photo": render(STEP_03_PHOTO, context),
                "next_steps": render(STEP_04, context),
                "otp": render(STEP_05_OTP, context),
                "close": render(STEP_05_CLOSE, context),
            }
        except MissingScriptField as exc:
            # Should be unreachable (pivc_available checks the same values), but
            # a half-rendered greeting must never reach a customer.
            logger.error("PIVC script render failed despite passing checks: %s", exc)
            available, reasons, lines = False, [str(exc)], {}

    if available:
        logger.info(
            "PIVC ready for %s: %d identity question(s), %d product declaration(s)",
            name or "(anonymous)",
            len(pivc.answerable_verification_questions(context)),
            len(pivc.answerable_product_questions(context)),
        )
    else:
        logger.info(
            "PIVC not available for %s (%s) - falling back to the policy-brief flow",
            name or "(anonymous)",
            "; ".join(reasons),
        )

    return {"available": available, "reasons": reasons, "lines": lines}


class OtpRequest(BaseModel):
    otp: str = Field(min_length=1, max_length=12)


@router.post("/verify-otp")
async def verify_otp(req: OtpRequest) -> dict:
    """Check the verification-call OTP.

    DEMO ONLY: compares against the fixed settings.PIVC_DEMO_OTP. There is no
    per-session code, no expiry, no attempt limit and nothing is sent to the
    customer's phone - so this proves the flow works, not the customer's
    identity. Swap in a real one-time-code service before production.
    """
    supplied = (req.otp or "").strip()
    ok = bool(supplied) and supplied == settings.PIVC_DEMO_OTP.strip()
    logger.info("PIVC OTP check: %s", "accepted" if ok else "rejected")
    return {"verified": ok, "demo": True}
