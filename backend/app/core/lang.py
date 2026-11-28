"""Language normalisation shared across the conversational + TTS layers.

The frontend sends a short code ("hi" / "en"); config defaults use BCP-47-ish
tags ("hi-IN" / "en-IN"). These helpers collapse either form to a canonical
short code and derive the display name / locale tag used in prompts and SSML.
"""

from app.config import settings


def norm_lang(code: str | None) -> str:
    """Collapse any accepted form to "hi" or "en". Falls back to the server's
    configured ASSISTANT_LANGUAGE when `code` is empty/None."""
    raw = str(code or "").strip().lower()
    if not raw:
        raw = (settings.ASSISTANT_LANGUAGE or "en").lower()
    return "hi" if raw.startswith("hi") else "en"


def lang_name(code: str | None) -> str:
    """Human-readable language name for prompt injection."""
    return "Hindi" if norm_lang(code) == "hi" else "English"


def bcp47(code: str | None) -> str:
    """Locale tag for SSML xml:lang / provider language codes."""
    return "hi-IN" if norm_lang(code) == "hi" else "en-IN"
