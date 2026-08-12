from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import subprocess
import zipfile
from pathlib import Path

import pytest

from launcher.scripts import build_skymp_client as skymp_builder
from launcher.scripts.build_skymp_client import (
    PINNED_REVISION,
    SOURCE_URL,
    _remove_temporary_source,
    build_skymp_client_package,
)


class FakeRunner:
    def __init__(self, *, remote: str = SOURCE_URL, revision: str = PINNED_REVISION,
                 status: str = "", submodules: str | None = None,
                 include_license: bool = True, include_outputs: bool = True,
                 include_read_only_git_file: bool = False) -> None:
        self.remote = remote
        self.revision = revision
        self.status = status
        self.submodules = submodules or f" {PINNED_REVISION} extern/sample (heads/main)\n"
        self.include_license = include_license
        self.include_outputs = include_outputs
        self.include_read_only_git_file = include_read_only_git_file
        self.calls: list[tuple[str, ...]] = []

    def __call__(self, argv: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        self.calls.append(tuple(argv))
        if argv[:3] == ["git", "clone", "--recurse-submodules"]:
            source = Path(argv[-1])
            source.mkdir(parents=True)
            if self.include_license:
                client = source / "skymp5-client"
                client.mkdir()
                (client / "LICENSE").write_text(
                    "GNU GENERAL PUBLIC LICENSE Version 3", encoding="utf-8"
                )
            if self.include_read_only_git_file:
                pack = source / ".git" / "objects" / "pack"
                pack.mkdir(parents=True)
                read_only_file = pack / "pack-test.idx"
                read_only_file.write_bytes(b"git pack index")
                os.chmod(read_only_file, stat.S_IREAD)
            return subprocess.CompletedProcess(argv, 0, "", "")
        if argv[-3:] == ["remote", "get-url", "origin"]:
            return subprocess.CompletedProcess(argv, 0, self.remote + "\n", "")
        if argv[-2:] == ["rev-parse", "HEAD"]:
            return subprocess.CompletedProcess(argv, 0, self.revision + "\n", "")
        if argv[-2:] == ["status", "--porcelain"]:
            return subprocess.CompletedProcess(argv, 0, self.status, "")
        if argv[-3:] == ["submodule", "status", "--recursive"]:
            return subprocess.CompletedProcess(argv, 0, self.submodules, "")
        if argv[:3] == ["cmake", "--build", "."] and self.include_outputs:
            source = Path(_kwargs["cwd"]).parent
            output = source / "build" / "dist" / "client" / "Data" / "Platform" / "Plugins"
            output.mkdir(parents=True)
            (output / "skymp5-client.js").write_bytes(b"export const pinned = true;\n")
            (output / "skymp5-client-settings.txt").write_bytes(b"server-ip=127.0.0.1\n")
        return subprocess.CompletedProcess(argv, 0, "", "")


def test_build_is_pinned_clean_deterministic_and_contains_only_approved_files(tmp_path: Path) -> None:
    runner = FakeRunner()
    output = tmp_path / "package"
    notice = tmp_path / "SkyMP.md"
    notice.write_text(
        f"SkyMP GPL-3.0 corresponding source {PINNED_REVISION} "
        "https://github.com/skyrim-multiplayer/skymp",
        encoding="utf-8",
    )

    result = build_skymp_client_package(
        skyrim_root=tmp_path / "Skyrim",
        output_directory=output,
        notice_path=notice,
        source_date_epoch=1_723_168_800,
        runner=runner,
    )

    expected = [
        "Data/Platform/Plugins/skymp5-client.js",
        "Data/Platform/Plugins/skymp5-client-settings.txt",
        "Data/Veloria/Licenses/SkyMP.txt",
    ]
    inventory = json.loads((output / "prerequisite-inventory.json").read_text(encoding="utf-8"))
    assert [item["path"] for item in inventory["files"]] == expected
    assert result["sourceRevision"] == PINNED_REVISION
    archive = output / "skymp-client.zip"
    assert inventory["archiveSha256"] == hashlib.sha256(archive.read_bytes()).hexdigest()
    with zipfile.ZipFile(archive) as package:
        assert package.namelist() == expected
        assert all(info.date_time == (2024, 8, 9, 2, 0, 0) for info in package.infolist())
    second_output = tmp_path / "second-package"
    build_skymp_client_package(
        skyrim_root=tmp_path / "Skyrim",
        output_directory=second_output,
        notice_path=notice,
        source_date_epoch=1_723_168_800,
        runner=FakeRunner(),
    )
    assert archive.read_bytes() == (second_output / "skymp-client.zip").read_bytes()
    assert runner.calls[0][:4] == ("git", "clone", "--recurse-submodules", SOURCE_URL)
    assert any(call[:4] == ("cmake", "--build", ".", "--config") for call in runner.calls)


def test_build_can_reuse_an_explicit_validated_source_cache(tmp_path: Path) -> None:
    runner = FakeRunner()
    source = tmp_path / "source-cache"
    client = source / "skymp5-client"
    client.mkdir(parents=True)
    (client / "LICENSE").write_text(
        "GNU GENERAL PUBLIC LICENSE Version 3", encoding="utf-8"
    )
    (source / "build").mkdir()
    notice = tmp_path / "SkyMP.md"
    notice.write_text(
        f"SkyMP GPL-3.0 corresponding source {PINNED_REVISION} "
        "https://github.com/skyrim-multiplayer/skymp",
        encoding="utf-8",
    )

    result = build_skymp_client_package(
        skyrim_root=tmp_path / "Skyrim",
        output_directory=tmp_path / "package",
        notice_path=notice,
        source_date_epoch=1_723_168_800,
        source_cache=source,
        runner=runner,
    )

    assert result["sourceRevision"] == PINNED_REVISION
    assert not any(call[:3] == ("git", "clone", "--recurse-submodules") for call in runner.calls)
    expected_safe_directory = f"safe.directory={source.resolve()}"
    validation_calls = [call for call in runner.calls if "-C" in call]
    assert validation_calls
    assert all(call[:3] == ("git", "-c", expected_safe_directory) for call in validation_calls)
    assert any(call[:4] == ("cmake", "--build", ".", "--config") for call in runner.calls)


@pytest.mark.skipif(os.name != "nt", reason="Windows read-only file cleanup regression")
def test_temporary_clone_cleanup_handles_read_only_git_files(tmp_path: Path) -> None:
    notice = tmp_path / "SkyMP.md"
    notice.write_text(
        f"SkyMP GPL-3.0 corresponding source {PINNED_REVISION} "
        "https://github.com/skyrim-multiplayer/skymp",
        encoding="utf-8",
    )
    output = tmp_path / "package"

    build_skymp_client_package(
        skyrim_root=tmp_path / "Skyrim",
        output_directory=output,
        notice_path=notice,
        source_date_epoch=1_723_168_800,
        runner=FakeRunner(include_read_only_git_file=True),
    )

    assert (output / "skymp-client.zip").is_file()


@pytest.mark.skipif(os.name != "nt", reason="Windows read-only file cleanup regression")
def test_failed_build_cleans_read_only_temporary_clone_and_preserves_build_error(
    tmp_path: Path,
) -> None:
    notice = tmp_path / "SkyMP.md"
    notice.write_text(
        f"SkyMP GPL-3.0 corresponding source {PINNED_REVISION} "
        "https://github.com/skyrim-multiplayer/skymp",
        encoding="utf-8",
    )
    output = tmp_path / "package"

    with pytest.raises(ValueError, match="^skymp_output_invalid$"):
        build_skymp_client_package(
            skyrim_root=tmp_path / "Skyrim",
            output_directory=output,
            notice_path=notice,
            source_date_epoch=1_723_168_800,
            runner=FakeRunner(
                include_outputs=False,
                include_read_only_git_file=True,
            ),
        )

    assert list(tmp_path.glob(".package.*.tmp")) == []
    assert not output.exists()


def test_failed_build_preserves_original_error_when_cleanup_also_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    notice = tmp_path / "SkyMP.md"
    notice.write_text(
        f"SkyMP GPL-3.0 corresponding source {PINNED_REVISION} "
        "https://github.com/skyrim-multiplayer/skymp",
        encoding="utf-8",
    )

    def fail_cleanup(_working: Path) -> None:
        raise RuntimeError("simulated cleanup failure")

    monkeypatch.setattr(skymp_builder, "_remove_temporary_source", fail_cleanup)

    with pytest.raises(ValueError, match="^skymp_output_invalid$"):
        build_skymp_client_package(
            skyrim_root=tmp_path / "Skyrim",
            output_directory=tmp_path / "package",
            notice_path=notice,
            source_date_epoch=1_723_168_800,
            runner=FakeRunner(include_outputs=False),
        )


@pytest.mark.skipif(os.name != "nt", reason="Windows permission regression")
def test_temporary_clone_cleanup_does_not_retry_non_read_only_permission_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "source"
    source.mkdir()
    blocked = source / "blocked.idx"
    blocked.write_bytes(b"locked without a read-only attribute")
    assert not os.stat(blocked).st_file_attributes & stat.FILE_ATTRIBUTE_READONLY
    permission_error = PermissionError("simulated sharing violation")
    remove_attempts: list[Path] = []
    chmod_attempts: list[Path] = []

    def deny_remove(target: str) -> None:
        remove_attempts.append(Path(target))
        raise permission_error

    def record_chmod(target: str, _mode: int) -> None:
        chmod_attempts.append(Path(target))

    monkeypatch.setattr(os, "unlink", deny_remove)
    monkeypatch.setattr(os, "chmod", record_chmod)

    with pytest.raises(PermissionError) as caught:
        _remove_temporary_source(source, retry_attempts=2, retry_delay_seconds=0)

    assert caught.value is permission_error
    assert remove_attempts == [blocked, blocked]
    assert chmod_attempts == []


def test_temporary_clone_cleanup_ignores_a_file_that_already_disappeared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "source"
    source.mkdir()
    (source / "remaining.txt").write_text("keep cleanup moving", encoding="utf-8")
    original_rmtree = shutil.rmtree

    def race_rmtree(target: Path, *, onerror: object) -> None:
        missing = Path(target) / "already-gone.idx"
        error = FileNotFoundError(2, "simulated cleanup race", str(missing))
        assert callable(onerror)
        onerror(os.unlink, str(missing), (FileNotFoundError, error, None))
        original_rmtree(target)

    monkeypatch.setattr(shutil, "rmtree", race_rmtree)

    _remove_temporary_source(source, retry_attempts=2, retry_delay_seconds=0)

    assert not source.exists()


@pytest.mark.skipif(os.name != "nt", reason="Windows transient lock regression")
def test_temporary_clone_cleanup_retries_one_transient_windows_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "source"
    source.mkdir()
    (source / "eventually-free.idx").write_bytes(b"temporary git pack")
    original_rmtree = shutil.rmtree
    attempts = 0

    def transient_rmtree(target: Path, *, onerror: object) -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise PermissionError("simulated short-lived scanner lock")
        original_rmtree(target, onerror=onerror)

    monkeypatch.setattr(shutil, "rmtree", transient_rmtree)

    _remove_temporary_source(source, retry_attempts=2, retry_delay_seconds=0)

    assert attempts == 2
    assert not source.exists()


@pytest.mark.parametrize(
    ("runner", "code"),
    [
        (FakeRunner(remote="https://example.invalid/skymp.git"), "skymp_remote_invalid"),
        (FakeRunner(revision="0" * 40), "skymp_revision_invalid"),
        (FakeRunner(status=" M source.cpp\n"), "skymp_source_dirty"),
        (FakeRunner(submodules="-deadbeef extern/sample\n"), "skymp_submodule_invalid"),
        (FakeRunner(include_license=False), "skymp_license_invalid"),
        (FakeRunner(include_outputs=False), "skymp_output_invalid"),
    ],
)
def test_build_fails_closed_before_output_promotion(
    tmp_path: Path, runner: FakeRunner, code: str
) -> None:
    notice = tmp_path / "SkyMP.md"
    notice.write_text(
        f"SkyMP GPL-3.0 corresponding source {PINNED_REVISION} "
        "https://github.com/skyrim-multiplayer/skymp",
        encoding="utf-8",
    )
    output = tmp_path / "package"
    with pytest.raises(ValueError, match=code):
        build_skymp_client_package(
            skyrim_root=tmp_path / "Skyrim",
            output_directory=output,
            notice_path=notice,
            source_date_epoch=1_723_168_800,
            runner=runner,
        )
    assert not output.exists()
