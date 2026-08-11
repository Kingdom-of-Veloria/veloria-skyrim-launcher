use std::{collections::BTreeMap, fs, path::Path};

use tempfile::tempdir;
use uuid::Uuid;
use veloria_launcher_lib::{
    commands::{scan_prerequisites_with, LauncherState, ProgressEvent, ProgressStage},
    prerequisites::{GateState, VersionMetadataReader},
};

struct FixedVersions;

impl VersionMetadataReader for FixedVersions {
    fn product_version(&self, executable: &Path) -> Option<String> {
        match executable.file_name().and_then(|name| name.to_str()) {
            Some("SkyrimSE.exe") => Some("1.6.1170".to_owned()),
            Some("skse64_loader.exe") => Some("2.2.6".to_owned()),
            Some("SkyrimPlatform.dll") => Some("2.9.0".to_owned()),
            _ => None,
        }
    }
}

fn write_layout(root: &Path, plugins: &Path, include_skymp_client: bool) {
    fs::create_dir_all(root.join("Data/Platform/Plugins")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/Distribution")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/Modules")).unwrap();
    fs::create_dir_all(root.join("Data/Platform/UI")).unwrap();
    fs::create_dir_all(root.join("Data/SKSE/Plugins")).unwrap();
    fs::write(root.join("SkyrimSE.exe"), b"skyrim").unwrap();
    fs::write(root.join("skse64_loader.exe"), b"skse").unwrap();
    fs::write(
        root.join("Data/SKSE/Plugins/versionlib-1-6-1170-0.bin"),
        b"address-library",
    )
    .unwrap();
    fs::write(root.join("Data/SKSE/Plugins/EngineFixes.dll"), b"fixes").unwrap();
    fs::write(
        root.join("Data/SKSE/Plugins/SkyrimPlatform.dll"),
        b"platform",
    )
    .unwrap();
    fs::write(
        root.join("Data/Platform/Modules/skyrimPlatform.ts"),
        b"platform-module",
    )
    .unwrap();
    fs::write(root.join("Data/Platform/UI/index.html"), b"platform-ui").unwrap();
    if include_skymp_client {
        fs::write(
            root.join("Data/Platform/Plugins/skymp5-client.js"),
            b"skymp",
        )
        .unwrap();
    }
    fs::write(
        root.join("Data/Platform/Plugins/skymp5-client-settings.txt"),
        b"settings",
    )
    .unwrap();
    fs::write(root.join("Data/Open Cities Skyrim.esp"), b"open-cities").unwrap();
    fs::write(
        plugins,
        b"*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n",
    )
    .unwrap();
}

fn snapshot_tree(root: &Path) -> BTreeMap<String, Vec<u8>> {
    fn visit(root: &Path, current: &Path, files: &mut BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(current).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                visit(root, &path, files);
            } else {
                files.insert(
                    path.strip_prefix(root)
                        .unwrap()
                        .to_string_lossy()
                        .to_string(),
                    fs::read(path).unwrap(),
                );
            }
        }
    }

    let mut files = BTreeMap::new();
    visit(root, root, &mut files);
    files
}

fn scan(
    state: &LauncherState,
    installation_id: Uuid,
    plugins: &Path,
    events: &mut Vec<ProgressEvent>,
) -> veloria_launcher_lib::prerequisites::PrerequisiteSummary {
    scan_prerequisites_with(state, installation_id, plugins, &FixedVersions, |event| {
        events.push(event);
        Ok(())
    })
    .unwrap()
}

#[test]
fn offline_scan_emits_monotonic_gate_progress_and_a_terminal_event_without_writes() {
    let game = tempdir().unwrap();
    let profile = tempdir().unwrap();
    let plugins = profile.path().join("plugins.txt");
    write_layout(game.path(), &plugins, true);
    let before_game = snapshot_tree(game.path());
    let before_plugins = fs::read(&plugins).unwrap();
    let state = LauncherState::for_test();
    let selected = state
        .register_installation_for_test(game.path().to_path_buf())
        .unwrap();
    let installation_id = Uuid::parse_str(&selected.installation_id).unwrap();
    let mut events = Vec::new();

    let summary = scan(&state, installation_id, &plugins, &mut events);

    assert!(summary.all_ready());
    assert_eq!(events.len(), 10);
    assert_eq!(events[0].stage, ProgressStage::Scanning);
    assert_eq!((events[0].completed, events[0].total), (0, 8));
    for completed in 1..=8 {
        let event = &events[completed as usize];
        assert_eq!(event.stage, ProgressStage::Scanning);
        assert_eq!((event.completed, event.total), (completed, 8));
    }
    assert_eq!(events[9].stage, ProgressStage::Complete);
    assert_eq!((events[9].completed, events[9].total), (8, 8));
    assert!(events
        .windows(2)
        .all(|pair| pair[0].sequence < pair[1].sequence));
    assert_eq!(snapshot_tree(game.path()), before_game);
    assert_eq!(fs::read(&plugins).unwrap(), before_plugins);
}

#[test]
fn scan_reports_managed_bridge_presence_without_modifying_the_files() {
    let game = tempdir().unwrap();
    let profile = tempdir().unwrap();
    let plugins = profile.path().join("plugins.txt");
    write_layout(game.path(), &plugins, true);
    let bridge = game.path().join("Data/Platform/Plugins/VeloriaBridge.js");
    let settings = game
        .path()
        .join("Data/Platform/Plugins/VeloriaBridge-settings.txt");
    fs::write(&bridge, b"bridge-before-scan").unwrap();
    fs::write(&settings, b"settings-before-scan").unwrap();
    let before = snapshot_tree(game.path());
    let state = LauncherState::for_test();
    let selected = state
        .register_installation_for_test(game.path().to_path_buf())
        .unwrap();
    let installation_id = Uuid::parse_str(&selected.installation_id).unwrap();

    let present = scan(&state, installation_id, &plugins, &mut Vec::new());
    assert!(present.managed_files_present());
    assert_eq!(snapshot_tree(game.path()), before);

    fs::remove_file(settings).unwrap();
    let incomplete = scan(&state, installation_id, &plugins, &mut Vec::new());
    assert!(!incomplete.managed_files_present());
}

#[test]
fn a_repeated_scan_detects_files_installed_after_the_previous_scan() {
    let game = tempdir().unwrap();
    let profile = tempdir().unwrap();
    let plugins = profile.path().join("plugins.txt");
    write_layout(game.path(), &plugins, false);
    let state = LauncherState::for_test();
    let selected = state
        .register_installation_for_test(game.path().to_path_buf())
        .unwrap();
    let installation_id = Uuid::parse_str(&selected.installation_id).unwrap();

    let first = scan(&state, installation_id, &plugins, &mut Vec::new());
    assert_eq!(first.gate("skymp-client").state, GateState::Missing);

    fs::write(
        game.path().join("Data/Platform/Plugins/skymp5-client.js"),
        b"installed-between-scans",
    )
    .unwrap();
    let second = scan(&state, installation_id, &plugins, &mut Vec::new());
    assert_eq!(second.gate("skymp-client").state, GateState::Ready);
}

#[test]
fn an_interrupted_scan_does_not_replace_the_last_completed_summary() {
    let game = tempdir().unwrap();
    let profile = tempdir().unwrap();
    let plugins = profile.path().join("plugins.txt");
    write_layout(game.path(), &plugins, true);
    let state = LauncherState::for_test();
    let selected = state
        .register_installation_for_test(game.path().to_path_buf())
        .unwrap();
    let installation_id = Uuid::parse_str(&selected.installation_id).unwrap();
    let completed = scan(&state, installation_id, &plugins, &mut Vec::new());

    fs::remove_file(game.path().join("Data/SKSE/Plugins/EngineFixes.dll")).unwrap();
    let result =
        scan_prerequisites_with(&state, installation_id, &plugins, &FixedVersions, |event| {
            if event.completed == 3 {
                return Err(state.installation_path(Uuid::nil()).unwrap_err());
            }
            Ok(())
        });

    assert!(result.is_err());
    assert_eq!(
        state.prerequisites_for_test(installation_id).unwrap(),
        completed
    );
}
