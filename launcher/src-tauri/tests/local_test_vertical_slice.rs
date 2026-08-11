use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{Duration, TimeZone, Utc};
use futures_util::stream;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use veloria_launcher_lib::admission::{parse_game_link_approval, validate_user_code};
use veloria_launcher_lib::launch::{launch_after_gate, GameProcessLauncher, LaunchTargetError};
use veloria_launcher_lib::manifest::ManagedAsset;
use veloria_launcher_lib::prerequisites::{
    inspect_prerequisites_with, PrerequisiteInput, VersionMetadataReader,
};
use veloria_launcher_lib::readiness::{evaluate_launch_gate, LaunchGateInput};
use veloria_launcher_lib::repair::{repair_asset_from_stream, RepairRequest};
use veloria_launcher_lib::verifier::{verify_managed_assets, IntegrityStatus};
#[cfg(feature = "local-staff-test")]
use veloria_launcher_lib::local_world_control_from_app_data;

struct Versions;
impl VersionMetadataReader for Versions {
    fn product_version(&self, path: &Path) -> Option<String> {
        path.file_name().and_then(|name| name.to_str()).map(|name| {
            if name.eq_ignore_ascii_case("SkyrimSE.exe") {
                "1.6.1170"
            } else if name.eq_ignore_ascii_case("SkyrimPlatform.dll") {
                "2.9.0"
            } else {
                "2.2.6"
            }
            .to_owned()
        })
    }
}

#[derive(Default)]
struct FakeLauncher(Mutex<Vec<(PathBuf, PathBuf)>>);
impl GameProcessLauncher for FakeLauncher {
    fn spawn(&self, executable: &Path, current_directory: &Path) -> Result<(), LaunchTargetError> {
        self.0
            .lock()
            .unwrap()
            .push((executable.to_owned(), current_directory.to_owned()));
        Ok(())
    }
}

fn ready_gate() -> LaunchGateInput {
    let now = Utc
        .with_ymd_and_hms(2026, 8, 10, 12, 0, 0)
        .single()
        .unwrap();
    LaunchGateInput {
        now,
        profile_expires_at: Some(now + Duration::hours(1)),
        local_stack_ready: true,
        local_stack_valid_until: Some(now + Duration::seconds(15)),
        account_ready: true,
        installation_id: "install-a".into(),
        prerequisite_installation_id: Some("install-a".into()),
        prerequisites_ready: true,
        release_id: "release-a".into(),
        verification_installation_id: Some("install-a".into()),
        verification_release_id: Some("release-a".into()),
        verification_valid_until: Some(now + Duration::minutes(30)),
        veloria_files_ready: true,
        operation_in_progress: false,
    }
}

#[tokio::test]
async fn direct_install_repairs_only_veloria_then_launches_and_pairs_without_disk_handoff() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    std::fs::create_dir_all(root.join("Data/Platform/Plugins")).unwrap();
    std::fs::create_dir_all(root.join("Data/Platform/Distribution")).unwrap();
    std::fs::create_dir_all(root.join("Data/Platform/Modules")).unwrap();
    std::fs::create_dir_all(root.join("Data/Platform/UI")).unwrap();
    std::fs::create_dir_all(root.join("Data/SKSE/Plugins")).unwrap();
    std::fs::create_dir_all(root.join("Data/Veloria")).unwrap();
    std::fs::write(root.join("SkyrimSE.exe"), b"skyrim-third-party").unwrap();
    std::fs::write(root.join("skse64_loader.exe"), b"skse-third-party").unwrap();
    std::fs::write(
        root.join("Data/SKSE/Plugins/versionlib-1-6-1170-0.bin"),
        b"address-library-third-party",
    )
    .unwrap();
    std::fs::write(
        root.join("Data/SKSE/Plugins/EngineFixes.dll"),
        b"engine-fixes-third-party",
    )
    .unwrap();
    std::fs::write(
        root.join("Data/SKSE/Plugins/SkyrimPlatform.dll"),
        b"skyrim-platform-third-party",
    )
    .unwrap();
    std::fs::write(
        root.join("Data/Platform/Modules/skyrimPlatform.ts"),
        b"platform-module",
    )
    .unwrap();
    std::fs::write(root.join("Data/Platform/UI/index.html"), b"platform-ui").unwrap();
    std::fs::write(
        root.join("Data/Platform/Plugins/skymp5-client.js"),
        b"skymp-third-party",
    )
    .unwrap();
    std::fs::write(
        root.join("Data/Platform/Plugins/skymp5-client-settings.txt"),
        b"settings-third-party",
    )
    .unwrap();
    std::fs::write(
        root.join("Data/Open Cities Skyrim.esp"),
        b"open-cities-third-party",
    )
    .unwrap();
    let plugins = root.join("plugins.txt");
    std::fs::write(
        &plugins,
        b"*Open Cities Skyrim.esp\n*VeloriaOpenCitiesPatch.esp\n",
    )
    .unwrap();
    let third_party_before = [
        "SkyrimSE.exe",
        "skse64_loader.exe",
        "Data/Platform/Plugins/skymp5-client.js",
        "Data/Platform/Plugins/skymp5-client-settings.txt",
        "Data/Open Cities Skyrim.esp",
    ]
    .map(|path| std::fs::read(root.join(path)).unwrap());

    let prerequisites = inspect_prerequisites_with(
        &PrerequisiteInput {
            game_root: root,
            plugin_list: &plugins,
            expected_skyrim: "1.6.1170",
            expected_skse: "2.2.6",
        },
        &Versions,
    );
    assert!(prerequisites.all_ready());

    let payload = b"signed-veloria-bridge".to_vec();
    let digest = format!("{:x}", Sha256::digest(&payload));
    repair_asset_from_stream(
        RepairRequest {
            game_root: root,
            relative_path: "Data/Veloria/bridge.bin",
            expected_size: payload.len() as u64,
            expected_sha256: digest.clone(),
        },
        stream::iter(vec![Ok::<_, std::io::Error>(payload.clone())]),
    )
    .await
    .unwrap();
    let asset = ManagedAsset {
        id: "veloria-bridge".into(),
        name: "Veloria Bridge".into(),
        version: "1.0.0".into(),
        path: "Data/Veloria/bridge.bin".into(),
        policy: "managed-strict".into(),
        required: true,
        download_url: "http://127.0.0.1:33081/bridge.bin".into(),
        redistribution: "veloria-owned".into(),
        license_reference: "Veloria".into(),
        sha256: digest,
        size: payload.len() as u64,
        restart_required: false,
    };
    assert_eq!(
        verify_managed_assets(root, &[asset]).unwrap().components[0].status,
        IntegrityStatus::Valid
    );
    for (index, path) in [
        "SkyrimSE.exe",
        "skse64_loader.exe",
        "Data/Platform/Plugins/skymp5-client.js",
        "Data/Platform/Plugins/skymp5-client-settings.txt",
        "Data/Open Cities Skyrim.esp",
    ]
    .iter()
    .enumerate()
    {
        assert_eq!(
            std::fs::read(root.join(path)).unwrap(),
            third_party_before[index]
        );
    }

    let gate = evaluate_launch_gate(&ready_gate());
    let launcher = FakeLauncher::default();
    launch_after_gate(&gate, root, &launcher).unwrap();
    let launches = launcher.0.lock().unwrap();
    assert_eq!(launches.len(), 1);
    assert_eq!(launches[0].0.file_name().unwrap(), "skse64_loader.exe");
    assert_eq!(launches[0].1, std::fs::canonicalize(root).unwrap());
    drop(launches);

    let code = "KOV7-M2PX";
    validate_user_code(code).unwrap();
    assert!(
        parse_game_link_approval(br#"{"schemaVersion":1,"status":"approved"}"#)
            .unwrap()
            .accepted
    );
    assert!(!walk_bytes(root)
        .windows(code.len())
        .any(|window| window == code.as_bytes()));

    let mut stale = ready_gate();
    stale.local_stack_ready = false;
    assert!(launch_after_gate(&evaluate_launch_gate(&stale), root, &launcher).is_err());
    assert_eq!(launcher.0.lock().unwrap().len(), 1);
}

fn walk_bytes(root: &Path) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut pending = vec![root.to_owned()];
    while let Some(path) = pending.pop() {
        for entry in std::fs::read_dir(path).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                pending.push(path);
            } else if let Ok(content) = std::fs::read(path) {
                bytes.extend(content);
            }
        }
    }
    bytes
}

#[cfg(feature = "local-staff-test")]
#[test]
fn launcher_reuses_the_protected_local_world_control_identity_after_reopen() {
    let temp = TempDir::new().unwrap();
    let first = local_world_control_from_app_data(temp.path()).unwrap();
    let second = local_world_control_from_app_data(temp.path()).unwrap();

    assert_eq!(format!("{first:?}"), "LocalWorldControlClient([REDACTED])");
    assert_eq!(format!("{second:?}"), "LocalWorldControlClient([REDACTED])");
    assert_eq!(
        walk_bytes(temp.path())
            .windows(b"instanceNonce".len())
            .filter(|window| *window == b"instanceNonce")
            .count(),
        1,
        "reopening must reuse one protected runtime identity instead of creating duplicates",
    );
}
