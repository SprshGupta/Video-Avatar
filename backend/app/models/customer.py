"""Customer directory models — people the super-admin onboards ahead of KYC.

A customer is identified by mobile number. When someone starts a KYC session
they enter their mobile; we look up this record to personalize the flow.
"""

import re
from datetime import datetime, timezone

from pydantic import BaseModel, Field


def _now() -> datetime:
    return datetime.now(timezone.utc)


def normalize_mobile(mobile: str) -> str:
    """Keep digits only; drop a leading country code so lookups are forgiving.
    e.g. '+91 98765 43210' and '098765 43210' both normalize to '9876543210'."""
    digits = re.sub(r"\D", "", mobile or "")
    if len(digits) > 10:
        digits = digits[-10:]  # last 10 digits (India mobile)
    return digits


class PolicyDoc(BaseModel):
    id: str
    filename: str
    content_type: str
    size: int = 0
    uploaded_at: datetime = Field(default_factory=_now)


class PivcProfile(BaseModel):
    """Declared policy data read back to the customer on the verification call.

    These are the values the PIVC script confirms (Step 2 identity checks and the
    Step 3 product declarations). They are declarations from the proposal form,
    not extracted from the policy PDF, so they live on the customer record and
    are filled by the admin console.

    Everything is optional and stored as a display string: the script reads them
    aloud verbatim, so "Rs. 1,00,897" must survive exactly as entered rather than
    be re-formatted from a number.
    """

    # Drives the forms of address ("Sir"/"Ma'am", "Mr."/"Mrs."). Left unset when
    # unknown - the script then omits the title rather than guessing.
    gender: str | None = None

    # Step 2 - identity verification
    nominee_name: str | None = None
    father_name: str | None = None
    spouse_name: str | None = None

    # Step 3 - product declarations
    product_name: str | None = None
    annual_income: str | None = None
    annual_premium: str | None = None
    premium_term_years: str | None = None
    maturity_years: str | None = None
    occupation: str | None = None


class Customer(BaseModel):
    """Internal customer record (stored in Mongo / memory)."""

    id: str
    name: str
    mobile: str  # normalized (digits only)
    email: str | None = None
    dob: str | None = None
    address: str | None = None
    policy_docs: list[PolicyDoc] = []
    # Declared values the verification call reads back (see PivcProfile).
    pivc: PivcProfile = Field(default_factory=PivcProfile)
    created_by: str | None = None  # admin id
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)

    @property
    def first_name(self) -> str:
        return self.name.strip().split()[0] if self.name.strip() else ""


class CustomerCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    mobile: str = Field(min_length=6, max_length=20)
    email: str | None = Field(default=None, max_length=200)
    dob: str | None = Field(default=None, max_length=40)
    address: str | None = Field(default=None, max_length=500)
    pivc: PivcProfile | None = None


class CustomerAdminView(BaseModel):
    """Full record returned to the admin dashboard."""

    id: str
    name: str
    mobile: str
    email: str | None = None
    dob: str | None = None
    address: str | None = None
    policy_docs: list[PolicyDoc] = []
    # Declared values the verification call reads back. Always present (empty
    # fields simply mean the call cannot run yet), so the admin form can render
    # without a separate fetch.
    pivc: PivcProfile = Field(default_factory=PivcProfile)
    created_at: datetime
