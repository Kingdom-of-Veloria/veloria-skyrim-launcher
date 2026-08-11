use std::path::Path;
use std::process::{Child, Command, Stdio};

use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DirectProcessError {
    #[error("local_world_executable_invalid")]
    InvalidExecutable,
    #[error("local_world_process_start_failed")]
    StartFailed,
}

pub struct OwnedProcess {
    child: Option<Child>,
    pid: u32,
    creation_fingerprint: String,
    ownership_marker: String,
}

impl std::fmt::Debug for OwnedProcess {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("OwnedProcess([REDACTED])")
    }
}

impl OwnedProcess {
    pub fn for_test(marker: &str) -> Self {
        Self {
            child: None,
            pid: 0,
            creation_fingerprint: Uuid::new_v4().to_string(),
            ownership_marker: marker.to_owned(),
        }
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn terminate(mut self) -> Result<(), DirectProcessError> {
        if let Some(mut child) = self.child.take() {
            child.kill().map_err(|_| DirectProcessError::StartFailed)?;
            child.wait().map_err(|_| DirectProcessError::StartFailed)?;
        }
        Ok(())
    }
}

pub fn validate_direct_executable(executable: impl AsRef<Path>) -> Result<(), DirectProcessError> {
    let path = executable.as_ref();
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if matches!(
        extension.to_ascii_lowercase().as_str(),
        "cmd" | "bat" | "ps1"
    ) {
        return Err(DirectProcessError::InvalidExecutable);
    }
    Ok(())
}

pub fn spawn_detached(
    executable: &Path,
    fixed_args: &[String],
    ownership_marker: String,
) -> Result<OwnedProcess, DirectProcessError> {
    spawn_detached_in(executable, fixed_args, ownership_marker, None)
}

pub fn spawn_detached_in(
    executable: &Path,
    fixed_args: &[String],
    ownership_marker: String,
    working_directory: Option<&Path>,
) -> Result<OwnedProcess, DirectProcessError> {
    validate_direct_executable(executable)?;
    let mut command = Command::new(executable);
    command
        .args(fixed_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(directory) = working_directory {
        command.current_dir(directory);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    let child = command
        .spawn()
        .map_err(|_| DirectProcessError::StartFailed)?;
    Ok(OwnedProcess {
        pid: child.id(),
        child: Some(child),
        creation_fingerprint: Uuid::new_v4().to_string(),
        ownership_marker,
    })
}

pub fn run_direct_in(
    executable: &Path,
    fixed_args: &[String],
    working_directory: &Path,
) -> Result<(), DirectProcessError> {
    validate_direct_executable(executable)?;
    let status = Command::new(executable)
        .args(fixed_args)
        .current_dir(working_directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| DirectProcessError::StartFailed)?;
    if !status.success() {
        return Err(DirectProcessError::StartFailed);
    }
    Ok(())
}

impl Drop for OwnedProcess {
    fn drop(&mut self) {
        let _ = (&self.creation_fingerprint, &self.ownership_marker);
    }
}
