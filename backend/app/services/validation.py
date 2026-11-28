"""Format validation + masking for Indian ID numbers.

- PAN: `^[A-Z]{5}[0-9]{4}[A-Z]$`
- Aadhaar: 12 digits + Verhoeff checksum
- mask_aadhaar: returns "XXXX XXXX 1234" (only last 4 digits shown)

These catch OCR errors before the fields are shown to the user, and enforce the
"never return a full Aadhaar" privacy rule from §9 of the architecture document.
"""

import re

from app.models.analysis import AnalysisResult, DocumentType

PAN_REGEX = re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$")

# --- Verhoeff checksum tables (used by UIDAI to validate Aadhaar numbers) ---

# Multiplication table (d)
_VERHOEFF_D = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
    [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
    [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
    [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
    [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
    [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
    [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
    [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
    [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
]

# Permutation table (p)
_VERHOEFF_P = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
    [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
    [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
    [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
    [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
    [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
    [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
]


def _digits_only(value: str) -> str:
    return re.sub(r"\D", "", value or "")


def validate_pan(number: str | None) -> bool:
    if not number:
        return False
    return bool(PAN_REGEX.match(number.strip().upper()))


def verhoeff_check(number: str) -> bool:
    """Return True if `number` (a digit string) passes the Verhoeff checksum."""
    c = 0
    # Process digits right-to-left.
    for i, ch in enumerate(reversed(number)):
        c = _VERHOEFF_D[c][_VERHOEFF_P[i % 8][int(ch)]]
    return c == 0


def validate_aadhaar(number: str | None) -> bool:
    if not number:
        return False
    digits = _digits_only(number)
    if len(digits) != 12:
        return False
    # First digit of a valid Aadhaar is never 0 or 1.
    if digits[0] in ("0", "1"):
        return False
    return verhoeff_check(digits)


def mask_aadhaar(number: str | None) -> str | None:
    """Return "XXXX XXXX 1234" showing only the last 4 digits."""
    if not number:
        return number
    digits = _digits_only(number)
    if len(digits) < 4:
        return "XXXX XXXX XXXX"
    return f"XXXX XXXX {digits[-4:]}"


def apply_validation(
    result: AnalysisResult, document_type: DocumentType
) -> AnalysisResult:
    """Validate the extracted number and mask Aadhaar.

    If the format/checksum is invalid, flag it by marking the result unreadable
    with a clear `reason` so the state machine can re-prompt for a re-capture.
    Aadhaar numbers are masked in place so a full Aadhaar never leaves the server.
    """
    if result.fields is None or not result.fields.number:
        # Nothing extracted (e.g. unreadable image) — leave the result untouched.
        return result

    number = result.fields.number.strip()

    if document_type == DocumentType.pan:
        normalized = number.upper()
        result.fields.number = normalized
        if not validate_pan(normalized):
            result.readable = False
            result.reason = "invalid_pan_format"
    elif document_type == DocumentType.aadhaar:
        if not validate_aadhaar(number):
            result.readable = False
            result.reason = "invalid_aadhaar_checksum"
        # Always mask, whether valid or not — never return a full Aadhaar.
        result.fields.number = mask_aadhaar(number)

    return result
