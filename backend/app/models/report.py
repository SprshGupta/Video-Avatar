"""Models for persisted report image assets."""

from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, Field

AssetKind = Literal["pan", "aadhaar", "selfie"]


def _now() -> datetime:
    return datetime.now(timezone.utc)


class ReportAsset(BaseModel):
    transaction_id: str
    user_id: str | None = None
    kind: str
    object_key: str
    content_type: str = "image/jpeg"
    created_at: datetime = Field(default_factory=_now)


class StoreAssetRequest(BaseModel):
    kind: AssetKind
    # data URL or raw base64 JPEG
    image_base64: str
    # Normalized [x0, y0, x1, y1] of the Aadhaar number, used to redact the first
    # 8 digits before storage. Ignored for non-aadhaar kinds.
    number_bbox: list[float] | None = None


class ReportMeta(BaseModel):
    transaction_id: str
    user_name: str
    status: str
    created_at: datetime | None = None
    fields: dict[str, dict | None] = Field(default_factory=dict)
    assets: list[str] = Field(default_factory=list)  # kinds that have an image
    transcript: list[dict] = Field(default_factory=list)
    policy_results: list[dict] = Field(default_factory=list)
