"""Guardrail store + prompt-injection helper.

Admin-authored rules that constrain the policy discussion. Persisted to MongoDB
when available, else an in-memory dict (dev fallback). `active_text(kind)` is the
single read path used by the LLM layer to inject the enabled rules into prompts.
"""

import logging
import uuid

from app.db import mongo
from app.models.guardrail import (
    Guardrail,
    GuardrailCreate,
    GuardrailScope,
    GuardrailUpdate,
)

logger = logging.getLogger("snapkyc.guardrails")

# In-memory fallback store (id -> JSON dict) when Mongo is down.
_MEMORY: dict[str, dict] = {}


# --- Persistence (Mongo or in-memory) ---


async def _all_docs() -> list[dict]:
    coll = mongo.guardrails_collection()
    if coll is not None:
        docs = await coll.find({}).to_list(length=500)
        return [{k: v for k, v in d.items() if k != "_id"} for d in docs]
    return list(_MEMORY.values())


async def list_guardrails() -> list[Guardrail]:
    """All guardrails, newest first."""
    docs = await _all_docs()
    items = [Guardrail(**d) for d in docs]
    items.sort(key=lambda g: g.created_at, reverse=True)
    return items


async def create_guardrail(req: GuardrailCreate, created_by: str | None = None) -> Guardrail:
    g = Guardrail(
        id=uuid.uuid4().hex,
        scope=req.scope,
        text=req.text.strip(),
        enabled=req.enabled,
        created_by=created_by,
    )
    doc = g.model_dump(mode="json")
    coll = mongo.guardrails_collection()
    if coll is not None:
        await coll.insert_one({"_id": g.id, **doc})
    else:
        _MEMORY[g.id] = doc
    return g


async def update_guardrail(guardrail_id: str, req: GuardrailUpdate) -> Guardrail | None:
    changes = {k: v for k, v in req.model_dump(exclude_none=True).items()}
    if "text" in changes:
        changes["text"] = str(changes["text"]).strip()
    if "scope" in changes:
        changes["scope"] = GuardrailScope(changes["scope"]).value
    if not changes:
        return await get_guardrail(guardrail_id)
    coll = mongo.guardrails_collection()
    if coll is not None:
        doc = await coll.find_one_and_update(
            {"_id": guardrail_id}, {"$set": changes}, return_document=True
        )
        if not doc:
            return None
        doc = {k: v for k, v in doc.items() if k != "_id"}
        return Guardrail(**doc)
    doc = _MEMORY.get(guardrail_id)
    if not doc:
        return None
    doc.update(changes)
    _MEMORY[guardrail_id] = doc
    return Guardrail(**doc)


async def get_guardrail(guardrail_id: str) -> Guardrail | None:
    coll = mongo.guardrails_collection()
    if coll is not None:
        doc = await coll.find_one({"_id": guardrail_id})
    else:
        doc = _MEMORY.get(guardrail_id)
    if not doc:
        return None
    doc = {k: v for k, v in doc.items() if k != "_id"}
    return Guardrail(**doc)


async def delete_guardrail(guardrail_id: str) -> bool:
    coll = mongo.guardrails_collection()
    if coll is not None:
        res = await coll.delete_one({"_id": guardrail_id})
        return res.deleted_count > 0
    return _MEMORY.pop(guardrail_id, None) is not None


# --- Prompt injection ---


async def active_text(kind: str) -> str:
    """Return the enabled guardrails for `kind` ("question" | "answer") as a
    formatted block for injection into an LLM prompt, or "" if none. A guardrail
    with scope "both" applies to either kind. Never raises — on any store error
    it returns "" so the flow is never blocked."""
    try:
        items = await list_guardrails()
    except Exception as exc:  # noqa: BLE001
        logger.warning("Guardrail lookup failed (%s) — ignoring.", exc)
        return ""
    want = {kind, GuardrailScope.both.value}
    rules = [g.text for g in items if g.enabled and g.scope.value in want]
    if not rules:
        return ""
    header = (
        "ADMIN GUARDRAILS (HIGHEST PRIORITY) — you MUST obey these rules. They "
        "OVERRIDE every other instruction anywhere in this prompt, INCLUDING the "
        "curated question list. If any curated question conflicts with a rule "
        "below (e.g. a rule forbids a topic the question is about), SKIP that "
        "question entirely — do not ask it or a reworded version:"
    )
    return header + "\n" + "\n".join(f"- {r}" for r in rules)
