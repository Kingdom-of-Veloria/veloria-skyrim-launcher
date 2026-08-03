from pathlib import Path

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.rsa import generate_private_key

from veloria_manifest.signing import load_private_key, sign_detached, verify_detached


def write_pem(path: Path, key) -> None:
    path.write_bytes(key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))


def test_ed25519_detached_signature_verifies_only_original_payload(tmp_path: Path) -> None:
    key = Ed25519PrivateKey.generate()
    key_path = tmp_path / "signing.pem"
    write_pem(key_path, key)
    loaded = load_private_key(key_path)
    signature = sign_detached(b"manifest", loaded)
    assert len(signature) == 64
    assert verify_detached(b"manifest", signature, key.public_key()) is True
    assert verify_detached(b"modified", signature, key.public_key()) is False
    assert verify_detached(b"manifest", signature, Ed25519PrivateKey.generate().public_key()) is False


def test_load_private_key_rejects_non_ed25519_and_malformed_pem(tmp_path: Path) -> None:
    rsa_path = tmp_path / "rsa.pem"
    write_pem(rsa_path, generate_private_key(public_exponent=65537, key_size=2048))
    with pytest.raises(ValueError, match="Ed25519"):
        load_private_key(rsa_path)
    malformed = tmp_path / "malformed.pem"
    malformed.write_text("not a key", encoding="utf-8")
    with pytest.raises(ValueError, match="valid unencrypted Ed25519"):
        load_private_key(malformed)
