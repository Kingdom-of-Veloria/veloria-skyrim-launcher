from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from launcher.scripts.build_backend_runtime import build_backend_runtime


class FakeRunner:
    def __init__(self, *, create_entrypoint: bool = True) -> None:
        self.create_entrypoint = create_entrypoint
        self.calls: list[tuple[str, ...]] = []

    def __call__(self, argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        self.calls.append(tuple(argv))
        cwd = Path(str(kwargs["cwd"]))
        if "build" in argv and self.create_entrypoint:
            entrypoint = cwd / "dist" / "local-staff" / "server.js"
            entrypoint.parent.mkdir(parents=True, exist_ok=True)
            entrypoint.write_text("export const local = true;\n", encoding="utf-8")
        if "install" in argv:
            destination = cwd
            (destination / "node_modules" / "fastify").mkdir(parents=True)
            (destination / "node_modules" / "fastify" / "package.json").write_text(
                '{"name":"fastify","version":"5.6.2"}', encoding="utf-8"
            )
            (destination / "node_modules" / ".bin").mkdir()
            (destination / "node_modules" / ".bin" / "tool.cmd").write_text(
                r"C:\private\build\tool.js", encoding="utf-8"
            )
            (destination / "node_modules" / ".modules.yaml").write_text(
                r"storeDir: C:\private\pnpm", encoding="utf-8"
            )
            (destination / "package.json").write_text(
                '{"name":"@kingdoms-of-veloria/account-api","version":"0.1.0"}',
                encoding="utf-8",
            )
        return subprocess.CompletedProcess(argv, 0, "", "")


def _backend(root: Path) -> Path:
    backend = root / "backend"
    backend.mkdir()
    (backend / "package.json").write_text(
        '{"name":"@kingdoms-of-veloria/account-api","version":"0.1.0"}',
        encoding="utf-8",
    )
    (backend / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
    (backend / "scripts").mkdir()
    (backend / "scripts" / "run-migrations.mjs").write_text(
        "export const migrations = true;\n", encoding="utf-8"
    )
    (backend / "scripts" / "provision-local-bridge.mjs").write_text(
        "export const bridge = true;\n", encoding="utf-8"
    )
    (backend / "scripts" / "seed-local-canary.mjs").write_text(
        "export const seed = true;\n", encoding="utf-8"
    )
    (backend / "scripts" / "provision-local-staff.mjs").write_text(
        "export const staff = true;\n", encoding="utf-8"
    )
    (root / "ops" / "staff-alpha" / "sql").mkdir(parents=True)
    (root / "ops" / "staff-alpha" / "sql" / "local-canary.sql").write_text(
        "INSERT INTO accounts VALUES ('StaffAlice'), ('StaffBob');\n", encoding="utf-8"
    )
    (backend / "src" / "db" / "migrations").mkdir(parents=True)
    (backend / "src" / "db" / "migrations" / "001_accounts.sql").write_text(
        "SELECT 1;\n", encoding="utf-8"
    )
    return backend


def test_backend_bundle_is_deterministic_production_only_and_closed(tmp_path: Path) -> None:
    backend = _backend(tmp_path)
    output = tmp_path / "runtime"
    runner = FakeRunner()
    result = build_backend_runtime(
        backend_root=backend,
        output_directory=output,
        node_path=Path(r"C:\Veloria\node-v22.23.2-win-x64\node.exe"),
        pnpm_path=Path(r"C:\Veloria\pnpm.cjs"),
        source_date_epoch=1_723_168_800,
        runner=runner,
    )

    inventory = json.loads((output / "runtime-inventory.json").read_text(encoding="utf-8"))
    assert inventory["componentId"] == "veloria-local-backend"
    assert inventory["entryPoint"] == "backend/dist/local-staff/server.js"
    paths = [record["path"] for record in inventory["files"]]
    assert paths == sorted(paths)
    assert "backend/dist/local-staff/server.js" in paths
    assert "backend/scripts/run-migrations.mjs" in paths
    assert "backend/scripts/provision-local-bridge.mjs" in paths
    assert "backend/scripts/seed-local-canary.mjs" in paths
    assert "backend/scripts/provision-local-staff.mjs" in paths
    assert "backend/src/local-staff/local-canary.sql" in paths
    assert "backend/src/db/migrations/001_accounts.sql" in paths
    assert "backend/node_modules/fastify/package.json" in paths
    assert not any("vitest" in value or ".git" in value or value.endswith(".pem") for value in paths)
    assert not any(".bin" in value or ".modules.yaml" in value for value in paths)
    assert not (output / "deployed").exists()
    assert result["fileCount"] == len(paths)
    assert any("install" in call and "--prod" in call for call in runner.calls)

    second = tmp_path / "runtime-second"
    build_backend_runtime(
        backend_root=backend,
        output_directory=second,
        node_path=Path(r"C:\Veloria\node-v22.23.2-win-x64\node.exe"),
        pnpm_path=Path(r"C:\Veloria\pnpm.cjs"),
        source_date_epoch=1_723_168_800,
        runner=FakeRunner(),
    )
    assert (output / "runtime-inventory.json").read_bytes() == (second / "runtime-inventory.json").read_bytes()


def test_backend_bundle_fails_closed_without_the_local_entrypoint(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="^backend_runtime_invalid$"):
        build_backend_runtime(
            backend_root=_backend(tmp_path),
            output_directory=tmp_path / "runtime",
            node_path=Path(r"C:\Veloria\node-v22.23.2-win-x64\node.exe"),
            pnpm_path=Path(r"C:\Veloria\pnpm.cjs"),
            source_date_epoch=1_723_168_800,
            runner=FakeRunner(create_entrypoint=False),
        )
    assert not (tmp_path / "runtime").exists()
