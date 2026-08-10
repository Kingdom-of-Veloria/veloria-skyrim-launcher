use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use futures_util::{Stream, StreamExt};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::paths::resolve_managed_path;

#[derive(Debug, Clone)]
pub struct DownloadPolicy {
    pub allowed_hosts: BTreeSet<String>,
    pub allowed_ports: BTreeSet<u16>,
    pub allow_loopback_http: bool,
}

#[derive(Debug, Clone)]
pub struct RepairRequest<'a> {
    pub game_root: &'a Path,
    pub relative_path: &'a str,
    pub expected_size: u64,
    pub expected_sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepairErrorCode {
    DownloadUrlUnapproved,
    UnsafeDestination,
    DownloadInterrupted,
    DownloadTooLarge,
    DownloadSizeMismatch,
    DownloadDigestMismatch,
    FileInUse,
    FileOperationFailed,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct RepairError {
    code: RepairErrorCode,
    message: &'static str,
}

impl RepairError {
    fn safe(code: RepairErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub fn code(&self) -> RepairErrorCode {
        self.code
    }
}

struct TemporaryFile {
    path: PathBuf,
    armed: bool,
}

impl TemporaryFile {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TemporaryFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub fn validate_download_url(url: &str, policy: &DownloadPolicy) -> Result<Url, RepairError> {
    let parsed = Url::parse(url).map_err(|_| unapproved_url())?;
    let approved_scheme = parsed.scheme() == "https"
        || (policy.allow_loopback_http
            && parsed.scheme() == "http"
            && parsed.host_str().is_some_and(|host| {
                host == "localhost"
                    || host
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback())
            }));
    let approved = approved_scheme
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed
            .host_str()
            .is_some_and(|host| policy.allowed_hosts.contains(&host.to_ascii_lowercase()))
        && parsed
            .port_or_known_default()
            .is_some_and(|port| policy.allowed_ports.contains(&port));

    if !approved {
        return Err(unapproved_url());
    }

    Ok(parsed)
}

pub fn build_download_client(policy: &DownloadPolicy) -> Result<reqwest::Client, RepairError> {
    let redirect_policy = policy.clone();
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("redirect limit exceeded");
            }
            if validate_download_url(attempt.url().as_str(), &redirect_policy).is_err() {
                return attempt.error("redirect destination is not approved");
            }
            attempt.follow()
        }))
        .build()
        .map_err(|_| file_operation_failed())
}

pub async fn repair_asset(
    client: &reqwest::Client,
    policy: &DownloadPolicy,
    request: RepairRequest<'_>,
    download_url: &str,
) -> Result<(), RepairError> {
    let url = validate_download_url(download_url, policy)?;
    let response = client.get(url).send().await.map_err(|_| interrupted())?;
    if !response.status().is_success() {
        return Err(interrupted());
    }
    if response
        .content_length()
        .is_some_and(|length| length > request.expected_size)
    {
        return Err(RepairError::safe(
            RepairErrorCode::DownloadTooLarge,
            "The download exceeded its signed size limit.",
        ));
    }

    let stream = response
        .bytes_stream()
        .map(|chunk| chunk.map(|bytes| bytes.to_vec()).map_err(io::Error::other));
    repair_asset_from_stream(request, stream).await
}

pub async fn repair_asset_from_stream<S, E>(
    request: RepairRequest<'_>,
    mut stream: S,
) -> Result<(), RepairError>
where
    S: Stream<Item = Result<Vec<u8>, E>> + Unpin,
{
    let initial_target = resolve_managed_path(request.game_root, request.relative_path)
        .map_err(|_| unsafe_destination())?;
    let parent = initial_target.parent().ok_or_else(unsafe_destination)?;
    fs::create_dir_all(parent).map_err(|_| file_operation_failed())?;

    let target = resolve_managed_path(request.game_root, request.relative_path)
        .map_err(|_| unsafe_destination())?;
    let parent = target.parent().ok_or_else(unsafe_destination)?;
    let file_name = target.file_name().ok_or_else(unsafe_destination)?;
    let temp_name = format!(
        ".{}.veloria-download-{}.tmp",
        file_name.to_string_lossy(),
        Uuid::new_v4()
    );
    let temp_path = parent.join(temp_name);
    let mut cleanup = TemporaryFile::new(temp_path.clone());
    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|_| file_operation_failed())?;
    let mut received = 0_u64;
    let mut hasher = Sha256::new();

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| interrupted())?;
        received = received
            .checked_add(chunk.len() as u64)
            .ok_or_else(download_too_large)?;
        if received > request.expected_size {
            return Err(download_too_large());
        }
        temp_file
            .write_all(&chunk)
            .map_err(|_| file_operation_failed())?;
        hasher.update(&chunk);
    }

    if received != request.expected_size {
        return Err(RepairError::safe(
            RepairErrorCode::DownloadSizeMismatch,
            "The download did not match its signed size.",
        ));
    }
    let actual_hash = format!("{:x}", hasher.finalize());
    if !actual_hash.eq_ignore_ascii_case(&request.expected_sha256) {
        return Err(RepairError::safe(
            RepairErrorCode::DownloadDigestMismatch,
            "The download did not match its signed digest.",
        ));
    }

    temp_file.flush().map_err(|_| file_operation_failed())?;
    temp_file.sync_all().map_err(|_| file_operation_failed())?;
    drop(temp_file);

    let revalidated_target = resolve_managed_path(request.game_root, request.relative_path)
        .map_err(|_| unsafe_destination())?;
    if revalidated_target != target {
        return Err(unsafe_destination());
    }

    atomic_replace(&temp_path, &target)?;
    cleanup.disarm();
    Ok(())
}

fn unapproved_url() -> RepairError {
    RepairError::safe(
        RepairErrorCode::DownloadUrlUnapproved,
        "The download URL is not approved.",
    )
}

fn unsafe_destination() -> RepairError {
    RepairError::safe(
        RepairErrorCode::UnsafeDestination,
        "The repair destination is unsafe.",
    )
}

fn interrupted() -> RepairError {
    RepairError::safe(
        RepairErrorCode::DownloadInterrupted,
        "The download was interrupted.",
    )
}

fn download_too_large() -> RepairError {
    RepairError::safe(
        RepairErrorCode::DownloadTooLarge,
        "The download exceeded its signed size limit.",
    )
}

fn file_operation_failed() -> RepairError {
    RepairError::safe(
        RepairErrorCode::FileOperationFailed,
        "The launcher could not safely update the managed file.",
    )
}

#[cfg(windows)]
pub(crate) fn atomic_replace(source: &Path, destination: &Path) -> Result<(), RepairError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_SHARING_VIOLATION, FALSE};
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_WRITE_THROUGH, REPLACE_FILE_FLAGS,
    };

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    let source_wide = wide(source);
    let destination_wide = wide(destination);
    let result = unsafe {
        if destination.exists() {
            ReplaceFileW(
                destination_wide.as_ptr(),
                source_wide.as_ptr(),
                std::ptr::null(),
                0 as REPLACE_FILE_FLAGS,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        } else {
            MoveFileExW(
                source_wide.as_ptr(),
                destination_wide.as_ptr(),
                MOVEFILE_WRITE_THROUGH,
            )
        }
    };
    if result != FALSE {
        return Ok(());
    }

    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) {
        return Err(RepairError::safe(
            RepairErrorCode::FileInUse,
            "The managed file is currently in use.",
        ));
    }
    Err(file_operation_failed())
}

#[cfg(not(windows))]
pub(crate) fn atomic_replace(source: &Path, destination: &Path) -> Result<(), RepairError> {
    fs::rename(source, destination).map_err(|_| file_operation_failed())
}
