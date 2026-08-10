use std::path::{Path, PathBuf};
use std::process::Command;

use crate::paths::resolve_managed_path;
use crate::readiness::LaunchGateSnapshot;

const LEGACY_HANDOFF_PATH: &str = "Data/Platform/PluginsNoLoad/auth-data-no-load.js";

#[derive(Debug, thiserror::Error)]
#[error("the approved SKSE launch target is unavailable")]
pub struct LaunchTargetError;

pub trait GameProcessLauncher: Send + Sync {
    fn spawn(&self, executable: &Path, current_directory: &Path) -> Result<(), LaunchTargetError>;
}

pub struct DirectGameProcessLauncher;

impl GameProcessLauncher for DirectGameProcessLauncher {
    fn spawn(&self, executable: &Path, current_directory: &Path) -> Result<(), LaunchTargetError> {
        Command::new(executable)
            .current_dir(current_directory)
            .spawn()
            .map(|_| ())
            .map_err(|_| LaunchTargetError)
    }
}

pub fn remove_legacy_handoff(game_root: &Path) -> Result<(), LaunchTargetError> {
    let target =
        resolve_managed_path(game_root, LEGACY_HANDOFF_PATH).map_err(|_| LaunchTargetError)?;
    if !target.exists() {
        return Ok(());
    }
    let metadata = std::fs::symlink_metadata(&target).map_err(|_| LaunchTargetError)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(LaunchTargetError);
    }
    std::fs::remove_file(target).map_err(|_| LaunchTargetError)
}

pub fn resolve_skse_launch_target(game_root: &Path) -> Result<PathBuf, LaunchTargetError> {
    let root = std::fs::canonicalize(game_root).map_err(|_| LaunchTargetError)?;
    let target =
        std::fs::canonicalize(root.join("skse64_loader.exe")).map_err(|_| LaunchTargetError)?;
    if !target.is_file() || !target.starts_with(&root) {
        return Err(LaunchTargetError);
    }
    Ok(target)
}

pub fn launch_verified_skse(
    game_root: &Path,
    launcher: &dyn GameProcessLauncher,
) -> Result<(), LaunchTargetError> {
    let root = std::fs::canonicalize(game_root).map_err(|_| LaunchTargetError)?;
    let executable = resolve_skse_launch_target(&root)?;
    launcher.spawn(&executable, &root)
}

pub fn launch_after_gate(
    gate: &LaunchGateSnapshot,
    game_root: &Path,
    launcher: &dyn GameProcessLauncher,
) -> Result<(), LaunchTargetError> {
    if !gate.all_ready() {
        return Err(LaunchTargetError);
    }
    launch_verified_skse(game_root, launcher)
}
