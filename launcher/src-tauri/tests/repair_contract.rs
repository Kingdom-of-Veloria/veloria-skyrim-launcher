use std::collections::BTreeSet;
use std::fs;
use std::io;

use futures_util::stream;
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use veloria_launcher_lib::repair::{
    repair_asset_from_stream, validate_download_url, DownloadPolicy, RepairErrorCode, RepairRequest,
};

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn policy() -> DownloadPolicy {
    DownloadPolicy {
        allowed_hosts: BTreeSet::from(["cdn.kingdomsofveloria.com".to_owned()]),
        allowed_ports: BTreeSet::from([443]),
        allow_loopback_http: false,
    }
}

fn request<'a>(root: &'a std::path::Path, bytes: &[u8]) -> RepairRequest<'a> {
    RepairRequest {
        game_root: root,
        relative_path: "Data/Veloria/core.bin",
        expected_size: bytes.len() as u64,
        expected_sha256: digest(bytes),
    }
}

fn temporary_siblings(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let parent = root.join("Data/Veloria");
    if !parent.exists() {
        return Vec::new();
    }
    fs::read_dir(parent)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().contains(".veloria-download-"))
        })
        .collect()
}

#[test]
fn enforces_the_https_download_allow_list() {
    assert!(validate_download_url(
        "https://cdn.kingdomsofveloria.com/assets/core.bin",
        &policy()
    )
    .is_ok());

    for url in [
        "http://cdn.kingdomsofveloria.com/assets/core.bin",
        "https://user:pass@cdn.kingdomsofveloria.com/assets/core.bin",
        "https://evil.example/assets/core.bin",
        "https://cdn.kingdomsofveloria.com:8443/assets/core.bin",
    ] {
        assert!(validate_download_url(url, &policy()).is_err(), "{url}");
    }
}

#[test]
fn loopback_http_repairs_require_an_explicit_local_policy() {
    let mut local = policy();
    local.allowed_hosts = BTreeSet::from(["127.0.0.1".to_owned()]);
    local.allowed_ports = BTreeSet::from([33081]);
    assert!(
        validate_download_url("http://127.0.0.1:33081/files/Data/Veloria/core.bin", &local)
            .is_err()
    );
    local.allow_loopback_http = true;
    assert!(
        validate_download_url("http://127.0.0.1:33081/files/Data/Veloria/core.bin", &local).is_ok()
    );
    assert!(validate_download_url(
        "http://downloads.evil.example:33081/files/Data/Veloria/core.bin",
        &local
    )
    .is_err());
}

#[tokio::test]
async fn valid_stream_atomically_replaces_the_destination() {
    let installation = tempdir().unwrap();
    let destination = installation.path().join("Data/Veloria/core.bin");
    fs::create_dir_all(destination.parent().unwrap()).unwrap();
    fs::write(&destination, b"known-good-old").unwrap();
    let expected = b"new-release";
    let chunks = stream::iter(vec![
        Ok::<_, io::Error>(expected[..3].to_vec()),
        Ok(expected[3..].to_vec()),
    ]);

    repair_asset_from_stream(request(installation.path(), expected), chunks)
        .await
        .unwrap();

    assert_eq!(fs::read(destination).unwrap(), expected);
    assert!(temporary_siblings(installation.path()).is_empty());
}

#[tokio::test]
async fn wrong_digest_preserves_the_destination_and_removes_temp_file() {
    let installation = tempdir().unwrap();
    let destination = installation.path().join("Data/Veloria/core.bin");
    fs::create_dir_all(destination.parent().unwrap()).unwrap();
    fs::write(&destination, b"known-good").unwrap();
    let expected = b"right";
    let chunks = stream::iter(vec![Ok::<_, io::Error>(b"wrong".to_vec())]);

    let error = repair_asset_from_stream(request(installation.path(), expected), chunks)
        .await
        .unwrap_err();

    assert_eq!(error.code(), RepairErrorCode::DownloadDigestMismatch);
    assert_eq!(fs::read(destination).unwrap(), b"known-good");
    assert!(temporary_siblings(installation.path()).is_empty());
}

#[tokio::test]
async fn oversized_stream_is_stopped_and_preserves_the_destination() {
    let installation = tempdir().unwrap();
    let destination = installation.path().join("Data/Veloria/core.bin");
    fs::create_dir_all(destination.parent().unwrap()).unwrap();
    fs::write(&destination, b"known-good").unwrap();
    let expected = b"tiny";
    let chunks = stream::iter(vec![Ok::<_, io::Error>(b"far-too-large".to_vec())]);

    let error = repair_asset_from_stream(request(installation.path(), expected), chunks)
        .await
        .unwrap_err();

    assert_eq!(error.code(), RepairErrorCode::DownloadTooLarge);
    assert_eq!(fs::read(destination).unwrap(), b"known-good");
    assert!(temporary_siblings(installation.path()).is_empty());
}

#[tokio::test]
async fn interrupted_stream_preserves_the_destination_and_removes_temp_file() {
    let installation = tempdir().unwrap();
    let destination = installation.path().join("Data/Veloria/core.bin");
    fs::create_dir_all(destination.parent().unwrap()).unwrap();
    fs::write(&destination, b"known-good").unwrap();
    let expected = b"complete";
    let chunks = stream::iter(vec![
        Ok::<_, io::Error>(b"part".to_vec()),
        Err(io::Error::new(
            io::ErrorKind::ConnectionReset,
            "interrupted",
        )),
    ]);

    let error = repair_asset_from_stream(request(installation.path(), expected), chunks)
        .await
        .unwrap_err();

    assert_eq!(error.code(), RepairErrorCode::DownloadInterrupted);
    assert_eq!(fs::read(destination).unwrap(), b"known-good");
    assert!(temporary_siblings(installation.path()).is_empty());
}

#[tokio::test]
async fn unsafe_destination_is_rejected_before_any_write() {
    let installation = tempdir().unwrap();
    let chunks = stream::iter(vec![Ok::<_, io::Error>(b"payload".to_vec())]);
    let request = RepairRequest {
        game_root: installation.path(),
        relative_path: "../outside.bin",
        expected_size: 7,
        expected_sha256: digest(b"payload"),
    };

    let error = repair_asset_from_stream(request, chunks).await.unwrap_err();

    assert_eq!(error.code(), RepairErrorCode::UnsafeDestination);
    assert!(temporary_siblings(installation.path()).is_empty());
}
