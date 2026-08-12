from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from launcher.scripts.build_skymp_server import (
    PINNED_REVISION,
    SOURCE_URL,
    build_skymp_server_package,
)


class FakeRunner:
    def __init__(self, *, include_output: bool = True, revision: str = PINNED_REVISION) -> None:
        self.include_output = include_output
        self.revision = revision
        self.calls: list[tuple[str, ...]] = []

    def __call__(self, argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        self.calls.append(tuple(argv))
        if argv[:3] == ["git", "clone", "--recurse-submodules"]:
            source = Path(argv[-1])
            (source / "skymp5-server").mkdir(parents=True)
            (source / "skymp5-server" / "LICENSE").write_text(
                "GNU AFFERO GENERAL PUBLIC LICENSE Version 3", encoding="utf-8"
            )
        elif argv[-3:] == ["remote", "get-url", "origin"]:
            return subprocess.CompletedProcess(argv, 0, SOURCE_URL + "\n", "")
        elif argv[-2:] == ["rev-parse", "HEAD"]:
            return subprocess.CompletedProcess(argv, 0, self.revision + "\n", "")
        elif argv[-2:] == ["status", "--porcelain"]:
            return subprocess.CompletedProcess(argv, 0, "", "")
        elif argv[-3:] == ["submodule", "status", "--recursive"]:
            return subprocess.CompletedProcess(argv, 0, f" {PINNED_REVISION} extern/sample\n", "")
        elif argv[:3] == ["cmake", "--build", "."] and self.include_output:
            server = Path(str(kwargs["cwd"])) / "dist" / "server"
            (server / "dist_back").mkdir(parents=True)
            (server / "dist_back" / "skymp5-server.js").write_text(
                "export const server = true;\n", encoding="utf-8"
            )
            (server / "scam_native.node").write_bytes(b"server-native")
            (server / "dist_back" / "skymp5-server.js.map").write_text(
                r'{"sources":["C:\private\source.ts"]}', encoding="utf-8"
            )
            (server / "launch_server.bat").write_text("pause\n", encoding="utf-8")
        return subprocess.CompletedProcess(argv, 0, "", "")


def _plugin(root: Path) -> Path:
    plugin = root / "VeloriaBridgeServer.js"
    plugin.write_text("export const veloria = true;\n", encoding="utf-8")
    return plugin


def _notice(root: Path) -> Path:
    notice = root / "SkyMP-server.txt"
    notice.write_text(
        f"SkyMP AGPL-3.0 source {PINNED_REVISION} https://github.com/skyrim-multiplayer/skymp",
        encoding="utf-8",
    )
    return notice


def test_server_bundle_is_pinned_deterministic_and_contains_veloria_plugin(tmp_path: Path) -> None:
    output = tmp_path / "server-package"
    result = build_skymp_server_package(
        output_directory=output,
        veloria_server_plugin=_plugin(tmp_path),
        notice_path=_notice(tmp_path),
        source_date_epoch=1_723_168_800,
        runner=FakeRunner(),
    )

    inventory = json.loads((output / "runtime-inventory.json").read_text(encoding="utf-8"))
    assert inventory["componentId"] == "skymp-server"
    assert inventory["entryPoint"] == "server/dist_back/skymp5-server.js"
    assert inventory["sourceRevision"] == PINNED_REVISION
    assert inventory["license"] == "AGPL-3.0"
    paths = [record["path"] for record in inventory["files"]]
    assert paths == sorted(paths)
    assert "server/dist_back/skymp5-server.js" in paths
    assert "server/VeloriaBridgeServer.js" in paths
    assert "server/server-settings.json" in paths
    assert "server/licenses/SkyMP.txt" in paths
    assert not any(path.endswith((".map", ".bat")) for path in paths)
    assert result["fileCount"] == len(paths)
    settings = json.loads((output / "server" / "server-settings.json").read_text(encoding="utf-8"))
    assert settings == {
        "dataDir": "./data",
        "gamemodePath": "./VeloriaBridgeServer.js",
        "loadOrder": [],
        "maxPlayers": 8,
        "name": "Kingdoms of Veloria Local Staff Test",
        "offlineMode": True,
        "port": 7777,
    }
    assert not any(".git" in path or path.endswith(".pem") for path in paths)

    second = tmp_path / "server-package-second"
    build_skymp_server_package(
        output_directory=second,
        veloria_server_plugin=_plugin(tmp_path),
        notice_path=_notice(tmp_path),
        source_date_epoch=1_723_168_800,
        runner=FakeRunner(),
    )
    assert (output / "runtime-inventory.json").read_bytes() == (second / "runtime-inventory.json").read_bytes()


def test_server_bundle_scopes_git_trust_to_the_explicit_source_cache(tmp_path: Path) -> None:
    source = tmp_path / "source-cache"
    (source / "skymp5-server").mkdir(parents=True)
    (source / "skymp5-server" / "LICENSE").write_text(
        "GNU AFFERO GENERAL PUBLIC LICENSE Version 3", encoding="utf-8"
    )
    (source / "build").mkdir()
    runner = FakeRunner()

    build_skymp_server_package(
        output_directory=tmp_path / "server-package",
        veloria_server_plugin=_plugin(tmp_path),
        notice_path=_notice(tmp_path),
        source_date_epoch=1_723_168_800,
        source_cache=source,
        runner=runner,
    )

    expected_safe_directory = f"safe.directory={source.resolve()}"
    validation_calls = [call for call in runner.calls if "-C" in call]
    assert validation_calls
    assert all(call[:3] == ("git", "-c", expected_safe_directory) for call in validation_calls)


def test_veloria_server_plugin_is_commonjs_for_the_pinned_skymp_loader() -> None:
    source = (Path(__file__).resolve().parents[2] / "skymp-plugin" / "packaging" / "build-package.mjs").read_text(encoding="utf-8")
    assert '"src/server/packaged-entry.ts",\n    "node",\n    [],\n    "cjs"' in source
    assert 'define: { "import.meta.url": "import_meta_url" }' in source
    entry = (Path(__file__).resolve().parents[2] / "skymp-plugin" / "src" / "server" / "packaged-entry.ts").read_text(encoding="utf-8")
    assert "process.stdout.write" not in entry
    assert "process.stderr.write" not in entry


@pytest.mark.parametrize(
    "runner",
    [FakeRunner(include_output=False), FakeRunner(revision="0" * 40)],
)
def test_server_bundle_fails_closed_before_promotion(tmp_path: Path, runner: FakeRunner) -> None:
    output = tmp_path / "server-package"
    with pytest.raises(ValueError):
        build_skymp_server_package(
            output_directory=output,
            veloria_server_plugin=_plugin(tmp_path),
            notice_path=_notice(tmp_path),
            source_date_epoch=1_723_168_800,
            runner=runner,
        )
    assert not output.exists()
