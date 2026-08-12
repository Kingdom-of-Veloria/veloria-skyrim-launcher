use std::fs;

use sha2::{Digest, Sha256};
use tempfile::TempDir;
use veloria_launcher_lib::bundled_release::BundledReleaseSource;
use veloria_launcher_lib::manifest::ManagedAsset;

fn asset(path: &str, payload: &[u8]) -> ManagedAsset {
    ManagedAsset {
        id: path.to_owned(),
        name: path.to_owned(),
        version: "local-test".to_owned(),
        path: path.to_owned(),
        policy: "managed-strict".to_owned(),
        required: true,
        download_url: "http://127.0.0.1:1/offline".to_owned(),
        redistribution: "veloria-owned".to_owned(),
        license_reference: "Veloria".to_owned(),
        sha256: format!("{:x}", Sha256::digest(payload)),
        size: payload.len() as u64,
        restart_required: false,
    }
}
#[tokio::test]
async fn installs_both_bridge_files_without_any_server() {
    let temp = TempDir::new().unwrap();
    let release = temp.path().join("local-release");
    let files = release.join("files/Data/Platform/Plugins");
    fs::create_dir_all(&files).unwrap();
    fs::write(release.join("manifest-v2.json"), b"manifest").unwrap();
    fs::write(release.join("manifest-v2.sig"), [1_u8; 64]).unwrap();
    fs::write(files.join("VeloriaBridge.js"), b"bridge-js").unwrap();
    fs::write(files.join("VeloriaBridge-settings.txt"), b"settings").unwrap();
    let game = temp.path().join("game");
    fs::create_dir_all(&game).unwrap();
    let source = BundledReleaseSource::from_install_root(temp.path()).unwrap();

    source
        .install_asset(
            &game,
            &asset("Data/Platform/Plugins/VeloriaBridge.js", b"bridge-js"),
        )
        .await
        .unwrap();
    source
        .install_asset(
            &game,
            &asset(
                "Data/Platform/Plugins/VeloriaBridge-settings.txt",
                b"settings",
            ),
        )
        .await
        .unwrap();

    assert_eq!(
        fs::read(game.join("Data/Platform/Plugins/VeloriaBridge.js")).unwrap(),
        b"bridge-js"
    );
    assert_eq!(
        fs::read(game.join("Data/Platform/Plugins/VeloriaBridge-settings.txt")).unwrap(),
        b"settings"
    );
}

#[tokio::test]
async fn tampered_payload_does_not_replace_an_existing_bridge() {
    let temp = TempDir::new().unwrap();
    let release = temp.path().join("local-release");
    let files = release.join("files/Data/Platform/Plugins");
    fs::create_dir_all(&files).unwrap();
    fs::write(release.join("manifest-v2.json"), b"manifest").unwrap();
    fs::write(release.join("manifest-v2.sig"), [1_u8; 64]).unwrap();
    fs::write(files.join("VeloriaBridge.js"), b"tampered!").unwrap();
    fs::write(files.join("VeloriaBridge-settings.txt"), b"settings").unwrap();
    let game = temp.path().join("game");
    let target = game.join("Data/Platform/Plugins/VeloriaBridge.js");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::write(&target, b"known-good").unwrap();
    let source = BundledReleaseSource::from_install_root(temp.path()).unwrap();

    assert!(source
        .install_asset(
            &game,
            &asset("Data/Platform/Plugins/VeloriaBridge.js", b"expected!"),
        )
        .await
        .is_err());
    assert_eq!(fs::read(target).unwrap(), b"known-good");
}
