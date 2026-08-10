import json
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from test_generator import definition_for, write_asset
from veloria_manifest.cli import main


def write_key(path: Path) -> None:
    path.write_bytes(Ed25519PrivateKey.generate().private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))


def test_generate_command_writes_manifest_and_detached_signature(tmp_path: Path) -> None:
    staging = tmp_path / "staging"
    write_asset(staging, "Data/Veloria/sample-core.txt")
    definition = tmp_path / "definition.json"
    definition.write_text(json.dumps(definition_for()), encoding="utf-8")
    key = tmp_path / "private.pem"
    write_key(key)
    manifest = tmp_path / "out" / "manifest.json"
    signature = tmp_path / "out" / "manifest.json.sig"
    result = main([
        "generate", "--definition", str(definition), "--staging-root", str(staging),
        "--private-key", str(key), "--output", str(manifest),
        "--signature-output", str(signature),
    ])
    assert result == 0
    assert manifest.read_bytes().startswith(b'{"assets":')
    assert len(signature.read_bytes()) == 64


def test_generate_command_leaves_no_partial_outputs_on_failure(tmp_path: Path, capsys) -> None:
    staging = tmp_path / "staging"
    staging.mkdir()
    definition = tmp_path / "definition.json"
    definition.write_text(json.dumps(definition_for()), encoding="utf-8")
    key = tmp_path / "private.pem"
    write_key(key)
    manifest = tmp_path / "manifest.json"
    signature = tmp_path / "manifest.json.sig"
    result = main([
        "generate", "--definition", str(definition), "--staging-root", str(staging),
        "--private-key", str(key), "--output", str(manifest),
        "--signature-output", str(signature),
    ])
    assert result != 0
    assert not manifest.exists()
    assert not signature.exists()
    assert "missing managed asset" in capsys.readouterr().err


def test_generate_command_refuses_an_expired_release_definition(tmp_path: Path, capsys) -> None:
    staging = tmp_path / "staging"
    write_asset(staging, "Data/Veloria/sample-core.txt")
    release = definition_for()
    release["generated_at"] = "2000-01-01T00:00:00Z"
    release["expires_at"] = "2000-01-02T00:00:00Z"
    definition = tmp_path / "definition.json"
    definition.write_text(json.dumps(release), encoding="utf-8")
    key = tmp_path / "private.pem"
    write_key(key)
    manifest = tmp_path / "manifest.json"
    signature = tmp_path / "manifest.json.sig"

    result = main([
        "generate", "--definition", str(definition), "--staging-root", str(staging),
        "--private-key", str(key), "--output", str(manifest),
        "--signature-output", str(signature),
    ])

    assert result == 2
    assert not manifest.exists()
    assert not signature.exists()
    assert "expired" in capsys.readouterr().err


def test_generate_command_refuses_a_release_window_that_has_not_started(tmp_path: Path, capsys) -> None:
    staging = tmp_path / "staging"
    write_asset(staging, "Data/Veloria/sample-core.txt")
    release = definition_for()
    release["generated_at"] = "2099-01-01T00:00:00Z"
    release["expires_at"] = "2099-01-02T00:00:00Z"
    definition = tmp_path / "definition.json"
    definition.write_text(json.dumps(release), encoding="utf-8")
    key = tmp_path / "private.pem"
    write_key(key)
    manifest = tmp_path / "manifest.json"
    signature = tmp_path / "manifest.json.sig"

    result = main([
        "generate", "--definition", str(definition), "--staging-root", str(staging),
        "--private-key", str(key), "--output", str(manifest),
        "--signature-output", str(signature),
    ])

    assert result == 2
    assert not manifest.exists()
    assert not signature.exists()
    assert "not active yet" in capsys.readouterr().err
