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

impl VersionMetadataReader for FixedVersions {
    fn product_version(&self, executable: &Path) -> Option<String> {
        match executable.file_name().and_then(|name| name.to_str()) {
            Some(name) if name.eq_ignore_ascii_case("SkyrimSE.exe") => {
                self.skyrim.map(str::to_owned)
            }
            Some(name) if name.eq_ignore_ascii_case("skse64_loader.exe") => {
                self.skse.map(str::to_owned)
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
    fs::write(root.join("SkyrimSE.exe"), b"skyrim-runtime").unwrap();
    fs::write(root.join("skse64_loader.exe"), b"skse-runtime").unwrap();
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
    assert_eq!(summary.gate("skse-skymp").state, GateState::Ready);
    assert_eq!(summary.gate("open-cities-order").state, GateState::Ready);
    assert_eq!(file_snapshot(game.path(), &plugins), before);
    let public_json = serde_json::to_string(&summary).unwrap();
    assert!(!public_json.contains(&game.path().display().to_string()));
    assert!(!public_json.contains(&profile.path().display().to_string()));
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
    assert_eq!(summary.gate("skse-skymp").state, GateState::Missing);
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
    assert_eq!(summary.gate("skse-skymp").state, GateState::Incompatible);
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

    assert_eq!(summary.gate("skse-skymp").state, GateState::Missing);
    assert!(summary.gate("skse-skymp").remediation.contains("manually"));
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
