use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use sha2::{Digest, Sha256};
use tempfile::tempdir;
use veloria_launcher_lib::manifest::ManagedAsset;
use veloria_launcher_lib::verifier::{
    verify_managed_asset_with, verify_managed_assets, FileDigester, IntegrityStatus,
    Sha256FileDigester,
};

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn asset(id: &str, path: &str, bytes: &[u8]) -> ManagedAsset {
    ManagedAsset {
        id: id.to_owned(),
        name: id.to_owned(),
        version: "1.0.0".to_owned(),
        path: path.to_owned(),
        policy: "managed-strict".to_owned(),
        required: true,
        download_url: "https://cdn.kingdomsofveloria.com/test.bin".to_owned(),
        redistribution: "veloria-owned".to_owned(),
        license_reference: "ASSET-NOTICE.md".to_owned(),
        sha256: digest(bytes),
        size: bytes.len() as u64,
        restart_required: false,
    }
}

#[test]
fn reports_valid_missing_size_and_hash_states() {
    let installation = tempdir().unwrap();
    fs::create_dir_all(installation.path().join("Data/Veloria")).unwrap();
    fs::write(installation.path().join("Data/Veloria/valid.bin"), b"valid").unwrap();
    fs::write(installation.path().join("Data/Veloria/short.bin"), b"x").unwrap();
    fs::write(
        installation.path().join("Data/Veloria/corrupt.bin"),
        b"wrong",
    )
    .unwrap();

    let valid = asset("valid", "Data/Veloria/valid.bin", b"valid");
    let missing = asset("missing", "Data/Veloria/missing.bin", b"missing");
    let short = asset("short", "Data/Veloria/short.bin", b"expected-size");
    let corrupt = asset("corrupt", "Data/Veloria/corrupt.bin", b"right");

    assert_eq!(
        verify_managed_asset_with(installation.path(), &valid, &Sha256FileDigester)
            .unwrap()
            .status,
        IntegrityStatus::Valid
    );
    assert_eq!(
        verify_managed_asset_with(installation.path(), &missing, &Sha256FileDigester)
            .unwrap()
            .status,
        IntegrityStatus::Missing
    );
    assert_eq!(
        verify_managed_asset_with(installation.path(), &short, &Sha256FileDigester)
            .unwrap()
            .status,
        IntegrityStatus::SizeMismatch
    );
    assert_eq!(
        verify_managed_asset_with(installation.path(), &corrupt, &Sha256FileDigester)
            .unwrap()
            .status,
        IntegrityStatus::HashMismatch
    );
}

struct CountingDigester {
    calls: AtomicUsize,
}

impl FileDigester for CountingDigester {
    fn digest_file(&self, _path: &Path) -> std::io::Result<String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok("not-used".to_owned())
    }
}

#[test]
fn size_mismatch_does_not_hash_the_file() {
    let installation = tempdir().unwrap();
    fs::create_dir_all(installation.path().join("Data")).unwrap();
    fs::write(installation.path().join("Data/short.bin"), b"x").unwrap();
    let entry = asset("short", "Data/short.bin", b"expected-size");
    let digester = CountingDigester {
        calls: AtomicUsize::new(0),
    };

    let result = verify_managed_asset_with(installation.path(), &entry, &digester).unwrap();

    assert_eq!(result.status, IntegrityStatus::SizeMismatch);
    assert_eq!(digester.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn does_not_inventory_unknown_player_files() {
    let installation = tempdir().unwrap();
    fs::create_dir_all(installation.path().join("Data/Veloria")).unwrap();
    fs::write(
        installation.path().join("Data/Veloria/managed.bin"),
        b"managed",
    )
    .unwrap();
    fs::write(installation.path().join("Data/PersonalMod.esp"), b"private").unwrap();
    let entries = vec![asset("managed", "Data/Veloria/managed.bin", b"managed")];

    let report = verify_managed_assets(installation.path(), &entries).unwrap();
    let serialized = serde_json::to_string(&report).unwrap();

    assert_eq!(report.components.len(), 1);
    assert!(!serialized.contains("PersonalMod"));
    assert!(!serialized.contains(&installation.path().display().to_string()));
}

#[test]
fn unsafe_manifest_destination_is_reported_without_touching_outside_files() {
    let installation = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let outside_file = outside.path().join("outside.bin");
    fs::write(&outside_file, b"unchanged").unwrap();
    let entry = asset("unsafe", "../outside.bin", b"unchanged");

    let result =
        verify_managed_asset_with(installation.path(), &entry, &Sha256FileDigester).unwrap();

    assert_eq!(result.status, IntegrityStatus::UnsafePath);
    assert_eq!(fs::read(outside_file).unwrap(), b"unchanged");
}
