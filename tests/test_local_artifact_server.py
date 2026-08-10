from __future__ import annotations

import hashlib
import http.client
import importlib.util
import json
import threading
import base64
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "veloria_local_artifact_server",
    ROOT / "ops" / "staff-alpha" / "local_artifact_server.py",
)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("artifact server module could not be loaded")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
create_artifact_server = MODULE.create_artifact_server


def _release(root: Path) -> Path:
    release = root / "release"
    payload = b"veloria-owned-client"
    asset = release / "files" / "Data" / "Platform" / "Plugins" / "VeloriaBridge.js"
    asset.parent.mkdir(parents=True)
    asset.write_bytes(payload)
    package = release / "packages" / "skymp-client.zip"
    package.parent.mkdir(parents=True)
    package.write_bytes(b"signed-skymp-package")
    manifest = {
        "assets": [{
            "path": "Data/Platform/Plugins/VeloriaBridge.js",
            "download_url": "http://127.0.0.1:33081/files/Data/Platform/Plugins/VeloriaBridge.js",
            "size": len(payload),
            "sha256": hashlib.sha256(payload).hexdigest(),
        }],
        "prerequisite_bundles": [{
            "component_id": "skymp-client",
            "download_url": "http://127.0.0.1:33081/packages/skymp-client.zip",
            "archive_size": package.stat().st_size,
            "archive_sha256": hashlib.sha256(package.read_bytes()).hexdigest(),
        }],
    }
    manifest_bytes = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    key = Ed25519PrivateKey.generate()
    public_key = key.public_key().public_bytes(
        serialization.Encoding.Raw,
        serialization.PublicFormat.Raw,
    )
    (release / "manifest-v2.json").write_bytes(manifest_bytes)
    (release / "manifest-v2.sig").write_bytes(key.sign(manifest_bytes))
    (release / "local-test-profile.json").write_text(json.dumps({
        "verifyingKey": base64.b64encode(public_key).decode("ascii")
    }), encoding="utf-8")
    return release


def _request(port: int, method: str, path: str, headers: dict[str, str] | None = None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    connection.request(method, path, headers=headers or {})
    response = connection.getresponse()
    body = response.read()
    result = response.status, dict(response.getheaders()), body
    connection.close()
    return result


def test_artifact_server_exposes_only_exact_signed_routes(tmp_path: Path) -> None:
    release = _release(tmp_path)
    logs: list[str] = []
    server = create_artifact_server(release, port=0, log_sink=logs.append)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        port = server.server_address[1]
        for route in (
            "/manifest-v2.json",
            "/manifest-v2.sig",
            "/local-test-profile.json",
            "/files/Data/Platform/Plugins/VeloriaBridge.js",
            "/packages/skymp-client.zip",
        ):
            status, headers, body = _request(port, "GET", route)
            assert status == 200
            assert body
            assert headers["Cache-Control"] == "no-store"

        for route in (
            "/",
            "/files/",
            "/missing",
            "/files/%2e%2e/manifest-v2.json",
            "/manifest-v2.json?token=do-not-log",
        ):
            assert _request(port, "GET", route)[0] == 404
        for method in ("POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"):
            assert _request(port, method, "/manifest-v2.json")[0] == 405
        assert _request(port, "GET", "/manifest-v2.json", {"Range": "bytes=0-1"})[0] == 416
        assert all(str(release) not in entry and "do-not-log" not in entry for entry in logs)
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=3)


def test_server_rejects_non_loopback_bind_and_symlinked_assets(tmp_path: Path) -> None:
    release = _release(tmp_path)
    try:
        (release / "files" / "Data" / "Platform" / "Plugins" / "VeloriaBridge.js").unlink()
        (release / "files" / "Data" / "Platform" / "Plugins" / "VeloriaBridge.js").symlink_to(
            release / "manifest-v2.json"
        )
    except (OSError, NotImplementedError):
        return
    try:
        try:
            create_artifact_server(release, host="0.0.0.0", port=0)
            raise AssertionError("non-loopback bind was accepted")
        except ValueError as error:
            assert str(error) == "artifact_server_bind_invalid"
        try:
            create_artifact_server(release, port=0)
            raise AssertionError("symlinked asset was accepted")
        except ValueError as error:
            assert str(error) == "artifact_server_asset_invalid"
    finally:
        pass


def test_server_rejects_tampered_signed_inventory_or_asset(tmp_path: Path) -> None:
    release = _release(tmp_path)
    (release / "manifest-v2.json").write_bytes(b"{}")
    try:
        create_artifact_server(release, port=0)
        raise AssertionError("tampered manifest was accepted")
    except ValueError as error:
        assert str(error) == "artifact_server_signature_invalid"

    release = _release(tmp_path / "second")
    asset = release / "files" / "Data" / "Platform" / "Plugins" / "VeloriaBridge.js"
    asset.write_bytes(b"tampered")
    try:
        create_artifact_server(release, port=0)
        raise AssertionError("tampered asset was accepted")
    except ValueError as error:
        assert str(error) == "artifact_server_asset_invalid"
