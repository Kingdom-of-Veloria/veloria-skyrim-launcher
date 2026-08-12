"""Build a deterministic production-only local backend runtime bundle."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path


Runner = Callable[..., subprocess.CompletedProcess[str]]
ENTRY_POINT = "backend/dist/local-staff/server.js"
FORBIDDEN_PARTS = {
    ".bin", ".git", ".cache", ".pnpm", ".pnpm-store", "coverage", "test", "tests", "vitest"
}
FORBIDDEN_SUFFIXES = {".pem", ".key", ".pfx", ".p12"}
FORBIDDEN_NAMES = {".env", ".modules.yaml", ".package-map.json", ".pnpm-workspace-state-v1.json", "id_rsa", "id_ed25519"}


def _digest(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _allowed(path: Path, root: Path) -> bool:
    relative = path.relative_to(root)
    lowered = {part.lower() for part in relative.parts}
    return (
        not path.is_symlink()
        and not (lowered & FORBIDDEN_PARTS)
        and path.suffix.lower() not in FORBIDDEN_SUFFIXES
        and path.name.lower() not in FORBIDDEN_NAMES
    )


def _copy_tree(source: Path, destination: Path, epoch: int) -> None:
    for path in sorted(source.rglob("*")):
        if path.is_symlink():
            raise ValueError("backend_runtime_invalid")
        if not path.is_file() or not _allowed(path, source):
            continue
        target = destination / path.relative_to(source)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
        os.utime(target, (epoch, epoch))


def _run(runner: Runner, argv: list[str], *, cwd: Path) -> None:
    result = runner(argv, cwd=cwd, check=False, capture_output=True, text=True, shell=False)
    if result.returncode != 0:
        raise ValueError("backend_runtime_invalid")


def build_backend_runtime(
    *,
    backend_root: Path,
    output_directory: Path,
    node_path: Path,
    pnpm_path: Path,
    source_date_epoch: int,
    runner: Runner = subprocess.run,
) -> dict[str, object]:
    backend = Path(backend_root).resolve()
    output = Path(output_directory)
    if output.exists() or not backend.is_dir():
        raise ValueError("backend_runtime_invalid")
    try:
        datetime.fromtimestamp(source_date_epoch, timezone.utc)
    except (OverflowError, OSError, ValueError) as exc:
        raise ValueError("backend_runtime_invalid") from exc
    output.parent.mkdir(parents=True, exist_ok=True)
    working = Path(tempfile.mkdtemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent))
    try:
        _run(runner, [str(node_path), str(pnpm_path), "build"], cwd=backend)
        entry = backend / "dist" / "local-staff" / "server.js"
        if entry.is_symlink() or not entry.is_file():
            raise ValueError("backend_runtime_invalid")

        deployed = working / "deployed"
        deployed.mkdir()
        shutil.copyfile(backend / "package.json", deployed / "package.json")
        lockfile = backend / "pnpm-lock.yaml"
        if not lockfile.is_file() or lockfile.is_symlink():
            raise ValueError("backend_runtime_invalid")
        shutil.copyfile(lockfile, deployed / "pnpm-lock.yaml")
        _run(
            runner,
            [
                str(node_path), str(pnpm_path), "install", "--prod",
                "--frozen-lockfile", "--ignore-scripts", "--config.node-linker=hoisted",
            ],
            cwd=deployed,
        )
        if not (deployed / "node_modules").is_dir() or not (deployed / "package.json").is_file():
            raise ValueError("backend_runtime_invalid")

        bundle = working / "backend"
        _copy_tree(backend / "dist", bundle / "dist", source_date_epoch)
        _copy_tree(deployed / "node_modules", bundle / "node_modules", source_date_epoch)
        _copy_tree(backend / "src" / "db" / "migrations", bundle / "src" / "db" / "migrations", source_date_epoch)
        (bundle / "scripts").mkdir(parents=True)
        for script_name in (
            "run-migrations.mjs", "seed-local-canary.mjs",
            "provision-local-bridge.mjs", "provision-local-staff.mjs",
        ):
            script = backend / "scripts" / script_name
            if script.is_symlink() or not script.is_file():
                raise ValueError("backend_runtime_invalid")
            shutil.copyfile(script, bundle / "scripts" / script_name)
            os.utime(bundle / "scripts" / script_name, (source_date_epoch, source_date_epoch))
        local_staff = backend.parent / "ops" / "staff-alpha" / "sql" / "local-canary.sql"
        if local_staff.is_symlink() or not local_staff.is_file():
            raise ValueError("backend_runtime_invalid")
        (bundle / "src" / "local-staff").mkdir(parents=True)
        shutil.copyfile(local_staff, bundle / "src" / "local-staff" / "local-canary.sql")
        os.utime(bundle / "src" / "local-staff" / "local-canary.sql", (source_date_epoch, source_date_epoch))
        shutil.copyfile(deployed / "package.json", bundle / "package.json")
        os.utime(bundle / "package.json", (source_date_epoch, source_date_epoch))
        shutil.rmtree(deployed)

        records: list[dict[str, object]] = []
        for path in sorted(value for value in bundle.rglob("*") if value.is_file()):
            digest, size = _digest(path)
            records.append({
                "path": path.relative_to(working).as_posix(),
                "sha256": digest,
                "size": size,
            })
        if ENTRY_POINT not in {str(record["path"]) for record in records}:
            raise ValueError("backend_runtime_invalid")
        inventory = {
            "schemaVersion": 1,
            "componentId": "veloria-local-backend",
            "entryPoint": ENTRY_POINT,
            "sourceDateEpoch": source_date_epoch,
            "files": records,
        }
        (working / "runtime-inventory.json").write_text(
            json.dumps(inventory, sort_keys=True, separators=(",", ":")), encoding="utf-8"
        )
        os.utime(working / "runtime-inventory.json", (source_date_epoch, source_date_epoch))
        working.replace(output)
        return {**inventory, "fileCount": len(records)}
    except BaseException as exc:
        shutil.rmtree(working, ignore_errors=True)
        if isinstance(exc, ValueError) and str(exc) == "backend_runtime_invalid":
            raise
        raise ValueError("backend_runtime_invalid") from exc


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend-root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--node", type=Path, required=True)
    parser.add_argument("--pnpm", type=Path, required=True)
    parser.add_argument("--source-date-epoch", type=int, required=True)
    arguments = parser.parse_args()
    result = build_backend_runtime(
        backend_root=arguments.backend_root,
        output_directory=arguments.output,
        node_path=arguments.node,
        pnpm_path=arguments.pnpm,
        source_date_epoch=arguments.source_date_epoch,
    )
    print(json.dumps({"schemaVersion": 1, "status": "built", "fileCount": result["fileCount"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
