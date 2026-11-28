"""Builds the render context for the Pre-Issuance Verification Call.

The script in `app/prompts/pivc_script.py` is pure content with `{placeholders}`.
This module is the only place that knows where each value comes from:

  1. the customer's PivcProfile (declarations captured by the admin console), then
  2. the policy brief's extracted facts, as a fallback for the few values a
     policy document does carry (premium, maturity, product name).

A value that resolves from neither is simply absent, and `pivc_available()`
reports which ones — the caller then falls back to the existing policy-brief
quiz rather than starting a call it cannot finish. We never invent a declared
value: reading a made-up income back to a customer would be worse than not
asking at all.
"""

from __future__ import annotations

from datetime import datetime

from app.models.customer import Customer
from app.prompts.pivc_script import (
    PRODUCT_QUESTIONS,
    VERIFICATION_QUESTIONS,
    greeting_for_hour,
)

# Values the call cannot proceed without. The product declarations can degrade
# (a question whose data is missing is dropped), but without these there is no
# greeting and no identity check.
_ESSENTIAL = ("customer_name", "product_name")


def forms_of_address(gender: str | None) -> tuple[str, str]:
    """("Sir", "Mr.") / ("Ma'am", "Mrs.") / ("", "") when gender is unknown.

    Deliberately returns empties rather than defaulting: guessing gender from a
    name would misgender real customers on a recorded compliance call. The
    script tolerates the blanks (see `render`, which squeezes the spacing).
    """
    g = str(gender or "").strip().lower()
    if g.startswith("m"):
        return "Sir", "Mr."
    if g.startswith("f"):
        return "Ma'am", "Mrs."
    return "", ""


def _facts_fallback(facts: dict, *keys: str) -> str | None:
    """First non-empty value among `keys` in the policy brief facts."""
    for k in keys:
        v = (facts or {}).get(k)
        if v is None:
            continue
        text = str(v).strip()
        if text and text.lower() not in ("null", "none", "not specified"):
            return text
    return None


def build_context(
    customer: Customer | None,
    brief: dict | None,
    *,
    agent_name: str,
    insurer_name: str,
    customer_name: str,
    now: datetime | None = None,
) -> dict:
    """Assemble every placeholder the PIVC script can ask for.

    `customer_name` is what the caller typed at the start screen; it is used
    when there is no onboarded record, so the call still addresses the right
    person (the policy document names its own holder, who may be someone else).
    """
    profile = getattr(customer, "pivc", None)
    facts = (brief or {}).get("facts") or {}
    hour = (now or datetime.now()).hour
    honorific, title = forms_of_address(getattr(profile, "gender", None))

    def declared(attr: str) -> str | None:
        value = getattr(profile, attr, None) if profile else None
        text = str(value).strip() if value is not None else ""
        return text or None

    # Surname reads better after a title ("Mr. Sharma"); fall back to the whole
    # name when there is only one word.
    full_name = (getattr(customer, "name", "") or customer_name or "").strip()
    surname = full_name.split()[-1] if len(full_name.split()) > 1 else full_name

    context = {
        "time_of_day": greeting_for_hour(hour),
        "honorific": honorific,
        "title": title,
        "agent_name": agent_name,
        "insurer_name": insurer_name,
        "customer_name": surname or customer_name,
        "product_name": declared("product_name")
        or _facts_fallback(facts, "plan_name", "product_name"),
        "annual_income": declared("annual_income"),
        "annual_premium": declared("annual_premium")
        or _facts_fallback(facts, "premium_amount"),
        "premium_term_years": declared("premium_term_years"),
        "maturity_years": declared("maturity_years")
        or _facts_fallback(facts, "maturity"),
        "occupation": declared("occupation"),
        # Step 2 expected answers. Never spoken — only used to judge a reply.
        "dob": (getattr(customer, "dob", None) or "").strip() or None,
        "nominee": declared("nominee_name"),
        "father_or_spouse_name": " or ".join(
            v for v in (declared("father_name"), declared("spouse_name")) if v
        )
        or None,
    }
    return {k: v for k, v in context.items() if v is not None}


def answerable_verification_questions(context: dict) -> list:
    """Identity questions we hold an expected answer for.

    A question with no expected answer cannot be judged, so asking it would be
    theatre — it is dropped rather than asked and auto-passed.
    """
    return [q for q in VERIFICATION_QUESTIONS if context.get(q.checks)]


def answerable_product_questions(context: dict) -> list:
    """Product declarations whose every placeholder has a value.

    Declarations with no placeholders (e.g. "this is not a Fixed Deposit") are
    always included — they are statements of fact about the product, not
    customer data.
    """
    return [
        q for q in PRODUCT_QUESTIONS if all(context.get(f) for f in q.fields)
    ]


def pivc_available(context: dict) -> tuple[bool, list[str]]:
    """Can this call run as a PIVC? Returns (ok, reasons it cannot).

    Requires the essentials, at least two answerable identity questions (the
    script clears on two), and at least one product declaration.
    """
    reasons: list[str] = []
    for key in _ESSENTIAL:
        if not context.get(key):
            reasons.append(f"missing {key}")

    verifications = answerable_verification_questions(context)
    if len(verifications) < 2:
        reasons.append(
            f"only {len(verifications)} identity question(s) have an expected "
            "answer; the script needs 2 to clear"
        )

    products = answerable_product_questions(context)
    if not products:
        reasons.append("no product declaration has complete data")

    return (not reasons), reasons
