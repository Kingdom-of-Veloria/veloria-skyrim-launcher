import hashlib
import json
import os
from pathlib import Path

import pytest

from veloria_manifest.generator import build_manifest, canonical_json_bytes, sha256_file
from veloria_manifest.validation import ValidationError


def definition_for(path: str = "Data/Veloria/sample-core.txt") -> dict:
    return {
        "schema_version": "2.0.0",
        "release_id": "veloria-staging-2026.08.03.1",
        "generated_at": "2026-08-03T12:00:00Z",
        "expires_at": "2026-08-10T12:00:00Z",
        "minimum_launcher_version": "0.1.2",
        "runtime": {"skyrim": "1.6.1170.0", "skse": "2.2.6"},
        "game_server": {"host": "74.208.126.158", "port": 7777},
        "authentication": {"ticket_endpoint": "https://account.kingdomsofveloria.com/auth/game-ticket"},
        "signing_key_id": "veloria-launcher-2026-01",
        "managed_assets": [{
            "id": "veloria.sample-core", "name": "Sample", "version": "1.0.0",
            "path": path, "policy": "managed-strict", "required": True,
            "download_url": "https://cdn.kingdomsofveloria.com/sample-core.txt",
            "redistribution": "veloria-owned", "license_reference": "LICENSE",
        }],
        "compatibility_rules": [{
            "id": "compat.example", "name": "Example", "paths": ["Data/SKSE/Plugins/Example.dll"],
            "method": "presence", "severity": "warning", "message": "Known conflict.",
            "help_url": "https://kingdomsofveloria.com/help/example",
        }],
        "ignored_patterns": ["Data/Visuals/**"],
    }


def write_asset(root: Path, relative: str, content: bytes = b"Veloria sample asset\n") -> Path:
    target = root.joinpath(*relative.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    return target


def test_sha256_file_returns_real_digest_and_size(tmp_path: Path) -> None:
    content = b"Veloria sample asset\n"
    asset = write_asset(tmp_path, "asset.bin", content)
    digest, size = sha256_file(asset)
    assert digest == hashlib.sha256(content).hexdigest()
    assert size == len(content)


def test_build_manifest_hashes_only_explicit_managed_assets(tmp_path: Path) -> None:
    content = b"managed"
    write_asset(tmp_path, "Data/Veloria/sample-core.txt", content)
    unlisted = write_asset(tmp_path, "Data/Veloria/not-listed.dll", b"unlisted")
    manifest = build_manifest(definition_for(), tmp_path)
    asset = manifest["assets"][0]
    assert asset["sha256"] == hashlib.sha256(content).hexdigest()
    assert asset["size"] == len(content)
    assert "not-listed" not in json.dumps(manifest)
    assert unlisted.exists()


def test_build_manifest_rejects_missing_asset(tmp_path: Path) -> None:
    with pytest.raises(ValidationError, match="missing managed asset"):
        build_manifest(definition_for(), tmp_path)


def test_build_manifest_rejects_symlink_asset(tmp_path: Path) -> None:
    outside = tmp_path.parent / f"{tmp_path.name}-outside.txt"
    outside.write_bytes(b"outside")
    target = tmp_path / "Data" / "Veloria" / "sample-core.txt"
    target.parent.mkdir(parents=True)
    try:
        os.symlink(outside, target)
    except OSError:
        pytest.skip("symlink creation is unavailable on this Windows account")
    with pytest.raises(ValidationError, match="symlink"):
        build_manifest(definition_for(), tmp_path)


def test_build_manifest_is_deterministic_and_preserves_nonmanaged_rules(tmp_path: Path) -> None:
    write_asset(tmp_path, "Data/Veloria/sample-core.txt")
    first = definition_for()
    second = {key: first[key] for key in reversed(first)}
    manifest_a = build_manifest(first, tmp_path)
    manifest_b = build_manifest(second, tmp_path)
    assert canonical_json_bytes(manifest_a) == canonical_json_bytes(manifest_b)
    assert manifest_a["compatibility_rules"] == first["compatibility_rules"]
    assert manifest_a["ignored_patterns"] == first["ignored_patterns"]
    assert manifest_a["game_server"] == {"host": "74.208.126.158", "port": 7777}
