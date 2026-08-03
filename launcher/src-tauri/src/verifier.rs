use std::fs::{self, File};
use std::io::{self, BufReader, Read};
use std::path::Path;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::manifest::ManagedAsset;
use crate::paths::resolve_managed_path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum IntegrityStatus {
    Valid,
    Missing,
    SizeMismatch,
    HashMismatch,
    UnsafePath,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ComponentVerification {
    pub component_id: String,
    pub relative_path: String,
    pub expected_size: u64,
    pub observed_size: Option<u64>,
    pub status: IntegrityStatus,
    pub repair_eligible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VerificationReport {
    pub components: Vec<ComponentVerification>,
}

#[derive(Debug, thiserror::Error)]
#[error("The launcher could not read a managed component.")]
pub struct VerificationError {
    #[source]
    source: io::Error,
}

impl From<io::Error> for VerificationError {
    fn from(source: io::Error) -> Self {
        Self { source }
    }
}

pub trait FileDigester {
    fn digest_file(&self, path: &Path) -> io::Result<String>;
}

pub struct Sha256FileDigester;

impl FileDigester for Sha256FileDigester {
    fn digest_file(&self, path: &Path) -> io::Result<String> {
        let file = File::open(path)?;
        let mut reader = BufReader::new(file);
        let mut hasher = Sha256::new();
        let mut buffer = [0_u8; 64 * 1024];

        loop {
            let read = reader.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }

        Ok(format!("{:x}", hasher.finalize()))
    }
}

pub fn verify_managed_assets(
    game_root: &Path,
    assets: &[ManagedAsset],
) -> Result<VerificationReport, VerificationError> {
    let digester = Sha256FileDigester;
    let components = assets
        .iter()
        .map(|asset| verify_managed_asset_with(game_root, asset, &digester))
        .collect::<Result<Vec<_>, _>>()?;

    Ok(VerificationReport { components })
}

pub fn verify_managed_asset_with(
    game_root: &Path,
    asset: &ManagedAsset,
    digester: &impl FileDigester,
) -> Result<ComponentVerification, VerificationError> {
    let repair_eligible =
        asset.policy == "managed-strict" && asset.redistribution == "veloria-owned";
    let mut result = ComponentVerification {
        component_id: asset.id.clone(),
        relative_path: asset.path.clone(),
        expected_size: asset.size,
        observed_size: None,
        status: IntegrityStatus::UnsafePath,
        repair_eligible,
    };

    let path = match resolve_managed_path(game_root, &asset.path) {
        Ok(path) => path,
        Err(_) => return Ok(result),
    };

    if !path.is_file() {
        result.status = IntegrityStatus::Missing;
        return Ok(result);
    }

    let observed_size = fs::metadata(&path)?.len();
    result.observed_size = Some(observed_size);
    if observed_size != asset.size {
        result.status = IntegrityStatus::SizeMismatch;
        return Ok(result);
    }

    let observed_hash = digester.digest_file(&path)?;
    result.status = if observed_hash.eq_ignore_ascii_case(&asset.sha256) {
        IntegrityStatus::Valid
    } else {
        IntegrityStatus::HashMismatch
    };

    Ok(result)
}
