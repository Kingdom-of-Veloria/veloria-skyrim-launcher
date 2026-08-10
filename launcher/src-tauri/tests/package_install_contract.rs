use std::{
    collections::BTreeMap,
    io::{self, Cursor, Write},
    path::Path,
    sync::Mutex,
};

use futures_util::stream;
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use veloria_launcher_lib::{
    manifest::{PrerequisiteBundle, PrerequisiteBundleFile},
    package_install::{
        bundle_for_component, install_package_from_bytes, install_package_from_bytes_with,
        install_package_from_stream, PackageInstallErrorCode, PackagePromoter, PromotionError,
    },
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const CLIENT: &str = "Data/Platform/Plugins/skymp5-client.js";
const SETTINGS: &str = "Data/Platform/Plugins/skymp5-client-settings.txt";
const LICENSE: &str = "Data/Veloria/Licenses/SkyMP.txt";

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn files() -> BTreeMap<&'static str, &'static [u8]> {
    BTreeMap::from([
        (CLIENT, b"client-js".as_slice()),
        (SETTINGS, b"settings".as_slice()),
        (LICENSE, b"GPL-3.0 notice".as_slice()),
    ])
}

fn archive(entries: &[(&str, &[u8], Option<u32>)]) -> Vec<u8> {
    let mut bytes = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut bytes);
        for (name, body, permissions) in entries {
            let mut options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            if let Some(permissions) = permissions {
                options = options.unix_permissions(*permissions);
            }
            zip.start_file(*name, options).unwrap();
            zip.write_all(body).unwrap();
        }
        zip.finish().unwrap();
    }
    bytes.into_inner()
}

fn valid_archive() -> Vec<u8> {
    archive(
        &files()
            .into_iter()
            .map(|(path, body)| (path, body, Some(0o100644)))
            .collect::<Vec<_>>(),
    )
}

fn symlink_archive() -> Vec<u8> {
    let mut bytes = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut bytes);
        zip.add_symlink(
            CLIENT,
            "target",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zip.finish().unwrap();
    }
    bytes.into_inner()
}

fn bundle(archive: &[u8]) -> PrerequisiteBundle {
    PrerequisiteBundle {
        component_id: "skymp-client".to_owned(),
        version: "d85f18d".to_owned(),
        download_url: "https://cdn.kingdomsofveloria.com/prerequisites/skymp-client.zip".to_owned(),
        redistribution: "gpl-3.0".to_owned(),
        source_revision: "d85f18d808f877401c4e20484d2c2f6f73cf9caa".to_owned(),
        source_url: "https://github.com/skyrim-multiplayer/skymp".to_owned(),
        archive_sha256: digest(archive),
        archive_size: archive.len() as u64,
        files: files()
            .into_iter()
            .map(|(path, body)| PrerequisiteBundleFile {
                path: path.to_owned(),
                size: body.len() as u64,
                sha256: digest(body),
            })
            .collect(),
    }
}

fn staging_entries(root: &Path) -> Vec<String> {
    let parent = root.join("Data/Veloria");
    if !parent.exists() {
        return Vec::new();
    }
    std::fs::read_dir(parent)
        .unwrap()
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
        .filter(|name| name.starts_with(".prerequisite-staging-"))
        .collect()
}

#[test]
fn valid_signed_inventory_installs_exactly_the_three_approved_files() {
    let root = tempdir().unwrap();
    let bytes = valid_archive();

    install_package_from_bytes(root.path(), &bundle(&bytes), &bytes).unwrap();

    for (path, expected) in files() {
        assert_eq!(std::fs::read(root.path().join(path)).unwrap(), expected);
    }
    assert!(staging_entries(root.path()).is_empty());
}

#[tokio::test]
async fn interrupted_and_oversized_streams_write_nothing() {
    let bytes = valid_archive();
    for (signed_size, chunks, expected) in [
        (
            bytes.len() as u64,
            vec![Ok(bytes[..8].to_vec()), Err(io::Error::other("lost"))],
            PackageInstallErrorCode::DownloadInterrupted,
        ),
        (
            4,
            vec![Ok(bytes.clone())],
            PackageInstallErrorCode::DownloadTooLarge,
        ),
    ] {
        let root = tempdir().unwrap();
        let mut spec = bundle(&bytes);
        spec.archive_size = signed_size;
        let error = install_package_from_stream(root.path(), &spec, stream::iter(chunks))
            .await
            .unwrap_err();
        assert_eq!(error.code(), expected);
        assert!(!root.path().join(CLIENT).exists());
        assert!(staging_entries(root.path()).is_empty());
    }
}

#[test]
fn archive_size_and_digest_mismatch_fail_before_extraction() {
    let root = tempdir().unwrap();
    let bytes = valid_archive();
    let mut wrong_size = bundle(&bytes);
    wrong_size.archive_size += 1;
    assert_eq!(
        install_package_from_bytes(root.path(), &wrong_size, &bytes)
            .unwrap_err()
            .code(),
        PackageInstallErrorCode::DownloadSizeMismatch
    );
    let mut wrong_digest = bundle(&bytes);
    wrong_digest.archive_sha256 = "00".repeat(32);
    assert_eq!(
        install_package_from_bytes(root.path(), &wrong_digest, &bytes)
            .unwrap_err()
            .code(),
        PackageInstallErrorCode::DownloadDigestMismatch
    );
    assert!(staging_entries(root.path()).is_empty());
}

#[test]
fn duplicate_absolute_traversal_symlink_and_unexpected_entries_are_rejected() {
    let cases = [
        (
            archive(&[
                (CLIENT, b"client-js", None),
                ("data/platform/plugins/skymp5-client.js", b"client-js", None),
            ]),
            PackageInstallErrorCode::DuplicateEntry,
        ),
        (
            archive(&[("C:/outside.js", b"bad", None)]),
            PackageInstallErrorCode::UnsafeEntry,
        ),
        (
            archive(&[("../outside.js", b"bad", None)]),
            PackageInstallErrorCode::UnsafeEntry,
        ),
        (
            symlink_archive(),
            PackageInstallErrorCode::UnsupportedEntryType,
        ),
        (
            archive(&[("Data/Platform/Plugins/foreign.js", b"bad", None)]),
            PackageInstallErrorCode::UnexpectedEntry,
        ),
    ];
    for (bytes, expected) in cases {
        let root = tempdir().unwrap();
        let mut spec = bundle(&bytes);
        spec.archive_sha256 = digest(&bytes);
        spec.archive_size = bytes.len() as u64;
        let error = install_package_from_bytes(root.path(), &spec, &bytes).unwrap_err();
        assert_eq!(error.code(), expected);
        assert!(staging_entries(root.path()).is_empty());
    }
}

#[test]
fn missing_entry_and_entry_size_or_digest_mismatch_are_rejected() {
    let complete = valid_archive();
    let missing = archive(&[(CLIENT, b"client-js", None), (SETTINGS, b"settings", None)]);
    let root = tempdir().unwrap();
    let mut missing_spec = bundle(&missing);
    missing_spec.archive_sha256 = digest(&missing);
    missing_spec.archive_size = missing.len() as u64;
    assert_eq!(
        install_package_from_bytes(root.path(), &missing_spec, &missing)
            .unwrap_err()
            .code(),
        PackageInstallErrorCode::MissingEntry
    );

    let mut size_spec = bundle(&complete);
    size_spec.files[0].size += 1;
    assert_eq!(
        install_package_from_bytes(root.path(), &size_spec, &complete)
            .unwrap_err()
            .code(),
        PackageInstallErrorCode::EntrySizeMismatch
    );
    let mut digest_spec = bundle(&complete);
    digest_spec.files[0].sha256 = "ff".repeat(32);
    assert_eq!(
        install_package_from_bytes(root.path(), &digest_spec, &complete)
            .unwrap_err()
            .code(),
        PackageInstallErrorCode::EntryDigestMismatch
    );
}

struct FailSecondPromotion {
    calls: Mutex<usize>,
}

impl PackagePromoter for FailSecondPromotion {
    fn promote(&self, source: &Path, destination: &Path) -> Result<(), PromotionError> {
        let mut calls = self.calls.lock().unwrap();
        *calls += 1;
        if *calls == 2 {
            return Err(PromotionError);
        }
        if destination.exists() {
            std::fs::remove_file(destination).map_err(|_| PromotionError)?;
        }
        std::fs::rename(source, destination).map_err(|_| PromotionError)
    }
}

#[test]
fn promotion_failure_rolls_back_every_prior_destination_and_cleans_staging() {
    let root = tempdir().unwrap();
    for (path, old) in [
        (CLIENT, b"old-client".as_slice()),
        (SETTINGS, b"old-settings".as_slice()),
        (LICENSE, b"old-license".as_slice()),
    ] {
        let destination = root.path().join(path);
        std::fs::create_dir_all(destination.parent().unwrap()).unwrap();
        std::fs::write(destination, old).unwrap();
    }
    let bytes = valid_archive();
    let error = install_package_from_bytes_with(
        root.path(),
        &bundle(&bytes),
        &bytes,
        &FailSecondPromotion {
            calls: Mutex::new(0),
        },
    )
    .unwrap_err();

    assert_eq!(error.code(), PackageInstallErrorCode::PromotionFailed);
    assert_eq!(
        std::fs::read(root.path().join(CLIENT)).unwrap(),
        b"old-client"
    );
    assert_eq!(
        std::fs::read(root.path().join(SETTINGS)).unwrap(),
        b"old-settings"
    );
    assert_eq!(
        std::fs::read(root.path().join(LICENSE)).unwrap(),
        b"old-license"
    );
    assert!(staging_entries(root.path()).is_empty());
}

#[test]
fn command_selection_is_closed_to_the_single_signed_skymp_component() {
    let bytes = valid_archive();
    let bundles = vec![bundle(&bytes)];
    assert_eq!(
        bundle_for_component(&bundles, "skymp-client")
            .unwrap()
            .component_id,
        "skymp-client"
    );
    for component in ["skymp-settings", "skse", "../skymp-client", ""] {
        assert_eq!(
            bundle_for_component(&bundles, component)
                .unwrap_err()
                .code(),
            PackageInstallErrorCode::UnsupportedComponent
        );
    }

    let source = include_str!("../src/commands.rs");
    assert!(source.contains("fn install_signed_prerequisite("));
    assert!(!source.contains("fn install_signed_prerequisite(\n    url:"));
}
