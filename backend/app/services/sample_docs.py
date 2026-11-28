"""Sample policy documents bundled in backend/app/docs.

The user picks one at the start of a session; the avatar's policy discussion is
built from the selected PDF. Text extraction and the LLM brief are cached.
"""

import logging
from pathlib import Path

logger = logging.getLogger("snapkyc.sample_docs")

DOCS_DIR = Path(__file__).resolve().parent.parent / "docs"

_TEXT_CACHE: dict[str, str] = {}
_BRIEF_CACHE: dict[str, dict] = {}


def _pretty(filename: str) -> str:
    stem = filename[:-4] if filename.lower().endswith(".pdf") else filename
    return stem.replace("_", " ").replace("&", "and").strip()


def list_docs() -> list[dict]:
    """List the bundled PDF documents (id = filename)."""
    if not DOCS_DIR.exists():
        return []
    items = []
    for p in sorted(DOCS_DIR.glob("*.pdf")):
        items.append({"id": p.name, "name": _pretty(p.name), "size": p.stat().st_size})
    return items


def resolve(doc_id: str) -> Path | None:
    """Safely map a doc id to a file path inside DOCS_DIR (no traversal)."""
    if not doc_id or "/" in doc_id or "\\" in doc_id or ".." in doc_id:
        return None
    p = (DOCS_DIR / doc_id).resolve()
    if not str(p).startswith(str(DOCS_DIR.resolve())) or not p.exists():
        return None
    if p.suffix.lower() != ".pdf":
        return None
    return p


def read_text(doc_id: str, max_chars: int = 14000) -> str:
    """Extract text from the selected PDF (cached)."""
    if doc_id in _TEXT_CACHE:
        return _TEXT_CACHE[doc_id]
    path = resolve(doc_id)
    if path is None:
        return ""
    try:
        from pypdf import PdfReader

        reader = PdfReader(str(path))
        text = "\n".join((pg.extract_text() or "") for pg in reader.pages).strip()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to read sample doc %s: %s", doc_id, exc)
        text = ""
    text = text[:max_chars]
    _TEXT_CACHE[doc_id] = text
    return text


async def get_brief(doc_id: str, language: str | None = None) -> dict:
    """Structured policy brief for the selected PDF (cached per doc + language)."""
    from app.core.lang import norm_lang

    lang = norm_lang(language)
    key = f"{doc_id}:{lang}"
    empty = {"summary": "", "facts": {}, "questions": []}
    if key in _BRIEF_CACHE:
        return _BRIEF_CACHE[key]
    text = read_text(doc_id)
    if not text:
        return empty
    from app.services.openai_service import build_policy_brief

    brief = await build_policy_brief(text, lang)
    _BRIEF_CACHE[key] = brief
    return brief
