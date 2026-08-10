from pathlib import Path
import shutil
import subprocess


ROOT = Path(__file__).resolve().parents[1]


def test_ci_verifies_the_skymp_plugin_with_the_pinned_toolchain() -> None:
    workflow = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")

    assert "skymp-plugin:" in workflow
    assert "name: SkyMP plugin" in workflow
    assert "working-directory: skymp-plugin" in workflow
    assert "version: 11.9.0" in workflow
    assert "node-version: 22" in workflow
    assert "cache-dependency-path: |" in workflow
    assert "backend/pnpm-lock.yaml" in workflow
    assert "name: Install backend dependencies" in workflow
    assert "working-directory: backend" in workflow
    assert "name: Build backend adapter dependency" in workflow
    assert "pnpm install --frozen-lockfile" in workflow
    assert "repository: skyrim-multiplayer/skymp" in workflow
    assert "ref: d85f18d808f877401c4e20484d2c2f6f73cf9caa" in workflow
    assert "SKYMP_SOURCE_DIR:" in workflow
    assert "pnpm probe:sdk" in workflow
    assert "pnpm build" in workflow
    assert "pnpm test" in workflow


def test_disposable_services_are_loopback_only_and_health_checked() -> None:
    compose = (ROOT / "ops" / "staff-alpha" / "compose.yaml").read_text(encoding="utf-8")

    assert "mariadb:11.4" in compose
    assert "redis:7.4-alpine" in compose
    assert '"127.0.0.1:${VELORIA_MARIADB_PORT:-33306}:3306"' in compose
    assert '"127.0.0.1:${VELORIA_REDIS_PORT:-36379}:6379"' in compose
    assert compose.count("healthcheck:") == 2
    assert "MARIADB_PASSWORD: ${VELORIA_DB_PASSWORD:?" in compose
    assert "MARIADB_PASSWORD: veloria" not in compose


def test_local_environment_generation_keeps_runtime_state_ignored() -> None:
    ignored = (ROOT / ".gitignore").read_text(encoding="utf-8")
    script = (ROOT / "ops" / "staff-alpha" / "New-LocalStaffAlpha.ps1").read_text(encoding="utf-8")

    assert ".staff-alpha/" in ignored
    assert "RandomNumberGenerator" in script
    assert "runtime.env" in script
    assert "docker compose" in script
    assert "ConvertTo-Json" in script
    assert "VELORIA_DB_PASSWORD=veloria" not in script


def test_local_environment_generator_runs_on_available_powershell() -> None:
    powershell = shutil.which("pwsh") or shutil.which("powershell.exe")
    assert powershell is not None
    result = subprocess.run(
        [
            powershell,
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(ROOT / "ops" / "staff-alpha" / "New-LocalStaffAlpha.ps1"),
            "-SkipStart",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert (ROOT / ".staff-alpha" / "runtime.env").is_file()


def test_migration_and_restore_rehearsal_are_fail_closed() -> None:
    package = (ROOT / "backend" / "package.json").read_text(encoding="utf-8")
    migration = (ROOT / "backend" / "scripts" / "run-migrations.mjs").read_text(encoding="utf-8")
    rehearsal = (ROOT / "ops" / "staff-alpha" / "Invoke-BackupRestoreRehearsal.ps1").read_text(
        encoding="utf-8"
    )

    assert '"db:migrate"' in package
    assert "runMigrations" in migration
    assert "migrationsDirectory" in migration
    assert "migration_failed" in migration
    assert "pool.end" in migration
    assert "veloria_restore_" in rehearsal
    assert "Get-FileHash" in rehearsal
    assert "sourceTableCount" in rehearsal
    assert "restoredTableCount" in rehearsal
    assert "DROP DATABASE" in rehearsal
    assert "^[a-z0-9_]+$" in rehearsal
    assert "ConvertTo-Json" in rehearsal


def test_local_canary_is_disabled_bounded_and_uses_exact_capabilities() -> None:
    script = (ROOT / "ops" / "staff-alpha" / "Initialize-LocalCanary.ps1").read_text(encoding="utf-8")
    sql = (ROOT / "ops" / "staff-alpha" / "sql" / "local-canary.sql").read_text(encoding="utf-8")

    assert "veloria_staff_alpha" in script
    assert "staff_alpha_database_invalid" in script
    assert "canaryStatus" in script
    assert "cohortCount" in script
    assert "status, public_name" in sql
    assert "'disabled'" in sql
    assert sql.count("@alice_id") >= 4
    assert sql.count("@bob_id") >= 4
    for capability in (
        "admission",
        "actions",
        "economy.transfer",
        "events",
        "inventory.mutate",
        "world-drop.claim",
        "world-cells.lease",
        "world-cells.mutate",
    ):
        assert capability in sql
    assert "bridge_channel_credentials" not in sql


def test_signing_rehearsal_is_ephemeral_and_never_overwrites_launcher_trust() -> None:
    script = (ROOT / "ops" / "staff-alpha" / "Invoke-TestSigningRehearsal.ps1").read_text(
        encoding="utf-8"
    )
    helper = (ROOT / "ops" / "staff-alpha" / "rehearsal_signing.py").read_text(encoding="utf-8")

    assert "rehearsalOnly" in script
    assert "launcherTrusted = $false" in script
    assert "AddHours(1)" in script
    assert "veloria-rehearsal-ephemeral-v1" in script
    assert "Remove-Item -LiteralPath $privateKeyPath" in script
    assert "launcher\\public" not in script.lower()
    assert "Ed25519PrivateKey.generate" in helper
    assert "verify_detached" in helper


def test_automated_playtest_requires_every_authoritative_acceptance_signal() -> None:
    script = (ROOT / "ops" / "staff-alpha" / "Invoke-AutomatedPlaytest.ps1").read_text(
        encoding="utf-8"
    )

    for test_file in (
        "two-player-vertical-slice.test.ts",
        "restart-recovery.test.ts",
        "world-cell-fencing.test.ts",
        "event-recovery.test.ts",
        "no-speculative-state.test.ts",
        "event-tamper.test.ts",
        "local_test_vertical_slice",
        "local-launcher-vertical-slice.test.ts",
    ):
        assert test_file in script
    for signal in (
        "twoPlayer",
        "responseLossIdempotency",
        "reconnectRecovery",
        "economyConservation",
        "inventoryConservation",
        "worldCellFencing",
        "orderedEventRecovery",
        "noSpeculativeMutation",
        "localLauncherSelectToPair",
        "thirdPartyFilesUnchanged",
        "veloriaRepairAtomic",
        "gameLinkSingleUse",
    ):
        assert signal in script
    assert "humanPlaytestComplete = $false" in script
    assert "Get-Command -Name 'cargo'" in script
    assert "$launcherRoot" in script


def test_operator_handoff_separates_automated_and_human_release_gates() -> None:
    operations = (ROOT / "ops" / "staff-alpha" / "README.md").read_text(encoding="utf-8")
    playtest = (ROOT / "skymp-plugin" / "docs" / "staff-playtest.md").read_text(encoding="utf-8")

    for command in (
        "New-LocalStaffAlpha.ps1",
        "run-migrations.mjs",
        "Invoke-BackupRestoreRehearsal.ps1",
        "Initialize-LocalCanary.ps1",
        "write-package.mjs",
        "Invoke-TestSigningRehearsal.ps1",
        "Invoke-AutomatedPlaytest.ps1",
    ):
        assert command in operations
    assert "does not authorize production" in operations.lower()
    assert "approved launcher signing key" in operations.lower()
    assert "two physical windows pcs" in operations.lower()
    assert "does not replace" in playtest.lower()
    assert "automated rehearsal" in playtest.lower()


def test_local_staff_credentials_are_prompted_without_echo_and_never_persisted() -> None:
    wrapper = (ROOT / "ops" / "staff-alpha" / "Set-LocalStaffCredentials.ps1").read_text(
        encoding="utf-8"
    )
    cli = (ROOT / "backend" / "scripts" / "provision-local-staff.mjs").read_text(
        encoding="utf-8"
    )

    assert "Read-Host -AsSecureString" in wrapper
    assert wrapper.count("Read-Host -AsSecureString") == 2
    assert "SecureStringToBSTR" in wrapper
    assert "ZeroFreeBSTR" in wrapper
    assert "finally" in wrapper
    assert "RedirectStandardInput" in wrapper
    assert "UseShellExecute = $false" in wrapper
    assert "Staff Alice" in wrapper
    assert "Staff Bob" in wrapper
    assert "Password" not in wrapper.split("param(", 1)[1].split(")", 1)[0]
    assert "UserInteractive" in wrapper
    assert "veloria_staff_alpha" in wrapper
    assert "127.0.0.1" in wrapper
    assert "33306" in wrapper
    assert "password_hash" not in wrapper.lower()
    assert "Set-Content" not in wrapper
    assert "process.stdin" in cli
    assert "createDatabasePool" in cli
    assert "provisionLocalStaff" in cli
