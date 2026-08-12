use std::fs;

use tempfile::TempDir;
use veloria_launcher_lib::bundled_release::{BundledReleaseErrorCode, BundledReleaseSource};

#[test]
fn reads_only_the_fixed_manifest_signature_and_allow_listed_bridge_assets() {
    let temp = TempDir::new().unwrap();
    let release = temp.path().join("local-release");
    fs::create_dir_all(release.join("files/Data/Platform/Plugins")).unwrap();
    fs::write(release.join("manifest-v2.json"), b"manifest").unwrap();
    fs::write(release.join("manifest-v2.sig"), [7_u8; 64]).unwrap();
    fs::write(
        release.join("files/Data/Platform/Plugins/VeloriaBridge.js"),
        b"bridge",
    )
    .unwrap();
    fs::write(
        release.join("files/Data/Platform/Plugins/VeloriaBridge-settings.txt"),
        b"settings",
    )
    .unwrap();

    let source = BundledReleaseSource::from_install_root(temp.path()).unwrap();
    assert_eq!(source.read_manifest().unwrap(), b"manifest");
    assert_eq!(source.read_signature().unwrap(), [7_u8; 64]);
    assert_eq!(
        source
            .read_asset("Data/Platform/Plugins/VeloriaBridge.js", 6)
            .unwrap(),
        b"bridge"
    );
    assert_eq!(
        source
            .read_asset("Data/Platform/Plugins/VeloriaBridge-settings.txt", 8)
            .unwrap(),
        b"settings"
    );
}
#[test]
fn rejects_unapproved_paths_missing_files_and_size_mismatches() {
    let temp = TempDir::new().unwrap();
    let release = temp.path().join("local-release");
    fs::create_dir_all(release.join("files/Data/Platform/Plugins")).unwrap();
    fs::write(release.join("manifest-v2.json"), b"manifest").unwrap();
    fs::write(release.join("manifest-v2.sig"), [7_u8; 64]).unwrap();
    fs::write(
        release.join("files/Data/Platform/Plugins/VeloriaBridge.js"),
        b"bridge",
    )
    .unwrap();
    fs::write(
        release.join("files/Data/Platform/Plugins/VeloriaBridge-settings.txt"),
        b"settings",
    )
    .unwrap();
    let source = BundledReleaseSource::from_install_root(temp.path()).unwrap();

    assert_eq!(
        source.read_asset("../escape", 0).unwrap_err().code(),
        BundledReleaseErrorCode::AssetUnapproved
    );
    assert_eq!(
        source
            .read_asset("Data/Platform/Plugins/VeloriaBridge.js", 7)
            .unwrap_err()
            .code(),
        BundledReleaseErrorCode::SizeMismatch
    );
    fs::remove_file(release.join("manifest-v2.sig")).unwrap();
    assert_eq!(
        source.read_signature().unwrap_err().code(),
        BundledReleaseErrorCode::PayloadUnavailable
    );
}
