"""Pydantic contract for document analysis (the piece that makes the flow robust).

This mirrors §12b of the architecture document.
"""

from enum import Enum

from pydantic import BaseModel, Field


class DocumentType(str, Enum):
    pan = "pan"
    aadhaar = "aadhaar"


class IssueType(str, Enum):
    blurry = "blurry"
    glare = "glare"
    partial = "partial"
    too_far = "too_far"
    wrong_document = "wrong_document"
    # Presentation-attack signal: the "document" looks like a photo of a screen
    # or a photocopy rather than a physical card (software liveness, §9.7).
    spoof_suspected = "spoof_suspected"


class Authenticity(str, Enum):
    physical = "physical"
    screen = "screen"
    photocopy = "photocopy"
    unknown = "unknown"


class ExtractedFields(BaseModel):
    document_type: str | None = None
    name: str | None = None
    number: str | None = None  # masked before persistence / response for Aadhaar
    dob: str | None = None


class AnalysisResult(BaseModel):
    readable: bool
    issues: list[IssueType] = Field(default_factory=list)
    reason: str | None = None
    fields: ExtractedFields | None = None
    # Software liveness assessment (presentation-attack detection).
    authenticity: Authenticity | None = None
    # Normalized [x0, y0, x1, y1] of the ID number in the image (used to redact
    # the Aadhaar number before persisting the image). null if not located.
    number_bbox: list[float] | None = None


class AnalyzeRequest(BaseModel):
    """Request body for POST /api/kyc/analyze."""

    # Either a raw base64 string or a full data URL (data:image/jpeg;base64,...).
    image_base64: str
    document_type: DocumentType
    # Optional: when present, /analyze is rate-limited per session.
    session_id: str | None = None
