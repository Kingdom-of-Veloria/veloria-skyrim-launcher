"""Validation for reviewed Veloria release definitions."""

from __future__ import annotations

import copy
import ipaddress
import re
from datetime import datetime, timezone
from fnmatch import fnmatchcase
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import urlparse


class ValidationError(ValueError):
    """Raised when a release definition violates the Manifest v2 contract."""


_DRIVE_PREFIX = re.compile(r"^[A-Za-z]:")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_FORBIDDEN_FIELDS = {
    "ticket",
    "ticket_id",
    "ticket_hash",
    "service_secret",
    "skymp_service_secret",
    "skymp_profile_id",
    "database_url",
    "db_password",
}
_REQUIRED_TOP_LEVEL = {
    "schema_version",
    "release_id",
    "generated_at",
    "expires_at",
    "minimum_launcher_version",
    "runtime",
    "game_server",
    "authentication",
    "signing_key_id",
    "managed_assets",
    "compatibility_rules",
    "ignored_patterns",
}


def normalize_relative_path(value: str) -> str:
    if not isinstance(value, str) or not value or "\x00" in value:
        raise ValidationError("path must be a non-empty string without NUL bytes")
    normalized = value.replace("\\", "/")
    if (
        normalized.startswith("/")
        or normalized.startswith("//")
        or _DRIVE_PREFIX.match(normalized)
        or normalized.endswith("/")
    ):
        raise ValidationError(f"unsafe relative path: {value!r}")
    parts = normalized.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ValidationError(f"unsafe relative path segment: {value!r}")
    path = PurePosixPath(normalized)
    if path.is_absolute():
        raise ValidationError(f"absolute paths are forbidden: {value!r}")
    return path.as_posix()


def _require_mapping(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValidationError(f"{label} must be an object")
    return value


def _require_string(mapping: dict[str, Any], key: str, label: str) -> str:
    value = mapping.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{label}.{key} must be a non-empty string")
    return value


def _require_https(value: str, label: str, *, allow_loopback_http: bool = False) -> None:
    parsed = urlparse(value)
    local_http = False
    if allow_loopback_http and parsed.scheme == "http" and parsed.hostname is not None:
        try:
            local_http = ipaddress.ip_address(parsed.hostname).is_loopback
        except ValueError:
            local_http = parsed.hostname.lower() == "localhost"
    if (
        (parsed.scheme != "https" and not local_http)
        or not parsed.netloc
        or parsed.username
        or parsed.password
    ):
        raise ValidationError(f"{label} must be an HTTPS URL without embedded credentials")


def _scan_forbidden(value: Any, location: str = "definition") -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            if str(key).lower() in _FORBIDDEN_FIELDS:
                raise ValidationError(f"forbidden field {key!r} at {location}")
            _scan_forbidden(child, f"{location}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            _scan_forbidden(child, f"{location}[{index}]")


def _utc_timestamp(value: str, label: str) -> datetime:
    if not value.endswith("Z"):
        raise ValidationError(f"{label} must be an ISO 8601 UTC timestamp ending in Z")
    try:
        parsed = datetime.fromisoformat(f"{value[:-1]}+00:00")
    except ValueError as exc:
        raise ValidationError(f"{label} must be an ISO 8601 UTC timestamp ending in Z") from exc
    if parsed.tzinfo != timezone.utc:
        raise ValidationError(f"{label} must be an ISO 8601 UTC timestamp ending in Z")
    return parsed


def validate_definition(data: object, *, allow_loopback_http: bool = False) -> dict[str, object]:
    definition = copy.deepcopy(_require_mapping(data, "definition"))
    _scan_forbidden(definition)

    missing = sorted(_REQUIRED_TOP_LEVEL - definition.keys())
    if missing:
        raise ValidationError(f"missing required fields: {', '.join(missing)}")

    for key in (
        "schema_version",
        "release_id",
        "generated_at",
        "expires_at",
        "minimum_launcher_version",
        "signing_key_id",
    ):
        _require_string(definition, key, "definition")
    generated_at = _utc_timestamp(definition["generated_at"], "generated_at")
    expires_at = _utc_timestamp(definition["expires_at"], "expires_at")
    if expires_at <= generated_at:
        raise ValidationError("expires_at must be later than generated_at")

    runtime = _require_mapping(definition["runtime"], "runtime")
    if runtime.get("skyrim") != "1.6.1170.0" or runtime.get("skse") != "2.2.6":
        raise ValidationError("runtime must target Skyrim 1.6.1170.0 and SKSE 2.2.6")

    server = _require_mapping(definition["game_server"], "game_server")
    _require_string(server, "host", "game_server")
    if not isinstance(server.get("port"), int) or not 1 <= server["port"] <= 65535:
        raise ValidationError("game_server.port must be an integer from 1 through 65535")

    authentication = _require_mapping(definition["authentication"], "authentication")
    endpoint = _require_string(authentication, "ticket_endpoint", "authentication")
    _require_https(
        endpoint,
        "authentication.ticket_endpoint",
        allow_loopback_http=allow_loopback_http,
    )

    assets = definition["managed_assets"]
    if not isinstance(assets, list):
        raise ValidationError("managed_assets must be an array")
    seen_ids: set[str] = set()
    seen_paths: set[str] = set()
    managed_paths: list[str] = []
    for index, raw_asset in enumerate(assets):
        asset = _require_mapping(raw_asset, f"managed_assets[{index}]")
        asset_id = _require_string(asset, "id", f"managed_assets[{index}]")
        if asset_id in seen_ids:
            raise ValidationError(f"duplicate managed asset id: {asset_id}")
        seen_ids.add(asset_id)
        for key in ("name", "version", "redistribution", "license_reference"):
            _require_string(asset, key, f"managed_assets[{index}]")
        if asset.get("policy") != "managed-strict":
            raise ValidationError(f"managed_assets[{index}].policy must be managed-strict")
        if not isinstance(asset.get("required"), bool):
            raise ValidationError(f"managed_assets[{index}].required must be boolean")
        path = normalize_relative_path(_require_string(asset, "path", f"managed_assets[{index}]"))
        path_key = path.casefold()
        if path_key in seen_paths:
            raise ValidationError(f"duplicate managed path: {path}")
        seen_paths.add(path_key)
        managed_paths.append(path)
        asset["path"] = path
        download_url = _require_string(asset, "download_url", f"managed_assets[{index}]")
        _require_https(
            download_url,
            f"managed_assets[{index}].download_url",
            allow_loopback_http=allow_loopback_http,
        )
        if "sha256" in asset and (not isinstance(asset["sha256"], str) or not _SHA256.fullmatch(asset["sha256"])):
            raise ValidationError(f"managed_assets[{index}].sha256 must be 64 lowercase hex characters")
        if "size" in asset and (not isinstance(asset["size"], int) or asset["size"] < 1):
            raise ValidationError(f"managed_assets[{index}].size must be a positive integer")

    rules = definition["compatibility_rules"]
    if not isinstance(rules, list):
        raise ValidationError("compatibility_rules must be an array")
    rule_ids: set[str] = set()
    for index, raw_rule in enumerate(rules):
        rule = _require_mapping(raw_rule, f"compatibility_rules[{index}]")
        rule_id = _require_string(rule, "id", f"compatibility_rules[{index}]")
        if rule_id in rule_ids:
            raise ValidationError(f"duplicate compatibility rule id: {rule_id}")
        rule_ids.add(rule_id)
        for key in ("name", "message"):
            _require_string(rule, key, f"compatibility_rules[{index}]")
        if rule.get("method") not in {"presence", "absence", "file-version", "known-digest"}:
            raise ValidationError(f"compatibility_rules[{index}].method is invalid")
        if rule.get("severity") not in {"information", "warning", "fatal-conflict"}:
            raise ValidationError(f"compatibility_rules[{index}].severity is invalid")
        paths = rule.get("paths")
        if not isinstance(paths, list) or not paths:
            raise ValidationError(f"compatibility_rules[{index}].paths must be a non-empty array")
        rule["paths"] = [normalize_relative_path(path) for path in paths]
        if "help_url" in rule:
            _require_https(_require_string(rule, "help_url", f"compatibility_rules[{index}]"), f"compatibility_rules[{index}].help_url")

    ignored = definition["ignored_patterns"]
    if not isinstance(ignored, list):
        raise ValidationError("ignored_patterns must be an array")
    normalized_ignored = [normalize_relative_path(pattern) for pattern in ignored]
    for pattern in normalized_ignored:
        folded_pattern = pattern.casefold()
        for managed_path in managed_paths:
            if fnmatchcase(managed_path.casefold(), folded_pattern):
                raise ValidationError(f"ignored pattern shadows managed path: {pattern}")
    definition["ignored_patterns"] = normalized_ignored
    return definition


def validate_release_window(definition: dict[str, object], now: datetime) -> None:
    """Reject a reviewed definition that is already expired at signing time."""
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValidationError("signing time must be timezone-aware")
    generated_at = _utc_timestamp(str(definition["generated_at"]), "generated_at")
    expires_at = _utc_timestamp(str(definition["expires_at"]), "expires_at")
    signing_time = now.astimezone(timezone.utc)
    if generated_at > signing_time:
        raise ValidationError("release definition is not active yet")
    if expires_at <= signing_time:
        raise ValidationError("release definition is expired")
