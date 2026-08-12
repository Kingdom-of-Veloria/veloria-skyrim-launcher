use std::fs;
use std::path::{Path, PathBuf};

use futures_util::stream;

use crate::manifest::ManagedAsset;
use crate::repair::{repair_asset_from_stream, RepairRequest};

const MAX_MANIFEST_BYTES: u64 = 512 * 1024;
const SIGNATURE_BYTES: u64 = 64;
const MAX_ASSET_BYTES: u64 = 64 * 1024 * 1024;
const ALLOWED_ASSETS: [&str; 2] = [
    "Data/Platform/Plugins/VeloriaBridge.js",
    "Data/Platform/Plugins/VeloriaBridge-settings.txt",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundledReleaseErrorCode {
    PayloadUnavailable,
    PayloadUnsafe,
    AssetUnapproved,
    SizeMismatch,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct BundledReleaseError {
    code: BundledReleaseErrorCode,
    message: &'static str,
}

impl BundledReleaseError {
    fn safe(code: BundledReleaseErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub fn code(&self) -> BundledReleaseErrorCode {
        self.code
    }
}

#[derive(Debug, Clone)]
pub struct BundledReleaseSource {
    release_root: PathBuf,
}

impl BundledReleaseSource {
    pub fn from_install_root(install_root: &Path) -> Result<Self, BundledReleaseError> {
        if !install_root.is_absolute() && install_root.components().count() == 0 {
            return Err(unavailable());
        }
        Ok(Self {
            release_root: install_root.join("local-release"),
        })
    }

    pub fn from_executable(executable: &Path) -> Result<Self, BundledReleaseError> {
        let install_root = executable.parent().ok_or_else(unavailable)?;
        Self::from_install_root(install_root)
    }

    pub fn read_manifest(&self) -> Result<Vec<u8>, BundledReleaseError> {
        self.read_bounded("manifest-v2.json", MAX_MANIFEST_BYTES, None)
    }

    pub fn read_signature(&self) -> Result<Vec<u8>, BundledReleaseError> {
        self.read_bounded("manifest-v2.sig", SIGNATURE_BYTES, Some(SIGNATURE_BYTES))
    }

    pub fn read_asset(
        &self,
        manifest_path: &str,
        expected_size: u64,
    ) -> Result<Vec<u8>, BundledReleaseError> {
        if !ALLOWED_ASSETS.contains(&manifest_path) || expected_size > MAX_ASSET_BYTES {
            return Err(BundledReleaseError::safe(
                BundledReleaseErrorCode::AssetUnapproved,
                "The signed local asset is not approved for installation.",
            ));
        }
        let relative = format!("files/{manifest_path}");
        self.read_bounded(&relative, expected_size, Some(expected_size))
    }

    pub async fn install_asset(
        &self,
        game_root: &Path,
        asset: &ManagedAsset,
    ) -> Result<(), BundledReleaseError> {
        if asset.redistribution != "veloria-owned" {
            return Err(BundledReleaseError::safe(
                BundledReleaseErrorCode::AssetUnapproved,
                "The signed local asset is not approved for installation.",
            ));
        }
        let payload = self.read_asset(&asset.path, asset.size)?;
        repair_asset_from_stream(
            RepairRequest {
                game_root,
                relative_path: &asset.path,
                expected_size: asset.size,
                expected_sha256: asset.sha256.clone(),
            },
            stream::iter(vec![Ok::<_, std::io::Error>(payload)]),
        )
        .await
        .map_err(|_| {
            BundledReleaseError::safe(
                BundledReleaseErrorCode::SizeMismatch,
                "The signed local asset failed integrity verification.",
            )
        })
    }

    fn read_bounded(
        &self,
        relative: &str,
        maximum: u64,
        exact: Option<u64>,
    ) -> Result<Vec<u8>, BundledReleaseError> {
        let root = fs::canonicalize(&self.release_root).map_err(|_| unavailable())?;
        let candidate = fs::canonicalize(self.release_root.join(relative)).map_err(|_| unavailable())?;
        if !candidate.starts_with(&root) || !candidate.is_file() {
            return Err(BundledReleaseError::safe(
                BundledReleaseErrorCode::PayloadUnsafe,
                "The signed local release payload is unsafe.",
            ));
        }
        let size = fs::metadata(&candidate).map_err(|_| unavailable())?.len();
        if size > maximum || exact.is_some_and(|expected| size != expected) {
            return Err(BundledReleaseError::safe(
                BundledReleaseErrorCode::SizeMismatch,
                "The signed local release payload has an invalid size.",
            ));
        }
        fs::read(candidate).map_err(|_| unavailable())
    }
}

fn unavailable() -> BundledReleaseError {
    BundledReleaseError::safe(
        BundledReleaseErrorCode::PayloadUnavailable,
        "The signed local release payload is unavailable.",
    )
}
