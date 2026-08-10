"""Deterministic Manifest v2 generation."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from .validation import ValidationError, validate_definition


POLICY_DEFAULTS = {
    "managed-strict": {"enforce_integrity": True, "block_on_mismatch": True, "auto_repair": True},
    "detect-only": {"enforce_integrity": False, "block_on_mismatch": False, "auto_repair": False, "log_telemetry": True},
    "ignored": {"enforce_integrity": False, "block_on_mismatch": False, "auto_repair": False, "log_telemetry": False},
}


def sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _safe_asset_path(staging_root: Path, relative_path: str) -> Path:
    root = staging_root.resolve(strict=True)
    candidate = root.joinpath(*relative_path.split("/"))
    if candidate.is_symlink():
        raise ValidationError(f"managed asset cannot be a symlink: {relative_path}")
    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError as exc:
        raise ValidationError(f"missing managed asset: {relative_path}") from exc
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise ValidationError(f"managed asset escapes staging root: {relative_path}") from exc
    if not resolved.is_file():
        raise ValidationError(f"managed asset is not a regular file: {relative_path}")
    return resolved


def build_manifest(
    definition: dict[str, object],
    staging_root: Path,
    *,
    allow_loopback_http: bool = False,
) -> dict[str, Any]:
    normalized = validate_definition(definition, allow_loopback_http=allow_loopback_http)
    assets: list[dict[str, Any]] = []
    for source_asset in normalized["managed_assets"]:
        asset = dict(source_asset)
        path = _safe_asset_path(staging_root, asset["path"])
        asset["sha256"], asset["size"] = sha256_file(path)
        assets.append(asset)
    assets.sort(key=lambda item: (item["id"], item["path"].casefold()))
    return {
        "schema_version": normalized["schema_version"],
        "release_id": normalized["release_id"],
        "generated_at": normalized["generated_at"],
        "expires_at": normalized["expires_at"],
        "minimum_launcher_version": normalized["minimum_launcher_version"],
        "runtime": normalized["runtime"],
        "game_server": normalized["game_server"],
        "authentication": normalized["authentication"],
        "signing_key_id": normalized["signing_key_id"],
        "policy_defaults": POLICY_DEFAULTS,
        "assets": assets,
        "compatibility_rules": normalized["compatibility_rules"],
        "ignored_patterns": normalized["ignored_patterns"],
    }


def canonical_json_bytes(manifest: dict[str, object]) -> bytes:
    return json.dumps(
        manifest,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
