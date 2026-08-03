import copy

import pytest

from veloria_manifest.validation import (
    ValidationError,
    normalize_relative_path,
    validate_definition,
)


def valid_definition() -> dict:
    return {
        "schema_version": "2.0.0",
        "release_id": "veloria-staging-2026.08.03.1",
        "generated_at": "2026-08-03T12:00:00Z",
        "expires_at": "2026-08-10T12:00:00Z",
        "minimum_launcher_version": "0.1.2",
        "runtime": {"skyrim": "1.6.1170.0", "skse": "2.2.6"},
        "game_server": {"host": "74.208.126.158", "port": 7777},
        "authentication": {
            "ticket_endpoint": "https://account.kingdomsofveloria.com/auth/game-ticket"
        },
        "signing_key_id": "veloria-launcher-2026-01",
        "managed_assets": [
            {
                "id": "veloria.sample-core",
                "name": "Veloria Sample Core",
                "version": "1.0.0",
                "path": "Data/Veloria/sample-core.txt",
                "policy": "managed-strict",
                "required": True,
                "download_url": "https://cdn.kingdomsofveloria.com/sample-core.txt",
                "redistribution": "veloria-owned",
                "license_reference": "LICENSE",
            }
        ],
        "compatibility_rules": [
            {
                "id": "compat.example",
                "name": "Example compatibility check",
                "paths": ["Data/SKSE/Plugins/Example.dll"],
                "method": "presence",
                "severity": "warning",
                "message": "Example.dll may conflict with multiplayer.",
                "help_url": "https://kingdomsofveloria.com/help/example",
            }
        ],
        "ignored_patterns": ["Data/Visuals/**"],
    }


@pytest.mark.parametrize(
    "unsafe",
    ["", "/absolute", "C:/escape", "C:\\escape", "\\\\server\\share", ".", "Data/./x", "../x", "Data/../x", "Data/x/", "Data/\x00x"],
)
def test_normalize_relative_path_rejects_unsafe_paths(unsafe: str) -> None:
    with pytest.raises(ValidationError):
        normalize_relative_path(unsafe)


def test_normalize_relative_path_uses_manifest_slashes() -> None:
    assert normalize_relative_path("Data\\SKSE\\Plugins\\Example.dll") == "Data/SKSE/Plugins/Example.dll"


def test_validate_definition_normalizes_without_mutating_input() -> None:
    definition = valid_definition()
    definition["managed_assets"][0]["path"] = "Data\\Veloria\\sample-core.txt"
    original = copy.deepcopy(definition)
    result = validate_definition(definition)
    assert definition == original
    assert result["managed_assets"][0]["path"] == "Data/Veloria/sample-core.txt"


def test_validate_definition_rejects_case_insensitive_path_collision() -> None:
    definition = valid_definition()
    duplicate = copy.deepcopy(definition["managed_assets"][0])
    duplicate["id"] = "veloria.duplicate"
    duplicate["path"] = "data/veloria/SAMPLE-core.txt"
    definition["managed_assets"].append(duplicate)
    with pytest.raises(ValidationError, match="duplicate managed path"):
        validate_definition(definition)


def test_validate_definition_rejects_missing_redistribution_metadata() -> None:
    definition = valid_definition()
    del definition["managed_assets"][0]["license_reference"]
    with pytest.raises(ValidationError, match="license_reference"):
        validate_definition(definition)


def test_validate_definition_rejects_non_https_urls() -> None:
    definition = valid_definition()
    definition["managed_assets"][0]["download_url"] = "http://cdn.example.invalid/file"
    with pytest.raises(ValidationError, match="HTTPS"):
        validate_definition(definition)


def test_validate_definition_rejects_ignored_shadow_of_managed_file() -> None:
    definition = valid_definition()
    definition["ignored_patterns"] = ["Data/Veloria/sample-core.txt"]
    with pytest.raises(ValidationError, match="shadows managed"):
        validate_definition(definition)


def test_validate_definition_rejects_wildcard_ignored_shadow() -> None:
    definition = valid_definition()
    definition["ignored_patterns"] = ["Data/**"]
    with pytest.raises(ValidationError, match="shadows managed"):
        validate_definition(definition)


def test_validate_definition_rejects_invalid_or_reversed_timestamps() -> None:
    invalid = valid_definition()
    invalid["generated_at"] = "not-a-timestamp"
    with pytest.raises(ValidationError, match="UTC timestamp"):
        validate_definition(invalid)
    reversed_dates = valid_definition()
    reversed_dates["expires_at"] = "2026-08-02T12:00:00Z"
    with pytest.raises(ValidationError, match="later than generated_at"):
        validate_definition(reversed_dates)


@pytest.mark.parametrize("forbidden", ["ticket", "service_secret", "skymp_profile_id", "database_url"])
def test_validate_definition_rejects_forbidden_fields(forbidden: str) -> None:
    definition = valid_definition()
    definition["runtime"][forbidden] = "secret"
    with pytest.raises(ValidationError, match="forbidden field"):
        validate_definition(definition)
