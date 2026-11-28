"""Symmetric encryption for stored report images (AES-256-GCM).

Each blob gets a fresh random IV; the ciphertext includes the GCM auth tag. The
key is derived from REPORT_MASTER_KEY. For the demo this is a single master key;
production should use per-asset data keys wrapped by a KMS (envelope encryption).
"""

import hashlib
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.config import settings

_IV_LEN = 12


def _key() -> bytes:
    # Derive a stable 32-byte key from the configured master secret.
    return hashlib.sha256(settings.REPORT_MASTER_KEY.encode("utf-8")).digest()


def encrypt(plaintext: bytes) -> bytes:
    """Return iv || ciphertext(+tag) as a single self-contained blob."""
    iv = os.urandom(_IV_LEN)
    ct = AESGCM(_key()).encrypt(iv, plaintext, None)
    return iv + ct


def decrypt(blob: bytes) -> bytes:
    iv, ct = blob[:_IV_LEN], blob[_IV_LEN:]
    return AESGCM(_key()).decrypt(iv, ct, None)
