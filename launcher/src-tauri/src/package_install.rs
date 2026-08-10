use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::{Cursor, Read, Write},
    path::{Path, PathBuf},
};

use futures_util::{Stream, StreamExt};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zip::ZipArchive;

use crate::{
    manifest::PrerequisiteBundle,
    paths::{resolve_managed_path, validate_manifest_path},
    repair::atomic_replace,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageInstallErrorCode {
    DownloadInterrupted,
    DownloadTooLarge,
    DownloadSizeMismatch,
    DownloadDigestMismatch,
    ArchiveInvalid,
    DuplicateEntry,
    UnsafeEntry,
    UnsupportedEntryType,
    UnexpectedEntry,
    MissingEntry,
    EntrySizeMismatch,
    EntryDigestMismatch,
    FileOperationFailed,
    PromotionFailed,
    RollbackFailed,
    UnsupportedComponent,
    BundleUnavailable,
}

#[derive(Debug, thiserror::Error)]
#[error("signed prerequisite install failed ({code:?})")]
pub struct PackageInstallError {
    code: PackageInstallErrorCode,
}

impl PackageInstallError {
    fn new(code: PackageInstallErrorCode) -> Self {
        Self { code }
    }

    pub fn code(&self) -> PackageInstallErrorCode {
        self.code
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PromotionError;

pub trait PackagePromoter {
    fn promote(&self, source: &Path, destination: &Path) -> Result<(), PromotionError>;
}

pub fn bundle_for_component<'a>(
    bundles: &'a [PrerequisiteBundle],
    component_id: &str,
) -> Result<&'a PrerequisiteBundle, PackageInstallError> {
    if component_id != "skymp-client" {
        return Err(error(PackageInstallErrorCode::UnsupportedComponent));
    }
    let mut matches = bundles
        .iter()
        .filter(|bundle| bundle.component_id == component_id);
    let bundle = matches
        .next()
        .ok_or_else(|| error(PackageInstallErrorCode::BundleUnavailable))?;
    if matches.next().is_some() {
        return Err(error(PackageInstallErrorCode::BundleUnavailable));
    }
    Ok(bundle)
}

struct AtomicPackagePromoter;

impl PackagePromoter for AtomicPackagePromoter {
    fn promote(&self, source: &Path, destination: &Path) -> Result<(), PromotionError> {
        atomic_replace(source, destination).map_err(|_| PromotionError)
    }
}

struct StagingDirectory {
    path: PathBuf,
}

impl Drop for StagingDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub async fn install_package_from_stream<S, E>(
    game_root: &Path,
    bundle: &PrerequisiteBundle,
    mut stream: S,
) -> Result<(), PackageInstallError>
where
    S: Stream<Item = Result<Vec<u8>, E>> + Unpin,
{
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| error(PackageInstallErrorCode::DownloadInterrupted))?;
        let Some(next_size) = bytes.len().checked_add(chunk.len()) else {
            return Err(error(PackageInstallErrorCode::DownloadTooLarge));
        };
        if next_size as u64 > bundle.archive_size {
            return Err(error(PackageInstallErrorCode::DownloadTooLarge));
        }
        bytes.extend_from_slice(&chunk);
    }
    install_package_from_bytes(game_root, bundle, &bytes)
}

pub fn install_package_from_bytes(
    game_root: &Path,
    bundle: &PrerequisiteBundle,
    bytes: &[u8],
) -> Result<(), PackageInstallError> {
    install_package_from_bytes_with(game_root, bundle, bytes, &AtomicPackagePromoter)
}

pub fn install_package_from_bytes_with(
    game_root: &Path,
    bundle: &PrerequisiteBundle,
    bytes: &[u8],
    promoter: &dyn PackagePromoter,
) -> Result<(), PackageInstallError> {
    validate_archive(bytes, bundle)?;
    let staging = create_staging_directory(game_root)?;
    extract_validated_archive(&staging.path, bundle, bytes)?;
    promote_inventory(game_root, &staging.path, bundle, promoter)
}

fn validate_archive(bytes: &[u8], bundle: &PrerequisiteBundle) -> Result<(), PackageInstallError> {
    if bytes.len() as u64 != bundle.archive_size {
        return Err(error(PackageInstallErrorCode::DownloadSizeMismatch));
    }
    let digest = format!("{:x}", Sha256::digest(bytes));
    if digest != bundle.archive_sha256 {
        return Err(error(PackageInstallErrorCode::DownloadDigestMismatch));
    }
    Ok(())
}

fn create_staging_directory(game_root: &Path) -> Result<StagingDirectory, PackageInstallError> {
    let parent = resolve_managed_path(game_root, "Data/Veloria")
        .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
    fs::create_dir_all(&parent).map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
    let parent = resolve_managed_path(game_root, "Data/Veloria")
        .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
    let path = parent.join(format!(".prerequisite-staging-{}", Uuid::new_v4()));
    fs::create_dir(&path).map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
    Ok(StagingDirectory { path })
}

fn extract_validated_archive(
    staging: &Path,
    bundle: &PrerequisiteBundle,
    bytes: &[u8],
) -> Result<(), PackageInstallError> {
    let expected: BTreeMap<&str, _> = bundle
        .files
        .iter()
        .map(|file| (file.path.as_str(), file))
        .collect();
    let mut seen = BTreeSet::new();
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| error(PackageInstallErrorCode::ArchiveInvalid))?;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|_| error(PackageInstallErrorCode::ArchiveInvalid))?;
        let name = entry.name().to_owned();
        validate_manifest_path(&name).map_err(|_| error(PackageInstallErrorCode::UnsafeEntry))?;
        if entry.is_dir()
            || entry
                .unix_mode()
                .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(error(PackageInstallErrorCode::UnsupportedEntryType));
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(error(PackageInstallErrorCode::DuplicateEntry));
        }
        let expected_file = expected
            .get(name.as_str())
            .ok_or_else(|| error(PackageInstallErrorCode::UnexpectedEntry))?;
        if entry.size() != expected_file.size {
            return Err(error(PackageInstallErrorCode::EntrySizeMismatch));
        }

        let mut body = Vec::with_capacity(expected_file.size as usize);
        entry
            .by_ref()
            .take(expected_file.size + 1)
            .read_to_end(&mut body)
            .map_err(|_| error(PackageInstallErrorCode::ArchiveInvalid))?;
        if body.len() as u64 != expected_file.size {
            return Err(error(PackageInstallErrorCode::EntrySizeMismatch));
        }
        if format!("{:x}", Sha256::digest(&body)) != expected_file.sha256 {
            return Err(error(PackageInstallErrorCode::EntryDigestMismatch));
        }

        let output = staging_path(staging, &name);
        let parent = output
            .parent()
            .ok_or_else(|| error(PackageInstallErrorCode::UnsafeEntry))?;
        fs::create_dir_all(parent)
            .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(output)
            .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
        file.write_all(&body)
            .and_then(|_| file.flush())
            .and_then(|_| file.sync_all())
            .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
    }
    if seen.len() != expected.len() {
        return Err(error(PackageInstallErrorCode::MissingEntry));
    }
    Ok(())
}

fn promote_inventory(
    game_root: &Path,
    staging: &Path,
    bundle: &PrerequisiteBundle,
    promoter: &dyn PackagePromoter,
) -> Result<(), PackageInstallError> {
    let backup_root = staging.join("backups");
    fs::create_dir(&backup_root)
        .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
    let mut promoted: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();

    for (index, file) in bundle.files.iter().enumerate() {
        let destination = resolve_managed_path(game_root, &file.path)
            .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
        let parent = destination
            .parent()
            .ok_or_else(|| error(PackageInstallErrorCode::FileOperationFailed))?;
        fs::create_dir_all(parent)
            .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
        let destination = resolve_managed_path(game_root, &file.path)
            .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
        let source = staging_path(staging, &file.path);
        let backup = if destination.exists() {
            let backup = backup_root.join(index.to_string());
            fs::copy(&destination, &backup)
                .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
            OpenOptions::new()
                .read(true)
                .write(true)
                .open(&backup)
                .and_then(|file| file.sync_all())
                .map_err(|_| error(PackageInstallErrorCode::FileOperationFailed))?;
            Some(backup)
        } else {
            None
        };

        if promoter.promote(&source, &destination).is_err() {
            rollback_promotions(&promoted, promoter)?;
            return Err(error(PackageInstallErrorCode::PromotionFailed));
        }
        promoted.push((destination, backup));
    }
    Ok(())
}

fn rollback_promotions(
    promoted: &[(PathBuf, Option<PathBuf>)],
    promoter: &dyn PackagePromoter,
) -> Result<(), PackageInstallError> {
    let mut rollback_failed = false;
    for (destination, backup) in promoted.iter().rev() {
        if let Some(backup) = backup {
            if promoter.promote(backup, destination).is_err() {
                rollback_failed = true;
            }
        } else if destination.exists() && fs::remove_file(destination).is_err() {
            rollback_failed = true;
        }
    }
    if rollback_failed {
        Err(error(PackageInstallErrorCode::RollbackFailed))
    } else {
        Ok(())
    }
}

fn error(code: PackageInstallErrorCode) -> PackageInstallError {
    PackageInstallError::new(code)
}

fn staging_path(staging: &Path, manifest_path: &str) -> PathBuf {
    manifest_path
        .split('/')
        .fold(staging.to_path_buf(), |path, segment| path.join(segment))
}
