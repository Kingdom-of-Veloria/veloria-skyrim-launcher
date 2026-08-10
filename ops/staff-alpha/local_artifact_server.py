"""Exact-route, read-only loopback server for one Local Staff Test release."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import mimetypes
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey


def _safe_file(root: Path, relative: str) -> Path:
    if not relative or relative.startswith(("/", "\\")) or "\\" in relative:
        raise ValueError("artifact_server_asset_invalid")
    parts = relative.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ValueError("artifact_server_asset_invalid")
    candidate = root.joinpath(*parts)
    cursor = root
    for part in parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise ValueError("artifact_server_asset_invalid")
    try:
        resolved = candidate.resolve(strict=True)
        resolved.relative_to(root)
    except (OSError, ValueError) as exc:
        raise ValueError("artifact_server_asset_invalid") from exc
    if not resolved.is_file():
        raise ValueError("artifact_server_asset_invalid")
    return resolved


def _route_map(release_root: Path) -> dict[str, Path]:
    root = release_root.resolve(strict=True)
    routes = {
        "/manifest-v2.json": _safe_file(root, "manifest-v2.json"),
        "/manifest-v2.sig": _safe_file(root, "manifest-v2.sig"),
        "/local-test-profile.json": _safe_file(root, "local-test-profile.json"),
    }
    try:
        manifest_bytes = routes["/manifest-v2.json"].read_bytes()
        signature = routes["/manifest-v2.sig"].read_bytes()
        profile = json.loads(routes["/local-test-profile.json"].read_text(encoding="utf-8"))
        public_key = Ed25519PublicKey.from_public_bytes(base64.b64decode(profile["verifyingKey"], validate=True))
        public_key.verify(signature, manifest_bytes)
        manifest = json.loads(manifest_bytes)
    except InvalidSignature as exc:
        raise ValueError("artifact_server_signature_invalid") from exc
    except (KeyError, OSError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise ValueError("artifact_server_manifest_invalid") from exc
    assets = manifest.get("assets") if isinstance(manifest, dict) else None
    if not isinstance(assets, list):
        raise ValueError("artifact_server_manifest_invalid")
    for asset in assets:
        if not isinstance(asset, dict) or not isinstance(asset.get("path"), str):
            raise ValueError("artifact_server_manifest_invalid")
        download = urlsplit(str(asset.get("download_url", "")))
        if (
            download.scheme != "http"
            or download.hostname != "127.0.0.1"
            or download.username is not None
            or download.password is not None
            or download.query
            or download.fragment
            or not download.path.startswith("/files/")
            or download.path in routes
        ):
            raise ValueError("artifact_server_manifest_invalid")
        if download.path in routes:
            raise ValueError("artifact_server_manifest_invalid")
        source = _safe_file(root / "files", asset["path"])
        payload = source.read_bytes()
        if (
            not isinstance(asset.get("size"), int)
            or asset["size"] != len(payload)
            or not isinstance(asset.get("sha256"), str)
            or hashlib.sha256(payload).hexdigest() != asset["sha256"]
        ):
            raise ValueError("artifact_server_asset_invalid")
        routes[download.path] = source
    bundles = manifest.get("prerequisite_bundles", [])
    if not isinstance(bundles, list):
        raise ValueError("artifact_server_manifest_invalid")
    for bundle in bundles:
        if not isinstance(bundle, dict) or bundle.get("component_id") != "skymp-client":
            raise ValueError("artifact_server_manifest_invalid")
        download = urlsplit(str(bundle.get("download_url", "")))
        if (
            download.scheme != "http"
            or download.hostname != "127.0.0.1"
            or download.username is not None
            or download.password is not None
            or download.query
            or download.fragment
            or download.path != "/packages/skymp-client.zip"
            or download.path in routes
        ):
            raise ValueError("artifact_server_manifest_invalid")
        source = _safe_file(root, "packages/skymp-client.zip")
        payload = source.read_bytes()
        if (
            not isinstance(bundle.get("archive_size"), int)
            or bundle["archive_size"] != len(payload)
            or not isinstance(bundle.get("archive_sha256"), str)
            or hashlib.sha256(payload).hexdigest() != bundle["archive_sha256"]
        ):
            raise ValueError("artifact_server_asset_invalid")
        routes[download.path] = source
    return routes


def create_artifact_server(
    release_root: Path,
    *,
    host: str = "127.0.0.1",
    port: int = 33081,
    log_sink: Callable[[str], None] | None = None,
) -> ThreadingHTTPServer:
    if host != "127.0.0.1" or not isinstance(port, int) or not 0 <= port <= 65535:
        raise ValueError("artifact_server_bind_invalid")
    routes = _route_map(Path(release_root))
    sink = log_sink or (lambda _message: None)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format: str, *_args: object) -> None:
            return

        def _status(self, status: int) -> None:
            self.send_response(status)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
            sink(f"artifact_request status={status}")

        def do_GET(self) -> None:  # noqa: N802
            if "Range" in self.headers:
                self._status(416)
                return
            parsed = urlsplit(self.path)
            if parsed.query or parsed.fragment or parsed.path not in routes:
                self._status(404)
                return
            source = routes[parsed.path]
            size = source.stat().st_size
            self.send_response(200)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", mimetypes.guess_type(source.name)[0] or "application/octet-stream")
            self.send_header("Content-Length", str(size))
            self.end_headers()
            with source.open("rb") as handle:
                while chunk := handle.read(64 * 1024):
                    self.wfile.write(chunk)
            sink("artifact_request status=200")

        def do_POST(self) -> None:  # noqa: N802
            self._status(405)

        do_PUT = do_POST
        do_DELETE = do_POST
        do_PATCH = do_POST
        do_HEAD = do_POST
        do_OPTIONS = do_POST
        do_TRACE = do_POST
        do_CONNECT = do_POST

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    return server


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--release-root", type=Path, required=True)
    parser.add_argument("--port", type=int, default=33081)
    arguments = parser.parse_args()
    server = create_artifact_server(arguments.release_root, port=arguments.port)
    try:
        print(json.dumps({"schemaVersion": 1, "status": "ready", "port": server.server_address[1]}), flush=True)
        server.serve_forever()
    except KeyboardInterrupt:
        return 0
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
