from __future__ import annotations

import argparse
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from veloria_manifest.signing import verify_detached


def generate(private_path: Path, public_path: Path) -> None:
    private_key = Ed25519PrivateKey.generate()
    private_path.write_bytes(
        private_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    public_path.write_bytes(
        private_key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
    )


def verify(manifest_path: Path, signature_path: Path, public_path: Path) -> None:
    public_key = serialization.load_pem_public_key(public_path.read_bytes())
    if not isinstance(public_key, Ed25519PublicKey):
        raise ValueError("rehearsal_public_key_invalid")
    if not verify_detached(manifest_path.read_bytes(), signature_path.read_bytes(), public_key):
        raise ValueError("rehearsal_signature_invalid")


def main() -> int:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    generate_parser = subparsers.add_parser("generate")
    generate_parser.add_argument("--private-key", required=True, type=Path)
    generate_parser.add_argument("--public-key", required=True, type=Path)
    verify_parser = subparsers.add_parser("verify")
    verify_parser.add_argument("--manifest", required=True, type=Path)
    verify_parser.add_argument("--signature", required=True, type=Path)
    verify_parser.add_argument("--public-key", required=True, type=Path)
    arguments = parser.parse_args()
    if arguments.command == "generate":
        generate(arguments.private_key, arguments.public_key)
    else:
        verify(arguments.manifest, arguments.signature, arguments.public_key)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
