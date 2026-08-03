"""Detached Ed25519 manifest signatures."""

from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey


def load_private_key(path: Path) -> Ed25519PrivateKey:
    try:
        key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    except (OSError, TypeError, ValueError) as exc:
        raise ValueError("signing key must be a valid unencrypted Ed25519 PKCS8 PEM file") from exc
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError("signing key must be Ed25519")
    return key


def sign_detached(payload: bytes, private_key: Ed25519PrivateKey) -> bytes:
    return private_key.sign(payload)


def verify_detached(payload: bytes, signature: bytes, public_key: Ed25519PublicKey) -> bool:
    try:
        public_key.verify(signature, payload)
    except InvalidSignature:
        return False
    return True
