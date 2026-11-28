"""Blob storage for encrypted report images.

Demo uses the local filesystem. The `Storage` protocol keeps this swappable —
an S3/MinIO backend can be added later without touching callers.
"""

import logging
from pathlib import Path
from typing import Protocol

from app.config import settings

logger = logging.getLogger("snapkyc.storage")


class Storage(Protocol):
    def put(self, key: str, data: bytes) -> None: ...
    def get(self, key: str) -> bytes | None: ...
    def delete(self, key: str) -> None: ...


class LocalStorage:
    """Writes blobs under a base directory on the local machine."""

    def __init__(self, base_dir: str) -> None:
        self.base = Path(base_dir).resolve()
        self.base.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        # Guard against path traversal in keys.
        p = (self.base / key).resolve()
        if not str(p).startswith(str(self.base)):
            raise ValueError("Invalid storage key")
        return p

    def put(self, key: str, data: bytes) -> None:
        p = self._path(key)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)

    def get(self, key: str) -> bytes | None:
        p = self._path(key)
        return p.read_bytes() if p.exists() else None

    def delete(self, key: str) -> None:
        p = self._path(key)
        p.unlink(missing_ok=True)


_storage: Storage | None = None


def get_storage() -> Storage:
    global _storage
    if _storage is None:
        # Only "local" is implemented for the demo; S3 is a future backend.
        _storage = LocalStorage(settings.REPORT_STORE_DIR)
        logger.info("Report storage: local dir %s", settings.REPORT_STORE_DIR)
    return _storage
