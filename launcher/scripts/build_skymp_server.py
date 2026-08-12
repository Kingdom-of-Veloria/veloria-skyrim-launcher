"""Build a deterministic pinned SkyMP server runtime bundle."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Sequence
from pathlib import Path

from launcher.scripts.build_skymp_client import _git_source_args, _remove_temporary_source


SOURCE_URL = "https://github.com/skyrim-multiplayer/skymp.git"
SOURCE_NOTICE_URL = "https://github.com/skyrim-multiplayer/skymp"
PINNED_REVISION = "d85f18d808f877401c4e20484d2c2f6f73cf9caa"
ENTRY_POINT = "server/dist_back/skymp5-server.js"
RUNTIME_SUFFIXES = {".js", ".json", ".node"}
Runner = Callable[..., subprocess.CompletedProcess[str]]


def _run(runner: Runner, argv: Sequence[str], *, cwd: Path | None = None) -> str:
    result = runner(list(argv), cwd=cwd, check=False, capture_output=True, text=True, shell=False)
    if result.returncode != 0:
        raise ValueError("skymp_server_build_failed")
    return result.stdout.rstrip("\r\n")


def _validate_source(source: Path, runner: Runner) -> None:
    if _run(runner, _git_source_args(source, "remote", "get-url", "origin")) != SOURCE_URL:
        raise ValueError("skymp_server_source_invalid")
    if _run(runner, _git_source_args(source, "rev-parse", "HEAD")) != PINNED_REVISION:
        raise ValueError("skymp_server_source_invalid")
    if _run(runner, _git_source_args(source, "status", "--porcelain")):
        raise ValueError("skymp_server_source_invalid")
    submodules = _run(runner, _git_source_args(source, "submodule", "status", "--recursive"))
    if not submodules or any(not line.startswith(" ") for line in submodules.splitlines()):
        raise ValueError("skymp_server_source_invalid")
    license_path = source / "skymp5-server" / "LICENSE"
    if license_path.is_symlink() or not license_path.is_file():
        raise ValueError("skymp_server_source_invalid")
    license_text = license_path.read_text(encoding="utf-8")
    if "AFFERO GENERAL PUBLIC LICENSE" not in license_text or "Version 3" not in license_text:
        raise ValueError("skymp_server_source_invalid")


def _digest(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def build_skymp_server_package(
    *,
    output_directory: Path,
    veloria_server_plugin: Path,
    notice_path: Path,
    source_date_epoch: int,
    source_cache: Path | None = None,
    runner: Runner = subprocess.run,
) -> dict[str, object]:
    output = Path(output_directory)
    if output.exists() or source_date_epoch < 0:
        raise ValueError("skymp_server_output_invalid")
    plugin = Path(veloria_server_plugin)
    notice = Path(notice_path)
    if plugin.is_symlink() or not plugin.is_file() or notice.is_symlink() or not notice.is_file():
        raise ValueError("skymp_server_output_invalid")
    notice_text = notice.read_text(encoding="utf-8")
    if not all(value in notice_text for value in ("SkyMP", "AGPL-3.0", PINNED_REVISION, SOURCE_NOTICE_URL)):
        raise ValueError("skymp_server_output_invalid")

    output.parent.mkdir(parents=True, exist_ok=True)
    working = Path(tempfile.mkdtemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent))
    try:
        temporary_source = source_cache is None
        source = working / "source" if temporary_source else Path(source_cache).resolve()
        if temporary_source:
            _run(runner, ["git", "clone", "--recurse-submodules", SOURCE_URL, str(source)])
            _run(runner, ["git", "-C", str(source), "checkout", "--detach", PINNED_REVISION])
            _run(runner, ["git", "-C", str(source), "submodule", "update", "--init", "--recursive"])
        _validate_source(source, runner)
        build = source / "build"
        build.mkdir(exist_ok=not temporary_source)
        _run(
            runner,
            [
                "cmake", "..", "-DBUILD_SERVER=ON", "-DBUILD_CLIENT=OFF",
                "-DBUILD_SKYRIM_PLATFORM=OFF",
            ],
            cwd=build,
        )
        _run(runner, ["cmake", "--build", ".", "--config", "Release", "--target", "skymp5-server"], cwd=build)

        built_server = build / "dist" / "server"
        entry = built_server / "dist_back" / "skymp5-server.js"
        if entry.is_symlink() or not entry.is_file():
            raise ValueError("skymp_server_output_invalid")
        destination = working / "server"
        for path in sorted(built_server.rglob("*")):
            if path.is_symlink():
                raise ValueError("skymp_server_output_invalid")
            if not path.is_file() or path.suffix.lower() not in RUNTIME_SUFFIXES:
                continue
            target = destination / path.relative_to(built_server)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
            os.utime(target, (source_date_epoch, source_date_epoch))
        shutil.copyfile(plugin, destination / "VeloriaBridgeServer.js")
        (destination / "server-settings.json").write_text(
            json.dumps(
                {
                    "dataDir": "./data",
                    "gamemodePath": "./VeloriaBridgeServer.js",
                    "loadOrder": [],
                    "maxPlayers": 8,
                    "name": "Kingdoms of Veloria Local Staff Test",
                    "offlineMode": True,
                    "port": 7777,
                },
                separators=(",", ":"),
                sort_keys=True,
            )
            + "\n",
            encoding="utf-8",
        )
        (destination / "licenses").mkdir(parents=True, exist_ok=True)
        shutil.copyfile(notice, destination / "licenses" / "SkyMP.txt")
        os.utime(destination / "VeloriaBridgeServer.js", (source_date_epoch, source_date_epoch))
        os.utime(destination / "server-settings.json", (source_date_epoch, source_date_epoch))
        os.utime(destination / "licenses" / "SkyMP.txt", (source_date_epoch, source_date_epoch))

        records: list[dict[str, object]] = []
        for path in sorted(value for value in destination.rglob("*") if value.is_file()):
            digest, size = _digest(path)
            records.append({"path": path.relative_to(working).as_posix(), "sha256": digest, "size": size})
        records.sort(key=lambda record: str(record["path"]))
        inventory = {
            "schemaVersion": 1,
            "componentId": "skymp-server",
            "entryPoint": ENTRY_POINT,
            "sourceRevision": PINNED_REVISION,
            "sourceUrl": SOURCE_NOTICE_URL,
            "license": "AGPL-3.0",
            "files": records,
        }
        (working / "runtime-inventory.json").write_text(
            json.dumps(inventory, sort_keys=True, separators=(",", ":")), encoding="utf-8"
        )
        os.utime(working / "runtime-inventory.json", (source_date_epoch, source_date_epoch))
        if temporary_source:
            _remove_temporary_source(source)
        working.replace(output)
        return {**inventory, "fileCount": len(records)}
    except BaseException:
        try:
            _remove_temporary_source(working)
        except Exception:
            pass
        raise


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--veloria-server-plugin", type=Path, required=True)
    parser.add_argument("--notice", type=Path, required=True)
    parser.add_argument("--source-date-epoch", type=int, required=True)
    parser.add_argument("--source-cache", type=Path)
    arguments = parser.parse_args()
    result = build_skymp_server_package(
        output_directory=arguments.output,
        veloria_server_plugin=arguments.veloria_server_plugin,
        notice_path=arguments.notice,
        source_date_epoch=arguments.source_date_epoch,
        source_cache=arguments.source_cache,
    )
    print(json.dumps({"schemaVersion": 1, "status": "built", "fileCount": result["fileCount"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
