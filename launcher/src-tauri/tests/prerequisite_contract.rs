use std::{collections::BTreeMap, fs, path::Path};

use tempfile::tempdir;
use veloria_launcher_lib::prerequisites::{
    inspect_prerequisites_with, GateState, PrerequisiteInput, VersionMetadataReader,
};

const SKYRIM_VERSION: &str = "1.6.1170";
const SKSE_VERSION: &str = "2.2.6";

struct FixedVersions {
    skyrim: Option<&'static str>,
    skse: Option<&'static str>,
}

struct WrongPlatformVersion;

impl VersionMetadataReader for WrongPlatformVersion {
    fn product_version(&self, executable: &Path) -> Option<String> {
        match executable.file_name().and_then(|name| name.to_str()) {
            Some(name) if name.eq_ignore_ascii_case("SkyrimSE.exe") => {
                Some(SKYRIM_VERSION.to_owned())
            }
            Some(name) if name.eq_ignore_ascii_case("skse64_loader.exe") => {
                Some(SKSE_VERSION.to_owned())
            }
            Some(name) if name.eq_ignore_ascii_case("SkyrimPlatform.dll") => {
                Some("2.8.0".to_owned())
            }
            _ => None,
        }
    }
}

impl VersionMetadataReader for FixedVersions {
    fn product_version(&self, executable: &Path) -> Option<String> {
        match executable.file_name().and_then(|name| name.to_str()) {
            Some(name) if name.eq_ignore_ascii_case("SkyrimSE.exe") => {
                self.skyrim.map(str::to_owned)
            }
            Some(name) if name.eq_ignore_ascii_case("skse64_loader.exe") => {
                self.skse.map(str::to_owned)
            }
            Some(name) if name.eq_ignore_ascii_case("SkyrimPlatform.dll") => {
                Some("2.9.0".to_owned())
            }
            _ => None,
        }
    }
}

fn versions() -> FixedVersions {
    FixedVersions {
        skyrim: Some(SKYRIM_VERSION),
        skse: Some(SKSE_VERSION),
    }
}

fn write_layout(root: &Path, plugins: &Path, plugin_lines: &str) {
    fs::create_dir_all(root.join("Data/Platform/Plugins")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/Distribution")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/Modules")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/UI")).unwrap();
    fs::create_dir_all(root.join("Data/SKSE/Plugins")).unwrap();
    fs::write(root.join("SkyrimSE.exe"), b"skyrim-runtime").unwrap();
    fs::write(root.join("skse64_loader.exe"), b"skse-runtime").unwrap();
    fs::write(
        root.join("Data/SKSE/Plugins/versionlib-1-6-1170-0.bin"),
        b"address-library",
    )
    .unwrap();
    fs::write(
        root.join("Data/SKSE/Plugins/EngineFixes.dll"),
        b"engine-fixes",
    )
    .unwrap();
    fs::write(
        root.join("Data/SKSE/Plugins/SkyrimPlatform.dll"),
        b"skyrim-platform",
    )
    .unwrap();
    fs::write(
        root.join("Data/Platform/Modules/skyrimPlatform.ts"),
        b"skyrim-platform-module",
    )
    .unwrap();
    fs::write(root.join("Data/Platform/UI/index.html"), b"platform-ui").unwrap();
    fs::write(
        root.join("Data/Platform/Plugins/skymp5-client.js"),
        b"third-party-skymp-client",
    )
    .unwrap();
    fs::write(
        root.join("Data/Platform/Plugins/skymp5-client-settings.txt"),
        b"third-party-skymp-settings",
    )
    .unwrap();
    fs::write(
        root.join("Data/Open Cities Skyrim.esp"),
        b"third-party-open-cities",
    )
    .unwrap();
    fs::write(plugins, plugin_lines.as_bytes()).unwrap();
}

fn input<'a>(root: &'a Path, plugins: &'a Path) -> PrerequisiteInput<'a> {
    PrerequisiteInput {
        game_root: root,
        plugin_list: plugins,
        expected_skyrim: SKYRIM_VERSION,
        expected_skse: SKSE_VERSION,
    }
}

fn file_snapshot(
    root: &Path,
    plugins: &Path,
) -> BTreeMap<String, (Vec<u8>, std::time::SystemTime)> {
    let paths = [
        root.join("SkyrimSE.exe"),
        root.join("skse64_loader.exe"),
        root.join("Data/SKSE/Plugins/versionlib-1-6-1170-0.bin"),
        root.join("Data/SKSE/Plugins/EngineFixes.dll"),
        root.join("Data/SKSE/Plugins/SkyrimPlatform.dll"),
        root.join("Data/Platform/Modules/skyrimPlatform.ts"),
        root.join("Data/Platform/UI/index.html"),
        root.join("Data/Platform/Plugins/skymp5-client.js"),
        root.join("Data/Platform/Plugins/skymp5-client-settings.txt"),
        root.join("Data/Open Cities Skyrim.esp"),
        plugins.to_owned(),
    ];

    paths
        .into_iter()
        .enumerate()
        .map(|(index, path)| {
            (
                index.to_string(),
                (
                    fs::read(&path).unwrap(),
                    fs::metadata(&path).unwrap().modified().unwrap(),
                ),
            )
        })
        .collect()
}

#[test]
fn ready_direct_layout_is_inspected_without_mutation_or_path_disclosure() {
    let game = tempdir().unwrap();
    let profile = tempdir().unwrap();
    let plugins = profile.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "# enabled plugins\n*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    let before = file_snapshot(game.path(), &plugins);

    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());

    assert_eq!(summary.gate("skyrim-runtime").state, GateState::Ready);
    assert_eq!(summary.gate("skse").state, GateState::Ready);
    assert_eq!(summary.gate("address-library").state, GateState::Ready);
    assert_eq!(summary.gate("sse-engine-fixes").state, GateState::Ready);
    assert_eq!(summary.gate("skyrim-platform").state, GateState::Ready);
    assert_eq!(summary.gate("skymp-client").state, GateState::Ready);
    assert_eq!(summary.gate("skymp-settings").state, GateState::Ready);
    assert_eq!(summary.gate("open-cities-order").state, GateState::Ready);
    assert_eq!(file_snapshot(game.path(), &plugins), before);
    let public_json = serde_json::to_string(&summary).unwrap();
    assert!(!public_json.contains(&game.path().display().to_string()));
    assert!(!public_json.contains(&profile.path().display().to_string()));
}

#[test]
fn nexus_skyrim_platform_2_9_layout_is_detected() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());

    assert_eq!(summary.gate("skyrim-platform").state, GateState::Ready);
}

#[test]
fn wrong_or_incomplete_skyrim_platform_install_fails_closed() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );

    let wrong_version =
        inspect_prerequisites_with(&input(game.path(), &plugins), &WrongPlatformVersion);
    assert_eq!(
        wrong_version.gate("skyrim-platform").state,
        GateState::Incompatible
    );

    fs::remove_file(game.path().join("Data/Platform/UI/index.html")).unwrap();
    let incomplete = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());
    assert_eq!(incomplete.gate("skyrim-platform").state, GateState::Missing);
}

#[test]
fn missing_runtime_and_root_loader_fail_their_gates() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    fs::remove_file(game.path().join("SkyrimSE.exe")).unwrap();
    fs::remove_file(game.path().join("skse64_loader.exe")).unwrap();

    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());

    assert_eq!(summary.gate("skyrim-runtime").state, GateState::Missing);
    assert_eq!(summary.gate("skse").state, GateState::Missing);
    assert_eq!(summary.gate("skymp-client").state, GateState::Ready);
}

#[test]
fn incompatible_or_unreadable_version_metadata_fails_closed() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    let mismatched = FixedVersions {
        skyrim: Some("1.6.640"),
        skse: None,
    };

    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &mismatched);

    assert_eq!(
        summary.gate("skyrim-runtime").state,
        GateState::Incompatible
    );
    assert_eq!(summary.gate("skse").state, GateState::Incompatible);
    assert_eq!(summary.gate("skymp-client").state, GateState::Ready);
}

#[test]
fn missing_skymp_client_is_not_repairable_readiness() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    fs::remove_file(game.path().join("Data/Platform/Plugins/skymp5-client.js")).unwrap();

    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());

    assert_eq!(summary.gate("skse").state, GateState::Ready);
    assert_eq!(summary.gate("skymp-client").state, GateState::Missing);
    assert_eq!(summary.gate("skymp-settings").state, GateState::Ready);
    assert_eq!(
        summary.gate("skymp-client").action,
        veloria_launcher_lib::prerequisites::PrerequisiteAction::InstallSignedPackage
    );
}

#[test]
fn each_supporting_runtime_has_an_independent_gate() {
    let cases = [
        (
            "Data/SKSE/Plugins/versionlib-1-6-1170-0.bin",
            "address-library",
        ),
        ("Data/SKSE/Plugins/EngineFixes.dll", "sse-engine-fixes"),
        (
            "Data/SKSE/Plugins/SkyrimPlatform.dll",
            "skyrim-platform",
        ),
        (
            "Data/Platform/Plugins/skymp5-client-settings.txt",
            "skymp-settings",
        ),
    ];

    for (relative, component) in cases {
        let game = tempdir().unwrap();
        let plugins = game.path().join("plugins.txt");
        write_layout(
            game.path(),
            &plugins,
            "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
        );
        fs::remove_file(game.path().join(relative)).unwrap();

        let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());
        assert_eq!(
            summary.gate(component).state,
            GateState::Missing,
            "{component}"
        );
        assert_eq!(summary.gate("skyrim-runtime").state, GateState::Ready);
    }
}

#[test]
fn disabled_or_late_open_cities_has_a_stable_order_failure() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    let disabled = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());
    assert_eq!(disabled.gate("open-cities-order").state, GateState::Missing);

    fs::write(
        &plugins,
        b"*KingdomsOfVeloria-OpenCities.esp\n*Open Cities Skyrim.esp\n",
    )
    .unwrap();
    let late = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());
    assert_eq!(
        late.gate("open-cities-order").state,
        GateState::OrderInvalid
    );
}

#[test]
fn plugin_matching_is_case_insensitive() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*OPEN CITIES SKYRIM.ESP\n*kingdomsOfVeloria-openCities.ESP\n",
    );

    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());

    assert_eq!(summary.gate("open-cities-order").state, GateState::Ready);
}

#[test]
fn malformed_or_oversized_plugin_lists_fail_closed_without_echoing_content() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(game.path(), &plugins, "*Open Cities Skyrim.esp\n");
    fs::write(&plugins, [0xff, 0xfe, 0xfd]).unwrap();

    let malformed = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());
    assert_eq!(
        malformed.gate("open-cities-order").state,
        GateState::Incompatible
    );

    fs::write(&plugins, vec![b'a'; 300_000]).unwrap();
    let oversized = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());
    assert_eq!(
        oversized.gate("open-cities-order").state,
        GateState::Incompatible
    );
    assert!(!serde_json::to_string(&oversized).unwrap().contains("aaaa"));
}

#[test]
fn mo2_usvfs_marker_is_explicitly_unsupported() {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    fs::write(game.path().join("usvfs_x64.dll"), b"mo2-marker").unwrap();

    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());

    for gate in summary.gates() {
        assert_eq!(gate.state, GateState::UnsupportedManager);
        assert!(gate.remediation.contains("direct or Vortex"));
    }
}

#[cfg(windows)]
#[test]
fn symlinked_prerequisite_that_escapes_root_is_rejected() {
    use std::{io::ErrorKind, os::windows::fs::symlink_file};

    let game = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    write_layout(
        game.path(),
        &plugins,
        "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    );
    fs::remove_file(game.path().join("SkyrimSE.exe")).unwrap();
    let outside_exe = outside.path().join("SkyrimSE.exe");
    fs::write(&outside_exe, b"outside-runtime").unwrap();
    if let Err(error) = symlink_file(&outside_exe, game.path().join("SkyrimSE.exe")) {
        if matches!(
            error.kind(),
            ErrorKind::PermissionDenied | ErrorKind::Unsupported
        ) {
            eprintln!("skipping unavailable symlink assertion: {error}");
            return;
        }
        panic!("failed to create prerequisite symlink: {error}");
    }

    let summary = inspect_prerequisites_with(&input(game.path(), &plugins), &versions());
    assert_ne!(summary.gate("skyrim-runtime").state, GateState::Ready);
}
