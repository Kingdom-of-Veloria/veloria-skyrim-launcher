use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use async_trait::async_trait;
use serde::Deserialize;
use thiserror::Error;
use super::contracts::{LocalComponentId, LocalComponentState, LocalWorldRemediationCode};
use super::process::OwnedProcess;
use super::supervisor::{LocalComponentAdapter, LocalWorldError, ProbeResult};

const PROJECT: &str = "veloria-staff-alpha";

#[doc(hidden)]
pub fn is_supported_docker_product_version(product: &str) -> bool {
    product
        .strip_prefix("29.7.")
        .is_some_and(|patch| !patch.is_empty() && patch.bytes().all(|byte| byte.is_ascii_digit()))
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum DockerError {
    #[error("local_world_docker_invalid")]
    Invalid,
    #[error("local_world_docker_unavailable")]
    Unavailable,
}

pub struct DockerComponentAdapter {
    stack: Arc<DockerStack>,
    component_id: LocalComponentId,
}

impl DockerComponentAdapter {
    pub fn new(stack: Arc<DockerStack>, component_id: LocalComponentId) -> Result<Self, DockerError> {
        if !matches!(component_id, LocalComponentId::MariaDb | LocalComponentId::Redis) {
            return Err(DockerError::Invalid);
        }
        Ok(Self { stack, component_id })
    }
}

#[async_trait]
impl LocalComponentAdapter for DockerComponentAdapter {
    fn component_id(&self) -> LocalComponentId { self.component_id }

    async fn probe(&self) -> ProbeResult {
        let state = if self.component_id == LocalComponentId::Redis {
            self.stack.probe_redis().await
        } else {
            self.stack.probe().await
        };
        match state {
            DockerProbeState::Stopped => ProbeResult::stopped(),
            DockerProbeState::Ready => ProbeResult::ready(),
            DockerProbeState::NeedsAttention => ProbeResult {
                state: LocalComponentState::NeedsAttention,
                remediation_code: Some(if self.component_id == LocalComponentId::MariaDb {
                    LocalWorldRemediationCode::DatabaseUnavailable
                } else {
                    LocalWorldRemediationCode::CacheUnavailable
                }),
            },
        }
    }

    async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
        Ok(OwnedProcess::managed(self.component_id.public_label()))
    }

    async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
        if self.component_id == LocalComponentId::Redis {
            self.stack.start_redis().await
        } else {
            self.stack.start().await
        }
        .map_err(|_| LocalWorldError::StartFailed)?;
        Ok(OwnedProcess::managed(self.component_id.public_label()))
    }

    async fn stop(&self, _process: OwnedProcess) -> Result<(), LocalWorldError> {
        if self.component_id == LocalComponentId::Redis {
            self.stack.stop_redis().await.map_err(|_| LocalWorldError::StopFailed)?;
        } else {
            self.stack.stop().await.map_err(|_| LocalWorldError::StopFailed)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DockerCommandOutput {
    pub success: bool,
    pub stdout: String,
}

impl Default for DockerCommandOutput {
    fn default() -> Self {
        Self {
            success: true,
            stdout: String::new(),
        }
    }
}

#[async_trait]
pub trait DockerCommandRunner: Send + Sync {
    async fn run(&self, executable: &Path, args: &[String]) -> DockerCommandOutput;
}

pub struct DirectDockerCommandRunner;

#[doc(hidden)]
pub const fn docker_process_creation_flags() -> u32 {
    if cfg!(windows) { 0x0800_0000 } else { 0 }
}

#[async_trait]
impl DockerCommandRunner for DirectDockerCommandRunner {
    async fn run(&self, executable: &Path, args: &[String]) -> DockerCommandOutput {
        let executable = executable.to_owned();
        let args = args.to_vec();
        tokio::task::spawn_blocking(move || {
            let mut command = Command::new(executable);
            command.args(args);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(docker_process_creation_flags());
            }
            command
                .output()
                .map(|output| DockerCommandOutput {
                    success: output.status.success(),
                    stdout: String::from_utf8(output.stdout).unwrap_or_default(),
                })
                .unwrap_or(DockerCommandOutput {
                    success: false,
                    stdout: String::new(),
                })
        })
        .await
        .unwrap_or(DockerCommandOutput {
            success: false,
            stdout: String::new(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DockerProbeState {
    Stopped,
    Ready,
    NeedsAttention,
}

pub struct DockerStack {
    executable: PathBuf,
    compose: PathBuf,
    environment: PathBuf,
    instance_id: String,
    runner: Arc<dyn DockerCommandRunner>,
}

impl DockerStack {
    pub fn new(
        executable: PathBuf,
        compose: PathBuf,
        environment: PathBuf,
        instance_id: String,
        runner: Arc<dyn DockerCommandRunner>,
    ) -> Result<Self, DockerError> {
        validate_docker_executable(&executable)?;
        Self::new_for_test(executable, compose, environment, instance_id, runner)
    }

    #[doc(hidden)]
    pub fn new_for_test(
        executable: PathBuf,
        compose: PathBuf,
        environment: PathBuf,
        instance_id: String,
        runner: Arc<dyn DockerCommandRunner>,
    ) -> Result<Self, DockerError> {
        let normalized = executable
            .to_string_lossy()
            .replace('/', "\\")
            .to_ascii_lowercase();
        if executable
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.eq_ignore_ascii_case("exe"))
            != Some(true)
            || !normalized.contains("\\program files\\docker\\")
            || compose.file_name().and_then(|value| value.to_str()) != Some("compose.yaml")
            || environment.file_name().and_then(|value| value.to_str()) != Some("runtime.env")
            || instance_id.len() != 32
            || !instance_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(DockerError::Invalid);
        }
        Ok(Self {
            executable,
            compose,
            environment,
            instance_id,
            runner,
        })
    }

    pub async fn probe(&self) -> DockerProbeState {
        let mut args = self.base_args();
        args.extend(["ps".into(), "--format".into(), "json".into()]);
        let output = self.runner.run(&self.executable, &args).await;
        if !output.success {
            return DockerProbeState::NeedsAttention;
        }
        if output.stdout.trim().is_empty() {
            return DockerProbeState::Stopped;
        }
        let entries = parse_entries(&output.stdout);
        if entries.len() != 2 {
            return DockerProbeState::NeedsAttention;
        }
        let expected_label = format!("com.kingdomsofveloria.instance={}", self.instance_id);
        let mariadb = entries.iter().any(|entry| {
            entry.project == PROJECT
                && entry.service == "mariadb"
                && entry.health == "healthy"
                && entry.labels.contains(&expected_label)
        });
        let redis = entries.iter().any(|entry| {
            entry.project == PROJECT
                && entry.service == "redis"
                && entry.health == "healthy"
                && entry.labels.contains(&expected_label)
        });
        if mariadb && redis {
            DockerProbeState::Ready
        } else {
            DockerProbeState::NeedsAttention
        }
    }

    pub async fn probe_redis(&self) -> DockerProbeState {
        let mut args = self.base_args();
        args.extend(["ps".into(), "redis".into(), "--format".into(), "json".into()]);
        let output = self.runner.run(&self.executable, &args).await;
        if !output.success {
            return DockerProbeState::NeedsAttention;
        }
        let entries = parse_entries(&output.stdout);
        if entries.is_empty() {
            return DockerProbeState::Stopped;
        }
        let expected_label = format!("com.kingdomsofveloria.instance={}", self.instance_id);
        if entries.iter().any(|entry| {
            entry.project == PROJECT
                && entry.service == "redis"
                && entry.health == "healthy"
                && entry.labels.contains(&expected_label)
        }) {
            DockerProbeState::Ready
        } else {
            DockerProbeState::NeedsAttention
        }
    }

    pub async fn start(&self) -> Result<(), DockerError> {
        let mut args = self.base_args();
        args.extend([
            "up".into(),
            "-d".into(),
            "--wait".into(),
            "mariadb".into(),
            "redis".into(),
        ]);
        if self.runner.run(&self.executable, &args).await.success {
            Ok(())
        } else {
            Err(DockerError::Unavailable)
        }
    }

    pub async fn start_redis(&self) -> Result<(), DockerError> {
        let mut args = self.base_args();
        args.extend(["up".into(), "-d".into(), "--wait".into(), "redis".into()]);
        if self.runner.run(&self.executable, &args).await.success {
            Ok(())
        } else {
            Err(DockerError::Unavailable)
        }
    }

    pub async fn stop_redis(&self) -> Result<(), DockerError> {
        let mut args = self.base_args();
        args.extend(["stop".into(), "redis".into()]);
        if self.runner.run(&self.executable, &args).await.success {
            Ok(())
        } else {
            Err(DockerError::Unavailable)
        }
    }

    pub async fn stop(&self) -> Result<(), DockerError> {
        let mut args = self.base_args();
        args.extend(["stop".into(), "redis".into(), "mariadb".into()]);
        if self.runner.run(&self.executable, &args).await.success {
            Ok(())
        } else {
            Err(DockerError::Unavailable)
        }
    }

    fn base_args(&self) -> Vec<String> {
        vec![
            "compose".into(),
            "--project-name".into(),
            PROJECT.into(),
            "--file".into(),
            self.compose.to_string_lossy().into_owned(),
            "--env-file".into(),
            self.environment.to_string_lossy().into_owned(),
        ]
    }
}

#[cfg(windows)]
fn validate_docker_executable(executable: &Path) -> Result<(), DockerError> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Security::WinTrust::{
        WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0,
        WINTRUST_FILE_INFO, WTD_CHOICE_FILE, WTD_REVOKE_NONE, WTD_STATEACTION_IGNORE,
        WTD_UICONTEXT_EXECUTE, WTD_UI_NONE,
    };
    use windows_sys::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW};

    let canonical = std::fs::canonicalize(executable).map_err(|_| {
        eprintln!("local_world_docker_path_unavailable");
        DockerError::Invalid
    })?;
    let normalized_raw = canonical
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    let normalized = normalized_raw.strip_prefix(r"\\?\").unwrap_or(&normalized_raw);
    if !normalized.starts_with(r"c:\program files\docker\") {
        eprintln!("local_world_docker_path_unapproved");
        return Err(DockerError::Invalid);
    }
    let metadata = std::fs::symlink_metadata(&canonical).map_err(|_| DockerError::Invalid)?;
    use std::os::windows::fs::MetadataExt;
    if metadata.file_attributes() & 0x400 != 0 {
        eprintln!("local_world_docker_reparse_rejected");
        return Err(DockerError::Invalid);
    }

    let wide = canonical
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut ignored = 0_u32;
    let version_size = unsafe { GetFileVersionInfoSizeW(wide.as_ptr(), &mut ignored) };
    if version_size == 0 {
        eprintln!("local_world_docker_version_unavailable");
        return Err(DockerError::Invalid);
    }
    let mut version_data = vec![0_u8; version_size as usize];
    if unsafe {
        GetFileVersionInfoW(
            wide.as_ptr(),
            0,
            version_size,
            version_data.as_mut_ptr().cast(),
        )
    } == 0
    {
        eprintln!("local_world_docker_version_read_failed");
        return Err(DockerError::Invalid);
    }
    let company = query_version_string(&version_data, "CompanyName").ok_or(DockerError::Invalid)?;
    let product =
        query_version_string(&version_data, "ProductVersion").ok_or(DockerError::Invalid)?;
    if !company.to_ascii_lowercase().contains("docker")
        || !is_supported_docker_product_version(&product)
    {
        eprintln!("local_world_docker_identity_rejected:{product}");
        return Err(DockerError::Invalid);
    }

    let mut file = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: wide.as_ptr(),
        hFile: ptr::null_mut(),
        pgKnownSubject: ptr::null_mut(),
    };
    let mut trust = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        pPolicyCallbackData: ptr::null_mut(),
        pSIPClientData: ptr::null_mut(),
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_IGNORE,
        hWVTStateData: ptr::null_mut(),
        pwszURLReference: ptr::null_mut(),
        dwProvFlags: 0,
        dwUIContext: WTD_UICONTEXT_EXECUTE,
        pSignatureSettings: ptr::null_mut(),
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let status = unsafe {
        WinVerifyTrust(
            ptr::null_mut(),
            &mut action,
            (&mut trust as *mut WINTRUST_DATA).cast::<c_void>(),
        )
    };
    if status != 0 {
        eprintln!("local_world_docker_signature_rejected:{status}");
        return Err(DockerError::Invalid);
    }
    Ok(())
}

#[cfg(windows)]
fn query_version_string(data: &[u8], name: &str) -> Option<String> {
    use std::ffi::c_void;
    use windows_sys::Win32::Storage::FileSystem::VerQueryValueW;
    let translation_query = "\\VarFileInfo\\Translation"
        .encode_utf16()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut translation = std::ptr::null_mut::<c_void>();
    let mut translation_len = 0_u32;
    if unsafe {
        VerQueryValueW(
            data.as_ptr().cast(),
            translation_query.as_ptr(),
            &mut translation,
            &mut translation_len,
        )
    } == 0
        || translation_len < 4
    {
        return None;
    }
    let pair = unsafe { std::slice::from_raw_parts(translation.cast::<u16>(), 2) };
    let query = format!("\\StringFileInfo\\{:04x}{:04x}\\{name}", pair[0], pair[1])
        .encode_utf16()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut value = std::ptr::null_mut::<c_void>();
    let mut value_len = 0_u32;
    if unsafe {
        VerQueryValueW(
            data.as_ptr().cast(),
            query.as_ptr(),
            &mut value,
            &mut value_len,
        )
    } == 0
        || value_len == 0
    {
        return None;
    }
    let wide = unsafe {
        std::slice::from_raw_parts(value.cast::<u16>(), value_len.saturating_sub(1) as usize)
    };
    Some(String::from_utf16_lossy(wide))
}

#[cfg(not(windows))]
fn validate_docker_executable(_: &Path) -> Result<(), DockerError> {
    Err(DockerError::Invalid)
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ComposeEntry {
    project: String,
    service: String,
    #[serde(default)]
    health: String,
    #[serde(default)]
    labels: String,
}

fn parse_entries(stdout: &str) -> Vec<ComposeEntry> {
    if let Ok(entries) = serde_json::from_str::<Vec<ComposeEntry>>(stdout) {
        return entries;
    }
    stdout
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect()
}
