from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from launcher.scripts.local_test_capsule import build_local_test_capsule
from veloria_manifest.signing import verify_detached


def test_private_material_audit_allows_security_source_names_but_rejects_credentials(
    tmp_path: Path,
) -> None:
    release = tmp_path / "release"
    release.mkdir()
    for relative in (
        "backend/dist/security/passwords.js",
        "backend/dist/admission/consume-ticket.d.ts",
        "backend/dist/security/game-ticket-policy.js",
    ):
        target = release / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("compiled source", encoding="utf-8")

    root = Path(__file__).resolve().parents[2]
    module = root / "launcher" / "scripts" / "LocalReleaseAudit.psm1"
    probe = tmp_path / "probe.ps1"
    probe.write_text(
        "param([string]$Module,[string]$Release)\n"
        "Import-Module -Name $Module -Force\n"
        "@(Get-VeloriaPrivateMaterial -ReleaseRoot $Release).Count\n",
        encoding="utf-8",
    )
    powershell = shutil.which("powershell") or "powershell"

    clean = subprocess.run(
        [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(probe),
         "-Module", str(module), "-Release", str(release)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert clean.returncode == 0, clean.stderr
    assert clean.stdout.strip() == "0"

    (release / "credentials.json").write_text("{}", encoding="utf-8")
    unsafe = subprocess.run(
        [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(probe),
         "-Module", str(module), "-Release", str(release)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert unsafe.returncode == 0, unsafe.stderr
    assert unsafe.stdout.strip() == "1"


def test_tauri_packages_the_graphical_launcher_as_the_default_binary() -> None:
    cargo_toml = (Path(__file__).parents[1] / "src-tauri" / "Cargo.toml").read_text(
        encoding="utf-8"
    )

    assert 'default-run = "veloria-launcher"' in cargo_toml


def _client_package(root: Path) -> Path:
    files = root / "files"
    assets = {
        "Data/Platform/Plugins/VeloriaBridge-settings.txt": b"backendOrigin=http://127.0.0.1:33080\n",
        "Data/Platform/Plugins/VeloriaBridge.js": b"export const localTest = true;\n",
    }
    inventory = []
    for relative, payload in assets.items():
        target = files.joinpath(*relative.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(payload)
        inventory.append({
            "path": relative,
            "sha256": hashlib.sha256(payload).hexdigest(),
            "size": len(payload),
            "sourceDateEpoch": 1_723_168_800,
        })
    (files / "package-inventory.json").write_text(json.dumps({
        "schemaVersion": 1,
        "profileId": "veloria-staff-alpha-base-v1",
        "sourceDateEpoch": 1_723_168_800,
        "packageSha256": hashlib.sha256(json.dumps(inventory).encode()).hexdigest(),
        "files": inventory,
    }), encoding="utf-8")
    return files


def _prerequisite_package(root: Path) -> Path:
    package = root / "prerequisite"
    archive = package / "skymp-client.zip"
    package.mkdir(parents=True)
    archive.write_bytes(b"signed-skymp-archive")
    files = [
        {"path": "Data/Platform/Plugins/skymp5-client.js", "size": 3, "sha256": "a" * 64},
        {"path": "Data/Platform/Plugins/skymp5-client-settings.txt", "size": 4, "sha256": "b" * 64},
        {"path": "Data/Veloria/Licenses/SkyMP.txt", "size": 5, "sha256": "c" * 64},
    ]
    (package / "prerequisite-inventory.json").write_text(json.dumps({
        "schemaVersion": 1,
        "componentId": "skymp-client",
        "version": "d85f18d8",
        "redistribution": "gpl-3.0",
        "sourceRevision": "d85f18d808f877401c4e20484d2c2f6f73cf9caa",
        "sourceUrl": "https://github.com/skyrim-multiplayer/skymp",
        "archiveSha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
        "archiveSize": archive.stat().st_size,
        "files": files,
    }, sort_keys=True), encoding="utf-8")
    return package


def _runtime_bundle(root: Path, component_id: str, entry_point: str) -> Path:
    bundle = root / component_id
    target = bundle.joinpath(*entry_point.split("/"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(f"export const component = '{component_id}';\n", encoding="utf-8")
    payload = target.read_bytes()
    (bundle / "runtime-inventory.json").write_text(json.dumps({
        "schemaVersion": 1,
        "componentId": component_id,
        "entryPoint": entry_point,
        "files": [{
            "path": entry_point,
            "sha256": hashlib.sha256(payload).hexdigest(),
            "size": len(payload),
        }],
    }, sort_keys=True), encoding="utf-8")
    return bundle


def test_capsule_is_signed_loopback_bounded_and_contains_only_veloria_files(tmp_path: Path) -> None:
    files = _client_package(tmp_path)
    release = tmp_path / "release"

    result = build_local_test_capsule(
        files_root=files,
        output_directory=release,
        source_date_epoch=1_723_168_800,
    )

    manifest_bytes = (release / "manifest-v2.json").read_bytes()
    signature = (release / "manifest-v2.sig").read_bytes()
    profile = json.loads((release / "local-test-profile.json").read_text(encoding="utf-8"))
    manifest = json.loads(manifest_bytes)
    public_key = Ed25519PublicKey.from_public_bytes(base64.b64decode(profile["verifyingKey"]))
    assert verify_detached(manifest_bytes, signature, public_key)
    assert result["assetCount"] == 2
    assert manifest["minimum_launcher_version"] == "0.0.38"
    assert profile["label"] == "LOCAL STAFF TEST"
    assert profile["apiOrigin"] == "http://127.0.0.1:33080/"
    assert profile["websocketOrigin"] == "ws://127.0.0.1:33080/"
    assert profile["manifestUrl"] == "http://127.0.0.1:33081/manifest-v2.json"
    generated = datetime.fromisoformat(manifest["generated_at"].replace("Z", "+00:00"))
    expires = datetime.fromisoformat(manifest["expires_at"].replace("Z", "+00:00"))
    assert generated.tzinfo == timezone.utc
    assert expires > generated
    assert (expires - generated).total_seconds() <= 24 * 60 * 60
    assert all(asset["redistribution"] == "veloria-owned" for asset in manifest["assets"])
    assert all(asset["download_url"].startswith("http://127.0.0.1:33081/files/") for asset in manifest["assets"])
    for asset in manifest["assets"]:
        payload = files.joinpath(*asset["path"].split("/")).read_bytes()
        assert asset["size"] == len(payload)
        assert asset["sha256"] == hashlib.sha256(payload).hexdigest()
    assert not any("private" in path.name.lower() or path.suffix == ".pem" for path in release.rglob("*"))


def test_private_material_is_removed_after_injected_failure(tmp_path: Path) -> None:
    files = _client_package(tmp_path)
    release = tmp_path / "failed-release"

    with pytest.raises(RuntimeError, match="injected_capsule_failure"):
        build_local_test_capsule(
            files_root=files,
            output_directory=release,
            source_date_epoch=1_723_168_800,
            failure_hook=lambda: (_ for _ in ()).throw(RuntimeError("injected_capsule_failure")),
        )

    assert not release.exists()
    assert not any(path.suffix == ".pem" for path in tmp_path.rglob("*"))


def test_capsule_signs_the_gpl_prerequisite_bundle_without_reclassifying_veloria_assets(
    tmp_path: Path,
) -> None:
    files = _client_package(tmp_path)
    prerequisite = _prerequisite_package(tmp_path)
    release = tmp_path / "release-with-prerequisite"
    build_local_test_capsule(
        files_root=files,
        prerequisite_package_root=prerequisite,
        output_directory=release,
        source_date_epoch=1_723_168_800,
    )
    manifest = json.loads((release / "manifest-v2.json").read_text(encoding="utf-8"))
    assert all(asset["redistribution"] == "veloria-owned" for asset in manifest["assets"])
    assert manifest["prerequisite_bundles"][0]["redistribution"] == "gpl-3.0"
    assert manifest["prerequisite_bundles"][0]["download_url"] == (
        "http://127.0.0.1:33081/packages/skymp-client.zip"
    )
    assert (release / "packages" / "skymp-client.zip").read_bytes() == b"signed-skymp-archive"


def test_capsule_rejects_tampered_or_extra_prerequisite_package_files(tmp_path: Path) -> None:
    files = _client_package(tmp_path)
    prerequisite = _prerequisite_package(tmp_path)
    (prerequisite / "extra.dll").write_bytes(b"unexpected")
    with pytest.raises(ValueError, match="prerequisite_package_invalid"):
        build_local_test_capsule(
            files_root=files,
            prerequisite_package_root=prerequisite,
            output_directory=tmp_path / "release",
            source_date_epoch=1_723_168_800,
        )
    assert not (tmp_path / "release").exists()


def test_capsule_signs_runtime_bundle_ids_hashes_and_fixed_artifact_routes(tmp_path: Path) -> None:
    backend = _runtime_bundle(
        tmp_path, "veloria-local-backend", "backend/dist/local-staff/server.js"
    )
    skymp = _runtime_bundle(tmp_path, "skymp-server", "server/dist_back/skymp5-server.js")
    compose = tmp_path / "compose.yaml"
    compose.write_text("name: veloria-local-world\nservices: {}\n", encoding="utf-8")
    release = tmp_path / "release-runtime"

    build_local_test_capsule(
        files_root=_client_package(tmp_path),
        output_directory=release,
        source_date_epoch=1_723_168_800,
        backend_runtime_root=backend,
        skymp_server_root=skymp,
        compose_path=compose,
    )

    profile = json.loads((release / "local-test-profile.json").read_text(encoding="utf-8"))
    assert [record["componentId"] for record in profile["runtimeBundles"]] == [
        "local-world-compose", "skymp-server", "veloria-local-backend"
    ]
    assert all("path" not in record and len(record["sha256"]) == 64 for record in profile["runtimeBundles"])
    assert (release / "packages" / "veloria-local-backend.zip").is_file()
    assert (release / "packages" / "skymp-server.zip").is_file()
    assert (release / "packages" / "local-world-compose.yaml").is_file()
    manifest = json.loads((release / "manifest-v2.json").read_text(encoding="utf-8"))
    assert manifest["runtime_bundles"] == profile["runtimeBundles"]
    assert profile["artifactRoutes"] == [
        "/manifest-v2.json", "/manifest-v2.sig",
        "/files/Data/Platform/Plugins/VeloriaBridge-settings.txt",
        "/files/Data/Platform/Plugins/VeloriaBridge.js",
        "/packages/local-world-compose.yaml", "/packages/skymp-server.zip",
        "/packages/veloria-local-backend.zip",
    ]


def test_release_wrapper_keeps_production_trust_unchanged_and_audits_the_installer() -> None:
    root = Path(__file__).resolve().parents[2]
    wrapper = (root / "launcher" / "scripts" / "New-LocalTestRelease.ps1").read_text(encoding="utf-8")
    assert "v22.23.2" in wrapper
    assert "11.9.0" in wrapper
    assert "VELORIA_LOCAL_TEST_PROFILE_PATH" in wrapper
    assert "--features local-staff-test" in wrapper
    assert "audit-installer.ps1" in wrapper
    assert "manifest-v2.json" in wrapper
    assert "manifest-v2.sig" in wrapper
    assert "Get-FileHash" in wrapper
    assert "build-evidence.json" in wrapper
    assert "*.pem" in wrapper
    assert "build_skymp_client.py" in wrapper
    assert "build_backend_runtime.py" in wrapper
    assert "build_skymp_server.py" in wrapper
    assert "writeServerPackage" in wrapper
    assert "--prerequisite-package" in wrapper
    assert "--backend-runtime" in wrapper
    assert "--skymp-server" in wrapper
    assert "--compose" in wrapper
    assert "tauri-local-resources.json" in wrapper
    assert "local_release_working_root_cross_volume" in wrapper
    assert "local-release/" in wrapper
    assert "--bin local-world-host" not in wrapper
    assert "local-world-host-x86_64-pc-windows-msvc.exe" not in wrapper
    assert "Remove-Item -LiteralPath $sidecarStaged -Force" not in wrapper
    assert "local-world-runtime-inventory.json" in wrapper
    assert "runtimeInventorySha256" in wrapper
    assert "d85f18d808f877401c4e20484d2c2f6f73cf9caa" in wrapper
    assert "externalBin = @('binaries/local-world-host')" not in wrapper
    assert "& $node $pnpm --version" in wrapper
    assert "& $node $pnpm tauri build" in wrapper
    assert "$env:VELORIA_LOCAL_TEST_PROFILE_PATH = $profile" in wrapper
    assert wrapper.index("$env:PYTHONPATH = $repositoryRoot") < wrapper.index("build_skymp_server.py")
    build_rs = (root / "launcher" / "src-tauri" / "build.rs").read_text(encoding="utf-8")
    assert "VELORIA_LOCAL_WORLD_HOST_SHA256" not in build_rs
    assert "local-world-host-x86_64-pc-windows-msvc.exe" not in build_rs
    audit = (root / "launcher" / "scripts" / "Test-LocalLauncherRelease.ps1").read_text(
        encoding="utf-8"
    )
    assert "prerequisiteBundleCount" in audit
    assert "Kingdoms of Veloria Launcher_0.0.38_x64-setup.exe" in audit
    assert "runtimeInventorySha256" in audit
    assert "d85f18d808f877401c4e20484d2c2f6f73cf9caa" in audit

    installer_audit = (root / "launcher" / "scripts" / "audit-installer.ps1").read_text(
        encoding="utf-8"
    )
    assert "(?i)private|secret|ticket|password|pairing-code" not in installer_audit
    for forbidden_name in ("private-key", "session-ticket", "pairing-code", r"password\.txt", r"credentials\.json"):
        assert forbidden_name in installer_audit


@pytest.mark.skipif(shutil.which("powershell") is None, reason="PowerShell is required")
def test_release_evidence_hashes_the_expected_versioned_installer(tmp_path: Path) -> None:
    root = Path(__file__).resolve().parents[2]
    fixture = tmp_path / "repository"
    scripts = fixture / "launcher" / "scripts"
    scripts.mkdir(parents=True)
    shutil.copyfile(
        root / "launcher" / "scripts" / "New-LocalTestRelease.ps1",
        scripts / "New-LocalTestRelease.ps1",
    )
    (scripts / "audit-installer.ps1").write_text("exit 0\n", encoding="utf-8")
    (fixture / "launcher" / "public").mkdir(parents=True)
    (fixture / "launcher" / "public" / "manifest-v2.json").write_bytes(b"production manifest")
    (fixture / "launcher" / "public" / "manifest-v2.sig").write_bytes(b"production signature")
    (fixture / "ops" / "staff-alpha").mkdir(parents=True)
    (fixture / "ops" / "staff-alpha" / "compose.yaml").write_text("services: {}\n", encoding="utf-8")
    (fixture / "skymp-plugin" / "packaging").mkdir(parents=True)
    (fixture / "launcher" / "docs" / "open-source-notices").mkdir(parents=True)
    (fixture / "launcher" / "docs" / "open-source-notices" / "SkyMP.md").write_text(
        "notice", encoding="utf-8"
    )
    tools = fixture / "tools"
    tools.mkdir()
    node = tools / "node.cmd"
    node.write_text(
        "@echo off\n"
        "if \"%~1\"==\"--version\" echo v22.23.2& exit /b 0\n"
        "if \"%~2\"==\"--version\" echo 11.9.0& exit /b 0\n"
        "if \"%~2\"==\"tauri\" goto bundle\n"
        ":loop\n"
        "if \"%~1\"==\"\" exit /b 0\n"
        "if \"%~1\"==\"--output\" if not exist \"%~2\" mkdir \"%~2\"\n"
        "shift\n"
        "goto loop\n"
        ":bundle\n"
        "set \"bundle=src-tauri\\target\\release\\bundle\\nsis\"\n"
        "if not exist \"%bundle%\" mkdir \"%bundle%\"\n"
        "> \"%bundle%\\Kingdoms of Veloria Launcher_0.0.31_x64-setup.exe\" echo old\n"
        "> \"%bundle%\\Kingdoms of Veloria Launcher_0.0.32_x64-setup.exe\" echo old-two\n"
        "> \"%bundle%\\Kingdoms of Veloria Launcher_0.0.38_x64-setup.exe\" echo new\n",
        encoding="utf-8",
    )
    python = tools / "python.cmd"
    python.write_text(
        "@echo off\n"
        "set \"script=%~1\"\n"
        "set \"out=\"\n"
        ":loop\n"
        "if \"%~1\"==\"\" goto done\n"
        "if \"%~1\"==\"--output\" set \"out=%~2\"\n"
        "shift\n"
        "goto loop\n"
        ":done\n"
        "if not exist \"%out%\" mkdir \"%out%\"\n"
        "echo %script%| findstr /i \"build_backend_runtime.py\" >nul && mkdir \"%out%\\backend\" && > \"%out%\\backend\\server.js\" echo backend\n"
        "echo %script%| findstr /i \"build_skymp_server.py\" >nul && mkdir \"%out%\\server\" && > \"%out%\\server\\skymp5-server.js\" echo skymp\n"
        "echo %script%| findstr /i \"local_test_capsule.py\" >nul && > \"%out%\\local-test-profile.json\" echo {}\n"
        "exit /b 0\n",
        encoding="utf-8",
    )
    pnpm = tools / "pnpm.cmd"
    pnpm.write_text(
        "@echo off\n"
        "if \"%~1\"==\"--version\" echo 11.9.0& exit /b 0\n"
        "set \"bundle=src-tauri\\target\\release\\bundle\\nsis\"\n"
        "if not exist \"%bundle%\" mkdir \"%bundle%\"\n"
        "> \"%bundle%\\Kingdoms of Veloria Launcher_0.0.31_x64-setup.exe\" echo old\n"
        "> \"%bundle%\\Kingdoms of Veloria Launcher_0.0.32_x64-setup.exe\" echo old-two\n"
        "> \"%bundle%\\Kingdoms of Veloria Launcher_0.0.38_x64-setup.exe\" echo new\n",
        encoding="utf-8",
    )
    (fixture / "launcher" / "src-tauri" / "target" / "release").mkdir(parents=True)
    cargo = tools / "cargo.cmd"
    cargo.write_text(
        "@echo off\n"
        "> target\\release\\local-world-host.exe echo local-world-host\n",
        encoding="utf-8",
    )
    skyrim = fixture / "Skyrim"
    skyrim.mkdir()
    working_root = tmp_path / "external-build-work"
    source_cache = tmp_path / "skymp-source-cache"
    source_cache.mkdir()

    result = subprocess.run(
        [
            shutil.which("powershell") or "powershell",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(scripts / "New-LocalTestRelease.ps1"),
            "-NodePath",
            str(node),
            "-PnpmPath",
            str(pnpm),
            "-PythonPath",
            str(python),
            "-SkyrimRoot",
            str(skyrim),
            "-WorkingRoot",
            str(working_root),
            "-SkyMpSourceCache",
            str(source_cache),
        ],
        cwd=fixture,
        env={**os.environ, "PATH": f"{tools}{os.pathsep}{os.environ.get('PATH', '')}"},
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr
    evidence = json.loads(
        (working_root / "local-release" / "build-evidence.json").read_text()
    )
    expected_installer = fixture.joinpath(
        "launcher", "src-tauri", "target", "release", "bundle", "nsis",
        "Kingdoms of Veloria Launcher_0.0.38_x64-setup.exe",
    )
    assert evidence["installerSha256"] == hashlib.sha256(expected_installer.read_bytes()).hexdigest()
    assert "--source-cache" in (scripts / "New-LocalTestRelease.ps1").read_text(encoding="utf-8")
