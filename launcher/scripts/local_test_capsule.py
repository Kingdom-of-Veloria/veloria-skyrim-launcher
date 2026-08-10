"""Build one ephemeral, signed, loopback-only Local Staff Test release."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import tempfile
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from veloria_manifest.generator import build_manifest, canonical_json_bytes, sha256_file
from veloria_manifest.signing import load_private_key, sign_detached, verify_detached


EXPECTED_PATHS = (
    "Data/Platform/Plugins/VeloriaBridge-settings.txt",
    "Data/Platform/Plugins/VeloriaBridge.js",
)


def _utc(epoch: int) -> datetime:
    if not isinstance(epoch, int) or epoch < 0:
        raise ValueError("source_date_epoch_invalid")
    return datetime.fromtimestamp(epoch, timezone.utc).replace(microsecond=0)


def _timestamp(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")


def _read_inventory(files_root: Path) -> list[dict[str, object]]:
    root = files_root.resolve(strict=True)
    inventory_path = root / "package-inventory.json"
    if inventory_path.is_symlink():
        raise ValueError("client_package_invalid")
    try:
        inventory = json.loads(inventory_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("client_package_invalid") from exc
    records = inventory.get("files") if isinstance(inventory, dict) else None
    if not isinstance(records, list) or tuple(record.get("path") for record in records) != EXPECTED_PATHS:
        raise ValueError("client_package_invalid")
    verified: list[dict[str, object]] = []
    for record in records:
        if not isinstance(record, dict):
            raise ValueError("client_package_invalid")
        relative = record.get("path")
        if not isinstance(relative, str):
            raise ValueError("client_package_invalid")
        candidate = root.joinpath(*relative.split("/"))
        if candidate.is_symlink():
            raise ValueError("client_package_invalid")
        try:
            resolved = candidate.resolve(strict=True)
            resolved.relative_to(root)
        except (OSError, ValueError) as exc:
            raise ValueError("client_package_invalid") from exc
        digest, size = sha256_file(resolved)
        if digest != record.get("sha256") or size != record.get("size"):
            raise ValueError("client_package_invalid")
        verified.append({"path": relative, "sha256": digest, "size": size})
    return verified


def build_local_test_capsule(
    *,
    files_root: Path,
    output_directory: Path,
    source_date_epoch: int,
    failure_hook: Callable[[], None] | None = None,
) -> dict[str, object]:
    generated = _utc(source_date_epoch)
    expires = generated + timedelta(hours=8)
    files_root = Path(files_root)
    output = Path(output_directory)
    if output.exists():
        raise ValueError("local_release_output_exists")
    records = _read_inventory(files_root)
    output.parent.mkdir(parents=True, exist_ok=True)
    working = Path(tempfile.mkdtemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent))
    promoted = False
    try:
        staged_files = working / "files"
        for record in records:
            relative = str(record["path"])
            source = files_root.joinpath(*relative.split("/"))
            destination = staged_files.joinpath(*relative.split("/"))
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
            os.utime(destination, (source_date_epoch, source_date_epoch))

        with tempfile.TemporaryDirectory(prefix="veloria-local-capsule-") as private_directory:
            private_path = Path(private_directory) / "ephemeral-private-key.pem"
            private_key = Ed25519PrivateKey.generate()
            private_path.write_bytes(private_key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            ))
            os.chmod(private_path, 0o600)
            public_bytes = private_key.public_key().public_bytes(
                serialization.Encoding.Raw,
                serialization.PublicFormat.Raw,
            )
            key_id = f"veloria-local-{hashlib.sha256(public_bytes).hexdigest()[:16]}"
            if failure_hook is not None:
                failure_hook()

            definition = {
                "schema_version": "2.0.0",
                "release_id": f"veloria-local-{source_date_epoch}",
                "generated_at": _timestamp(generated),
                "expires_at": _timestamp(expires),
                "minimum_launcher_version": "0.2.0",
                "runtime": {"skyrim": "1.6.1170.0", "skse": "2.2.6"},
                "game_server": {"host": "127.0.0.1", "port": 7777},
                "authentication": {
                    "ticket_endpoint": "http://127.0.0.1:33080/auth/launcher/skymp-admission/approve"
                },
                "signing_key_id": key_id,
                "managed_assets": [
                    {
                        "id": f"veloria.local.{index + 1}",
                        "name": Path(str(record["path"])).name,
                        "version": "local-test",
                        "path": record["path"],
                        "policy": "managed-strict",
                        "required": True,
                        "download_url": (
                            "http://127.0.0.1:33081/files/" + quote(str(record["path"]), safe="/")
                        ),
                        "redistribution": "veloria-owned",
                        "license_reference": "skymp-plugin/ASSET-NOTICE.md",
                    }
                    for index, record in enumerate(records)
                ],
                "compatibility_rules": [],
                "ignored_patterns": ["Data/Visuals/**"],
            }
            manifest = build_manifest(definition, staged_files, allow_loopback_http=True)
            manifest_bytes = canonical_json_bytes(manifest)
            signature = sign_detached(manifest_bytes, load_private_key(private_path))
            if not verify_detached(manifest_bytes, signature, private_key.public_key()):
                raise RuntimeError("local_capsule_verification_failed")

            profile = {
                "schemaVersion": 1,
                "label": "LOCAL STAFF TEST",
                "apiOrigin": "http://127.0.0.1:33080/",
                "websocketOrigin": "ws://127.0.0.1:33080/",
                "manifestUrl": "http://127.0.0.1:33081/manifest-v2.json",
                "skyMpHost": "127.0.0.1",
                "skyMpPort": 7777,
                "signingKeyId": key_id,
                "verifyingKey": base64.b64encode(public_bytes).decode("ascii"),
                "expiresAt": _timestamp(expires),
            }
            (working / "manifest-v2.json").write_bytes(manifest_bytes)
            (working / "manifest-v2.sig").write_bytes(signature)
            (working / "local-test-profile.json").write_text(
                json.dumps(profile, sort_keys=True, separators=(",", ":")),
                encoding="utf-8",
            )
            evidence = {
                "schemaVersion": 1,
                "releaseId": manifest["release_id"],
                "assetCount": len(records),
                "manifestSha256": hashlib.sha256(manifest_bytes).hexdigest(),
                "signatureSha256": hashlib.sha256(signature).hexdigest(),
                "privateKeyRetained": False,
            }
            (working / "capsule-evidence.json").write_text(
                json.dumps(evidence, sort_keys=True, separators=(",", ":")),
                encoding="utf-8",
            )

        working.replace(output)
        promoted = True
        return evidence
    finally:
        if not promoted:
            shutil.rmtree(working, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--files-root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--source-date-epoch", type=int, required=True)
    arguments = parser.parse_args()
    result = build_local_test_capsule(
        files_root=arguments.files_root,
        output_directory=arguments.output,
        source_date_epoch=arguments.source_date_epoch,
    )
    print(json.dumps({"schemaVersion": 1, "status": "built", "assetCount": result["assetCount"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
