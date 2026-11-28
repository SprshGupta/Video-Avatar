"""Customer directory store + policy-document storage.

Persists to MongoDB when available, else an in-memory dict (dev fallback),
mirroring the auth/session services. Policy documents are encrypted at rest
(AES-GCM, reusing the report crypto) and written via the storage backend.
"""

import base64
import io
import logging
import uuid

from app.db import mongo
from app.models.customer import (
    Customer,
    CustomerCreate,
    PolicyDoc,
    normalize_mobile,
    _now,
)
from app.services import crypto
from app.services.storage import get_storage

logger = logging.getLogger("snapkyc.customers")

# In-memory fallback: id -> customer dict.
_MEM: dict[str, dict] = {}

# Cache of extracted policy text: customer_id -> (doc_count, text). Extraction
# (PDF parse / vision OCR) is expensive, so we do it once per document set.
_POLICY_TEXT_CACHE: dict[str, tuple[int, str]] = {}
# Cache of the structured policy brief (summary + facts + questions) built by
# the LLM: customer_id -> (doc_count, brief).
_POLICY_BRIEF_CACHE: dict[str, tuple[int, dict]] = {}


def _collection():
    coll = mongo.sessions_collection()
    return coll.database["customers"] if coll is not None else None


def _doc_to_customer(doc: dict) -> Customer:
    return Customer(**{k: v for k, v in doc.items() if k != "_id"})


async def get_by_mobile(mobile: str) -> Customer | None:
    key = normalize_mobile(mobile)
    if not key:
        return None
    coll = _collection()
    if coll is not None:
        doc = await coll.find_one({"mobile": key})
    else:
        doc = next((d for d in _MEM.values() if d.get("mobile") == key), None)
    return _doc_to_customer(doc) if doc else None


async def get_by_id(customer_id: str) -> Customer | None:
    coll = _collection()
    if coll is not None:
        doc = await coll.find_one({"_id": customer_id})
    else:
        doc = _MEM.get(customer_id)
    return _doc_to_customer(doc) if doc else None


async def get_by_name(name: str) -> Customer | None:
    """Match a customer by what they type at the start (case-insensitive).

    Tries, in priority order: exact full name, first-name match (the entered
    text equals the customer's first name), then a name prefix match. This lets
    someone enter just their first name and still be found.
    """
    key = (name or "").strip().lower()
    if not key:
        return None
    coll = _collection()
    if coll is not None:
        docs = [d async for d in coll.find({})]
    else:
        docs = list(_MEM.values())

    exact = first_name = prefix = None
    for d in docs:
        full = str(d.get("name", "")).strip().lower()
        if not full:
            continue
        first = full.split()[0]
        if full == key and exact is None:
            exact = d
        elif first == key and first_name is None:
            first_name = d
        elif (full.startswith(key) or key.startswith(first)) and prefix is None:
            prefix = d
    match = exact or first_name or prefix
    return _doc_to_customer(match) if match else None


async def _save(customer: Customer) -> None:
    doc = customer.model_dump(mode="json")
    coll = _collection()
    if coll is not None:
        await coll.replace_one(
            {"_id": customer.id}, {"_id": customer.id, **doc}, upsert=True
        )
    else:
        _MEM[customer.id] = {"_id": customer.id, **doc}


async def create_customer(
    data: CustomerCreate, created_by: str | None
) -> Customer | None:
    """Create a customer. Returns None if the mobile is already onboarded."""
    if await get_by_mobile(data.mobile) is not None:
        return None
    customer = Customer(
        id=uuid.uuid4().hex,
        name=data.name.strip(),
        mobile=normalize_mobile(data.mobile),
        email=(data.email or "").strip() or None,
        dob=(data.dob or "").strip() or None,
        address=(data.address or "").strip() or None,
        created_by=created_by,
    )
    await _save(customer)
    return customer


async def list_customers(query: str | None = None) -> list[Customer]:
    coll = _collection()
    docs: list[dict] = []
    if coll is not None:
        cursor = coll.find({}).sort("created_at", -1)
        docs = [d async for d in cursor]
    else:
        docs = sorted(_MEM.values(), key=lambda d: d.get("created_at", ""), reverse=True)
    customers = [_doc_to_customer(d) for d in docs]
    if query:
        q = query.strip().lower()
        qd = normalize_mobile(query)
        customers = [
            c
            for c in customers
            if q in c.name.lower()
            or (qd and qd in c.mobile)
            or (c.email and q in c.email.lower())
        ]
    return customers


async def delete_customer(customer_id: str) -> bool:
    customer = await get_by_id(customer_id)
    if customer is None:
        return False
    # Remove stored policy-doc blobs.
    store = get_storage()
    for d in customer.policy_docs:
        store.delete(f"customers/{customer_id}/{d.id}")
    coll = _collection()
    if coll is not None:
        await coll.delete_one({"_id": customer_id})
    else:
        _MEM.pop(customer_id, None)
    return True


async def update_pivc_profile(customer_id: str, profile) -> "Customer | None":
    """Replace the customer's verification-call declarations.

    A full replace rather than a merge: the admin form always submits every
    field, so a merge would make clearing a value impossible.
    """
    customer = await get_by_id(customer_id)
    if customer is None:
        return None
    customer.pivc = profile
    customer.updated_at = _now()
    await _save(customer)
    logger.info(
        "PIVC profile updated for customer %s (%s)", customer_id, customer.name
    )
    return customer


# --- Policy documents (encrypted at rest) ---


async def add_policy_doc(
    customer_id: str, filename: str, content_type: str, data: bytes
) -> PolicyDoc | None:
    customer = await get_by_id(customer_id)
    if customer is None:
        return None
    doc = PolicyDoc(
        id=uuid.uuid4().hex,
        filename=filename,
        content_type=content_type or "application/octet-stream",
        size=len(data),
    )
    get_storage().put(f"customers/{customer_id}/{doc.id}", crypto.encrypt(data))
    customer.policy_docs.append(doc)
    customer.updated_at = _now()
    await _save(customer)
    return doc


async def get_policy_doc(customer_id: str, doc_id: str) -> tuple[PolicyDoc, bytes] | None:
    customer = await get_by_id(customer_id)
    if customer is None:
        return None
    meta = next((d for d in customer.policy_docs if d.id == doc_id), None)
    if meta is None:
        return None
    blob = get_storage().get(f"customers/{customer_id}/{doc_id}")
    if blob is None:
        return None
    return meta, crypto.decrypt(blob)


# Pages OCR'd from a scanned PDF. Capped because each page costs a vision call.
_MAX_OCR_PAGES = 4


async def _ocr_pdf_pages(reader) -> str:
    """OCR a scanned PDF by reading the page images embedded inside it.

    pypdf can hand back the images a PDF already contains, so this needs no PDF
    renderer and no system packages — enough for the one-scan-per-page layout
    scanned policy documents almost always use.
    """
    from app.services.openai_service import ocr_image

    parts: list[str] = []
    attempted = 0  # pages we actually sent to OCR, to tell "no images" apart
    for page in reader.pages[:_MAX_OCR_PAGES]:
        try:
            images = list(page.images)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not list images on a scanned PDF page: %s", exc)
            continue
        if not images:
            continue
        # The page scan itself is the largest embedded image.
        biggest = max(images, key=lambda im: len(im.data or b""))
        if not biggest.data:
            continue
        attempted += 1
        text = await ocr_image(base64.b64encode(biggest.data).decode("ascii"))
        if text:
            parts.append(text)
    if parts:
        logger.info("OCR'd %d scanned PDF page(s) for the policy brief.", len(parts))
    elif attempted:
        # Images WERE found and OCR still produced nothing, so the PDF is not the
        # problem - the model call is. Saying "no page images" here sent us
        # looking at the document when the cause was the content filter.
        logger.error(
            "OCR returned nothing for %d scanned PDF page image(s). The document "
            "is fine; the model call failed - see the preceding 'Policy-doc OCR' "
            "line for the reason.",
            attempted,
        )
    else:
        logger.warning(
            "Scanned PDF contained no embedded page images to OCR - it may use "
            "vector or CCITT content this path cannot reach."
        )
    return "\n".join(parts).strip()


async def _extract_text(meta: PolicyDoc, data: bytes) -> str:
    """Extract plain text from one policy document (PDF text or image OCR)."""
    name = (meta.filename or "").lower()
    ctype = (meta.content_type or "").lower()
    try:
        if ctype == "application/pdf" or name.endswith(".pdf"):
            from pypdf import PdfReader

            reader = PdfReader(io.BytesIO(data))
            pages = [(p.extract_text() or "") for p in reader.pages]
            text = "\n".join(pages).strip()
            if text:
                return text
            # No text layer — a scanned PDF. Returning "" here left the brief
            # empty, which is why the avatar had no questions to ask; OCR the
            # page images instead.
            logger.info(
                "Policy doc %s has no text layer; falling back to page OCR.",
                meta.filename,
            )
            return await _ocr_pdf_pages(reader)
        if ctype.startswith("image/") or name.endswith((".png", ".jpg", ".jpeg", ".webp")):
            from app.services.openai_service import ocr_image

            return await ocr_image(base64.b64encode(data).decode("ascii"))
    except Exception as exc:  # noqa: BLE001
        logger.warning("Policy-doc text extraction failed (%s): %s", meta.filename, exc)
    return ""


async def get_policy_text(customer: Customer, max_chars: int = 14000) -> str:
    """Extracted (and cached) text of all the customer's policy documents."""
    if not customer.policy_docs:
        return ""
    cached = _POLICY_TEXT_CACHE.get(customer.id)
    if cached and cached[0] == len(customer.policy_docs):
        return cached[1]

    parts: list[str] = []
    store = get_storage()
    for meta in customer.policy_docs:
        blob = store.get(f"customers/{customer.id}/{meta.id}")
        if blob is None:
            continue
        try:
            data = crypto.decrypt(blob)
        except Exception:  # noqa: BLE001
            continue
        text = await _extract_text(meta, data)
        if text:
            parts.append(f"[{meta.filename}]\n{text}")

    combined = "\n\n".join(parts)[:max_chars]
    _POLICY_TEXT_CACHE[customer.id] = (len(customer.policy_docs), combined)
    return combined


async def get_policy_brief(customer: Customer, language: str | None = None) -> dict:
    """Structured policy brief (summary + facts + curated questions), built once
    by the LLM from the extracted text and cached per document set + language."""
    from app.core.lang import norm_lang

    lang = norm_lang(language)
    key = f"{customer.id}:{lang}"
    empty = {"summary": "", "facts": {}, "questions": []}
    if not customer.policy_docs:
        return empty
    cached = _POLICY_BRIEF_CACHE.get(key)
    if cached and cached[0] == len(customer.policy_docs):
        return cached[1]
    text = await get_policy_text(customer)
    if not text:
        return empty
    # Imported lazily to avoid a heavy import at module load.
    from app.services.openai_service import build_policy_brief

    brief = await build_policy_brief(text, lang)
    _POLICY_BRIEF_CACHE[key] = (len(customer.policy_docs), brief)
    return brief
