"""Build one deterministic SkyMP client package from the approved source revision."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
import time
import zipfile
from collections.abc import Callable, Sequence
from datetime import datetime, timezone
from pathlib import Path


SOURCE_URL = "https://github.com/skyrim-multiplayer/skymp.git"
SOURCE_NOTICE_URL = "https://github.com/skyrim-multiplayer/skymp"
PINNED_REVISION = "d85f18d808f877401c4e20484d2c2f6f73cf9caa"
MAX_FILE_SIZE = 64 * 1024 * 1024
PACKAGE_PATHS = (
    "Data/Platform/Plugins/skymp5-client.js",
    "Data/Platform/Plugins/skymp5-client-settings.txt",
    "Data/Veloria/Licenses/SkyMP.txt",
)
Runner = Callable[..., subprocess.CompletedProcess[str]]


def _run(runner: Runner, argv: Sequence[str], *, cwd: Path | None = None) -> str:
    result = runner(
        list(argv), cwd=cwd, check=False, capture_output=True, text=True,
        shell=False,
    )
    if result.returncode != 0:
        raise ValueError("skymp_build_command_failed")
    return result.stdout.rstrip("\r\n")


def _remove_temporary_source(
    source: Path, *, retry_attempts: int = 40, retry_delay_seconds: float = 0.25,
) -> None:
    if retry_attempts < 1 or retry_delay_seconds < 0:
        raise ValueError("skymp_cleanup_retry_invalid")

    def retry_read_only(
        function: Callable[[str], object],
        target: str,
        error_info: tuple[type[BaseException], BaseException, object],
    ) -> None:
        error = error_info[1]
        if isinstance(error, FileNotFoundError):
            return
        if os.name != "nt" or not isinstance(error, PermissionError):
            raise error
        read_only_attribute = getattr(stat, "FILE_ATTRIBUTE_READONLY", None)
        if read_only_attribute is None:
            raise error
        try:
            file_attributes = os.stat(target, follow_symlinks=False).st_file_attributes
        except (AttributeError, OSError):
            raise error
        if not file_attributes & read_only_attribute:
            raise error
        os.chmod(target, stat.S_IWRITE)
        function(target)

    for attempt in range(retry_attempts):
        if not source.exists():
            return
        try:
            shutil.rmtree(source, onerror=retry_read_only)
            return
        except FileNotFoundError:
            return
        except OSError as error:
            retryable_windows_error = (
                os.name == "nt"
                and (
                    isinstance(error, PermissionError)
                    or getattr(error, "winerror", None) in {32, 145}
                )
            )
            if not retryable_windows_error or attempt + 1 == retry_attempts:
                raise
            time.sleep(retry_delay_seconds)


def _digest(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
            if size > MAX_FILE_SIZE:
                raise ValueError("skymp_output_invalid")
    return digest.hexdigest(), size


def _git_source_args(source: Path, *arguments: str) -> list[str]:
    resolved = Path(source).resolve()
    return [
        "git",
        "-c",
        f"safe.directory={resolved}",
        "-C",
        str(resolved),
        *arguments,
    ]


def _validate_source(source: Path, runner: Runner) -> None:
    if _run(runner, _git_source_args(source, "remote", "get-url", "origin")) != SOURCE_URL:
        raise ValueError("skymp_remote_invalid")
    if _run(runner, _git_source_args(source, "rev-parse", "HEAD")) != PINNED_REVISION:
        raise ValueError("skymp_revision_invalid")
    if _run(runner, _git_source_args(source, "status", "--porcelain")):
        raise ValueError("skymp_source_dirty")
    submodules = _run(runner, _git_source_args(source, "submodule", "status", "--recursive"))
    lines = submodules.splitlines()
    if not lines or any(
        not line.startswith(" ")
        or len(line.split()[0]) != 40
        or any(character not in "0123456789abcdef" for character in line.split()[0])
        for line in lines
    ):
        raise ValueError("skymp_submodule_invalid")
    license_path = source / "skymp5-client" / "LICENSE"
    if license_path.is_symlink() or not license_path.is_file():
        raise ValueError("skymp_license_invalid")
    try:
        license_text = license_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise ValueError("skymp_license_invalid") from exc
    if "GNU GENERAL PUBLIC LICENSE" not in license_text or "Version 3" not in license_text:
        raise ValueError("skymp_license_invalid")


def _copy_approved_outputs(source: Path, notice_path: Path, staging: Path) -> list[dict[str, object]]:
    source_paths = (
        source / "build/dist/client/Data/Platform/Plugins/skymp5-client.js",
        source / "build/dist/client/Data/Platform/Plugins/skymp5-client-settings.txt",
        notice_path,
    )
    records: list[dict[str, object]] = []
    for source_path, relative in zip(source_paths, PACKAGE_PATHS, strict=True):
        if source_path.is_symlink() or not source_path.is_file():
            raise ValueError("skymp_output_invalid")
        digest, size = _digest(source_path)
        if size == 0:
            raise ValueError("skymp_output_invalid")
        destination = staging.joinpath(*relative.split("/"))
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source_path, destination)
        records.append({"path": relative, "sha256": digest, "size": size})
    return records


def _write_archive(staging: Path, archive: Path, epoch: int) -> None:
    timestamp = datetime.fromtimestamp(epoch, timezone.utc)
    if timestamp.year < 1980 or timestamp.year > 2107:
        raise ValueError("source_date_epoch_invalid")
    zip_time = (timestamp.year, timestamp.month, timestamp.day, timestamp.hour,
                timestamp.minute, timestamp.second - timestamp.second % 2)
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as package:
        for relative in PACKAGE_PATHS:
            info = zipfile.ZipInfo(relative, date_time=zip_time)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            package.writestr(info, staging.joinpath(*relative.split("/")).read_bytes())


def build_skymp_client_package(
    *,
    skyrim_root: Path,
    output_directory: Path,
    notice_path: Path,
    source_date_epoch: int,
    source_cache: Path | None = None,
    runner: Runner = subprocess.run,
) -> dict[str, object]:
    output = Path(output_directory)
    if output.exists():
        raise ValueError("skymp_package_output_exists")
    output.parent.mkdir(parents=True, exist_ok=True)
    working = Path(tempfile.mkdtemp(prefix=f".{output.name}.", suffix=".tmp", dir=output.parent))
    try:
        source_is_temporary = source_cache is None
        source = working / "source" if source_cache is None else Path(source_cache).resolve()
        if source_is_temporary:
            _run(runner, ["git", "clone", "--recurse-submodules", SOURCE_URL, str(source)])
            _run(runner, ["git", "-C", str(source), "checkout", "--detach", PINNED_REVISION])
            _run(runner, ["git", "-C", str(source), "submodule", "update", "--init", "--recursive"])
        _validate_source(source, runner)
        build = source / "build"
        build.mkdir(exist_ok=not source_is_temporary)
        _run(runner, ["cmake", "..", "-DBUILD_CLIENT=ON", f"-DSKYRIM_DIR={Path(skyrim_root)}"], cwd=build)
        _run(runner, ["cmake", "--build", ".", "--config", "Release", "--target", "skymp5-client"], cwd=build)

        notice = Path(notice_path)
        try:
            notice_text = notice.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            raise ValueError("skymp_notice_invalid") from exc
        if not all(value in notice_text for value in ("SkyMP", "GPL-3.0", PINNED_REVISION, SOURCE_NOTICE_URL)):
            raise ValueError("skymp_notice_invalid")

        staged_files = working / "files"
        records = _copy_approved_outputs(source, notice, staged_files)
        archive = working / "skymp-client.zip"
        _write_archive(staged_files, archive, source_date_epoch)
        archive_digest, archive_size = _digest(archive)
        inventory = {
            "schemaVersion": 1,
            "componentId": "skymp-client",
            "version": PINNED_REVISION[:8],
            "redistribution": "gpl-3.0",
            "sourceRevision": PINNED_REVISION,
            "sourceUrl": SOURCE_NOTICE_URL,
            "archiveSha256": archive_digest,
            "archiveSize": archive_size,
            "files": records,
        }
        (working / "prerequisite-inventory.json").write_text(
            json.dumps(inventory, sort_keys=True, separators=(",", ":")), encoding="utf-8"
        )
        if source_is_temporary:
            _remove_temporary_source(source)
        shutil.rmtree(staged_files)
        working.replace(output)
        return inventory
    except BaseException:
        try:
            _remove_temporary_source(working)
        except Exception:
            pass
        raise


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--skyrim-root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--notice", type=Path, required=True)
    parser.add_argument("--source-date-epoch", type=int, required=True)
    parser.add_argument("--source-cache", type=Path)
    arguments = parser.parse_args()
    result = build_skymp_client_package(
        skyrim_root=arguments.skyrim_root,
        output_directory=arguments.output,
        notice_path=arguments.notice,
        source_date_epoch=arguments.source_date_epoch,
        source_cache=arguments.source_cache,
    )
    print(json.dumps({"schemaVersion": 1, "status": "built", "archiveSha256": result["archiveSha256"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
