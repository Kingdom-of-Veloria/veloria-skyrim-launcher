"""Build one ephemeral, signed, loopback-only Local Staff Test release."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import tempfile
import zipfile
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
PREREQUISITE_FILES = (
    "Data/Platform/Plugins/skymp5-client.js",
    "Data/Platform/Plugins/skymp5-client-settings.txt",
    "Data/Veloria/Licenses/SkyMP.txt",
)
PINNED_SKYMP_REVISION = "d85f18d808f877401c4e20484d2c2f6f73cf9caa"
PINNED_SKYMP_SOURCE = "https://github.com/skyrim-multiplayer/skymp"
RUNTIME_BUNDLES = (
    ("skymp-server", "server/dist_back/skymp5-server.js", "skymp-server.zip"),
    ("veloria-local-backend", "backend/dist/local-staff/server.js", "veloria-local-backend.zip"),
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


def _read_prerequisite_package(package_root: Path) -> tuple[dict[str, object], Path]:
    root = package_root.resolve(strict=True)
    expected_names = {"prerequisite-inventory.json", "skymp-client.zip"}
    if any(path.is_symlink() for path in root.iterdir()) or {path.name for path in root.iterdir()} != expected_names:
        raise ValueError("prerequisite_package_invalid")
    try:
        inventory = json.loads((root / "prerequisite-inventory.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("prerequisite_package_invalid") from exc
    records = inventory.get("files") if isinstance(inventory, dict) else None
    if (
        inventory.get("schemaVersion") != 1
        or inventory.get("componentId") != "skymp-client"
        or inventory.get("redistribution") != "gpl-3.0"
        or inventory.get("sourceRevision") != PINNED_SKYMP_REVISION
        or inventory.get("sourceUrl") != PINNED_SKYMP_SOURCE
        or not isinstance(inventory.get("version"), str)
        or not isinstance(records, list)
        or tuple(record.get("path") for record in records if isinstance(record, dict)) != PREREQUISITE_FILES
    ):
        raise ValueError("prerequisite_package_invalid")
    for record in records:
        if (
            not isinstance(record, dict)
            or not isinstance(record.get("size"), int)
            or record["size"] <= 0
            or not isinstance(record.get("sha256"), str)
            or len(record["sha256"]) != 64
            or any(character not in "0123456789abcdef" for character in record["sha256"])
        ):
            raise ValueError("prerequisite_package_invalid")
    archive = root / "skymp-client.zip"
    digest, size = sha256_file(archive)
    if digest != inventory.get("archiveSha256") or size != inventory.get("archiveSize"):
        raise ValueError("prerequisite_package_invalid")
    return inventory, archive


def _read_runtime_bundle(
    bundle_root: Path, component_id: str, entry_point: str
) -> tuple[dict[str, object], list[tuple[str, Path]]]:
    root = bundle_root.resolve(strict=True)
    inventory_path = root / "runtime-inventory.json"
    if inventory_path.is_symlink() or not inventory_path.is_file():
        raise ValueError("runtime_bundle_invalid")
    try:
        inventory = json.loads(inventory_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("runtime_bundle_invalid") from exc
    records = inventory.get("files") if isinstance(inventory, dict) else None
    if (
        inventory.get("schemaVersion") != 1
        or inventory.get("componentId") != component_id
        or inventory.get("entryPoint") != entry_point
        or not isinstance(records, list)
    ):
        raise ValueError("runtime_bundle_invalid")
    files: list[tuple[str, Path]] = []
    seen: set[str] = set()
    for record in records:
        if not isinstance(record, dict) or not isinstance(record.get("path"), str):
            raise ValueError("runtime_bundle_invalid")
        relative = record["path"]
        if relative in seen or relative.startswith("/") or ".." in relative.split("/"):
            raise ValueError("runtime_bundle_invalid")
        seen.add(relative)
        candidate = root.joinpath(*relative.split("/"))
        if candidate.is_symlink():
            raise ValueError("runtime_bundle_invalid")
        try:
            resolved = candidate.resolve(strict=True)
            resolved.relative_to(root)
        except (OSError, ValueError) as exc:
            raise ValueError("runtime_bundle_invalid") from exc
        digest, size = sha256_file(resolved)
        if digest != record.get("sha256") or size != record.get("size"):
            raise ValueError("runtime_bundle_invalid")
        files.append((relative, resolved))
    if entry_point not in seen:
        raise ValueError("runtime_bundle_invalid")
    actual = {
        path.relative_to(root).as_posix()
        for path in root.rglob("*")
        if path.is_file() and path != inventory_path
    }
    if actual != seen:
        raise ValueError("runtime_bundle_invalid")
    return inventory, sorted(files)


def _write_runtime_archive(files: list[tuple[str, Path]], archive: Path, epoch: int) -> None:
    timestamp = _utc(epoch)
    if timestamp.year < 1980 or timestamp.year > 2107:
        raise ValueError("source_date_epoch_invalid")
    zip_time = (
        timestamp.year, timestamp.month, timestamp.day, timestamp.hour,
        timestamp.minute, timestamp.second - timestamp.second % 2,
    )
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as package:
        for relative, source in files:
            info = zipfile.ZipInfo(relative, date_time=zip_time)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            package.writestr(info, source.read_bytes())


def build_local_test_capsule(
    *,
    files_root: Path,
    output_directory: Path,
    source_date_epoch: int,
    prerequisite_package_root: Path | None = None,
    backend_runtime_root: Path | None = None,
    skymp_server_root: Path | None = None,
    compose_path: Path | None = None,
    failure_hook: Callable[[], None] | None = None,
) -> dict[str, object]:
    generated = _utc(source_date_epoch)
    expires = generated + timedelta(hours=8)
    files_root = Path(files_root)
    output = Path(output_directory)
    if output.exists():
        raise ValueError("local_release_output_exists")
    records = _read_inventory(files_root)
    prerequisite = None
    if prerequisite_package_root is not None:
        prerequisite = _read_prerequisite_package(Path(prerequisite_package_root))
    supplied_runtime = {
        "skymp-server": skymp_server_root,
        "veloria-local-backend": backend_runtime_root,
    }
    runtime_enabled = any(value is not None for value in (*supplied_runtime.values(), compose_path))
    if runtime_enabled and any(value is None for value in (*supplied_runtime.values(), compose_path)):
        raise ValueError("runtime_bundle_invalid")
    runtime_sources: list[tuple[str, str, str, list[tuple[str, Path]]]] = []
    if runtime_enabled:
        for component_id, entry_point, archive_name in RUNTIME_BUNDLES:
            _inventory, runtime_files = _read_runtime_bundle(
                Path(supplied_runtime[component_id]), component_id, entry_point  # type: ignore[arg-type]
            )
            runtime_sources.append((component_id, entry_point, archive_name, runtime_files))
        compose = Path(compose_path)  # type: ignore[arg-type]
        if compose.is_symlink() or not compose.is_file():
            raise ValueError("runtime_bundle_invalid")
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
        if prerequisite is not None:
            _inventory, archive = prerequisite
            package_destination = working / "packages" / "skymp-client.zip"
            package_destination.parent.mkdir(parents=True)
            shutil.copyfile(archive, package_destination)
            os.utime(package_destination, (source_date_epoch, source_date_epoch))
        runtime_records: list[dict[str, object]] = []
        if runtime_enabled:
            packages = working / "packages"
            packages.mkdir(parents=True, exist_ok=True)
            for component_id, entry_point, archive_name, runtime_files in runtime_sources:
                archive = packages / archive_name
                _write_runtime_archive(runtime_files, archive, source_date_epoch)
                digest, size = sha256_file(archive)
                runtime_records.append({
                    "componentId": component_id,
                    "entryPoint": entry_point,
                    "sha256": digest,
                    "size": size,
                    "downloadUrl": f"http://127.0.0.1:33081/packages/{archive_name}",
                })
            compose_destination = packages / "local-world-compose.yaml"
            shutil.copyfile(Path(compose_path), compose_destination)  # type: ignore[arg-type]
            os.utime(compose_destination, (source_date_epoch, source_date_epoch))
            compose_digest, compose_size = sha256_file(compose_destination)
            runtime_records.append({
                "componentId": "local-world-compose",
                "sha256": compose_digest,
                "size": compose_size,
                "downloadUrl": "http://127.0.0.1:33081/packages/local-world-compose.yaml",
            })
            runtime_records.sort(key=lambda record: str(record["componentId"]))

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
                "minimum_launcher_version": "0.0.34",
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
            if prerequisite is not None:
                inventory, _archive = prerequisite
                manifest["prerequisite_bundles"] = [{
                    "component_id": inventory["componentId"],
                    "version": inventory["version"],
                    "download_url": "http://127.0.0.1:33081/packages/skymp-client.zip",
                    "redistribution": inventory["redistribution"],
                    "source_revision": inventory["sourceRevision"],
                    "source_url": inventory["sourceUrl"],
                    "archive_sha256": inventory["archiveSha256"],
                    "archive_size": inventory["archiveSize"],
                    "files": inventory["files"],
                }]
            if runtime_records:
                manifest["runtime_bundles"] = runtime_records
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
                "runtimeBundles": runtime_records,
                "artifactRoutes": [
                    "/manifest-v2.json",
                    "/manifest-v2.sig",
                    *[f"/files/{record['path']}" for record in records],
                    *(["/packages/skymp-client.zip"] if prerequisite is not None else []),
                    *[f"/packages/{Path(str(record['downloadUrl'])).name}" for record in runtime_records],
                ],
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
                "prerequisiteBundleCount": 1 if prerequisite is not None else 0,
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
    parser.add_argument("--prerequisite-package", type=Path)
    parser.add_argument("--backend-runtime", type=Path)
    parser.add_argument("--skymp-server", type=Path)
    parser.add_argument("--compose", type=Path)
    arguments = parser.parse_args()
    result = build_local_test_capsule(
        files_root=arguments.files_root,
        output_directory=arguments.output,
        source_date_epoch=arguments.source_date_epoch,
        prerequisite_package_root=arguments.prerequisite_package,
        backend_runtime_root=arguments.backend_runtime,
        skymp_server_root=arguments.skymp_server,
        compose_path=arguments.compose,
    )
    print(json.dumps({"schemaVersion": 1, "status": "built", "assetCount": result["assetCount"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
