import json
import shutil
import subprocess
from pathlib import Path


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
LAUNCHER_ROOT = REPOSITORY_ROOT / "launcher"


def copy_launcher(tmp_path: Path) -> Path:
    destination = tmp_path / "launcher"
    shutil.copytree(
        LAUNCHER_ROOT,
        destination,
        ignore=shutil.ignore_patterns("node_modules", "dist", "target", "gen"),
    )
    return destination


def run_powershell(script: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    executable = shutil.which("powershell.exe") or shutil.which("pwsh")
    if executable is None:
        raise RuntimeError("PowerShell is required for launcher release preparation tests")
    return subprocess.run(
        [executable, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script), *arguments],
        capture_output=True,
        check=False,
        text=True,
    )


def test_installer_audit_requires_the_game_link_client(tmp_path: Path) -> None:
    launcher = copy_launcher(tmp_path)
    (launcher / "src-tauri" / "src" / "admission.rs").unlink()

    result = run_powershell(launcher / "scripts" / "audit-installer.ps1")

    assert result.returncode == 1
    assert "src-tauri\\src\\admission.rs" in (result.stdout + result.stderr)


def test_installer_audit_accepts_the_device_code_launcher_without_a_plaintext_handoff(tmp_path: Path) -> None:
    launcher = copy_launcher(tmp_path)

    result = run_powershell(launcher / "scripts" / "audit-installer.ps1")

    assert result.returncode == 0, result.stdout + result.stderr
    assert "VELORIA_INSTALLER_AUDIT_OK" in result.stdout


def test_staging_contract_can_be_audited_offline_without_the_legacy_ticket_route() -> None:
    result = run_powershell(
        LAUNCHER_ROOT / "scripts" / "check-staging-contract.ps1",
        "-ContractOnly",
    )

    assert result.returncode == 0, result.stdout + result.stderr
    report = json.loads(result.stdout)
    assert report == [
        {"endpoint": "login", "method": "POST", "path": "/auth/launcher/login"},
        {"endpoint": "refresh", "method": "POST", "path": "/auth/launcher/refresh"},
        {
            "endpoint": "admissionApproval",
            "method": "POST",
            "path": "/auth/launcher/skymp-admission/approve",
        },
    ]
