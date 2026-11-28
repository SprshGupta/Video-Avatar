"""Report image assets: redact (Aadhaar) -> encrypt -> store, and retrieve/delete.

Images are redacted (Aadhaar) and encrypted before hitting disk. Refs live in
Mongo (`report_assets`) with an in-memory fallback; encrypted blobs live in the
configured storage backend (local filesystem for the demo).
"""

import base64
import io
import logging
from datetime import datetime, timezone

from PIL import Image, ImageDraw

from app.db import mongo
from app.models.report import ReportAsset
from app.services import crypto, storage

logger = logging.getLogger("snapkyc.reports")

IMAGE_KINDS = {"pan", "aadhaar", "selfie"}
VALID_KINDS = IMAGE_KINDS | {"video"}

# In-memory fallback: transaction_id -> {kind: asset dict}
_MEM: dict[str, dict[str, dict]] = {}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _assets_collection():
    coll = mongo.sessions_collection()
    return coll.database["report_assets"] if coll is not None else None


def _decode_image(image_base64: str) -> bytes:
    if image_base64.startswith("data:"):
        image_base64 = image_base64.split(",", 1)[1]
    return base64.b64decode(image_base64)


def _redact_aadhaar(img_bytes: bytes, bbox: list[float] | None) -> bytes | None:
    """Black out the first 8 of the 12 Aadhaar digits using a normalized bbox.

    Returns the redacted JPEG bytes, or None if the bbox is missing/implausible
    (fail-safe: caller then declines to store the Aadhaar image at all).
    """
    if not bbox or len(bbox) != 4:
        return None
    x0, y0, x1, y1 = bbox
    if not (0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1):
        return None
    try:
        img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    except Exception:  # noqa: BLE001
        return None
    w, h = img.size
    # Cover the left 8/12 of the number span (the first 8 digits), plus padding.
    pad_y = (y1 - y0) * 0.25
    rx0 = x0
    rx1 = x0 + (x1 - x0) * (8 / 12)
    box = [
        int(rx0 * w),
        int(max(0.0, y0 - pad_y) * h),
        int(rx1 * w),
        int(min(1.0, y1 + pad_y) * h),
    ]
    ImageDraw.Draw(img).rectangle(box, fill=(18, 18, 18))
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=90)
    return out.getvalue()


async def _persist(
    transaction_id: str,
    user_id: str | None,
    kind: str,
    data: bytes,
    content_type: str,
) -> ReportAsset:
    """Encrypt `data`, write the blob, and upsert its ref."""
    blob = crypto.encrypt(data)
    object_key = f"{transaction_id}/{kind}.enc"
    storage.get_storage().put(object_key, blob)

    asset = ReportAsset(
        transaction_id=transaction_id,
        user_id=user_id,
        kind=kind,
        object_key=object_key,
        content_type=content_type,
        created_at=_now(),
    )
    doc = asset.model_dump(mode="json")
    coll = _assets_collection()
    if coll is not None:
        await coll.replace_one(
            {"transaction_id": transaction_id, "kind": kind}, doc, upsert=True
        )
    else:
        _MEM.setdefault(transaction_id, {})[kind] = doc
    return asset


async def store_asset(
    transaction_id: str,
    user_id: str | None,
    kind: str,
    image_base64: str,
    number_bbox: list[float] | None = None,
) -> ReportAsset | None:
    if kind not in IMAGE_KINDS:
        return None
    raw = _decode_image(image_base64)

    if kind == "aadhaar":
        redacted = _redact_aadhaar(raw, number_bbox)
        if redacted is None:
            # Fail-safe: never store an un-redacted Aadhaar image.
            logger.warning(
                "Aadhaar number bbox unreliable for %s — not storing image.",
                transaction_id,
            )
            return None
        raw = redacted

    return await _persist(transaction_id, user_id, kind, raw, "image/jpeg")


async def store_video(
    transaction_id: str,
    user_id: str | None,
    data: bytes,
    content_type: str = "video/webm",
) -> ReportAsset:
    """Store the session recording (no redaction; encrypted like the images)."""
    return await _persist(transaction_id, user_id, "video", data, content_type)


async def list_asset_kinds(transaction_id: str) -> list[str]:
    coll = _assets_collection()
    if coll is not None:
        kinds = [d["kind"] async for d in coll.find({"transaction_id": transaction_id})]
    else:
        kinds = list(_MEM.get(transaction_id, {}).keys())
    return sorted(kinds)


async def _get_asset(transaction_id: str, kind: str) -> ReportAsset | None:
    coll = _assets_collection()
    if coll is not None:
        doc = await coll.find_one({"transaction_id": transaction_id, "kind": kind})
    else:
        doc = _MEM.get(transaction_id, {}).get(kind)
    if not doc:
        return None
    return ReportAsset(**{k: v for k, v in doc.items() if k != "_id"})


async def get_asset_with_type(
    transaction_id: str, kind: str
) -> tuple[bytes, str] | None:
    asset = await _get_asset(transaction_id, kind)
    if asset is None:
        return None
    blob = storage.get_storage().get(asset.object_key)
    if blob is None:
        return None
    return crypto.decrypt(blob), asset.content_type


async def delete_report(transaction_id: str) -> int:
    """Erase all stored images for a transaction. Returns count deleted."""
    kinds = await list_asset_kinds(transaction_id)
    store = storage.get_storage()
    for kind in kinds:
        asset = await _get_asset(transaction_id, kind)
        if asset:
            store.delete(asset.object_key)
    coll = _assets_collection()
    if coll is not None:
        await coll.delete_many({"transaction_id": transaction_id})
    else:
        _MEM.pop(transaction_id, None)
    return len(kinds)
