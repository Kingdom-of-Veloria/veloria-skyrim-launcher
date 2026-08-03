use std::path::{Path, PathBuf};

#[derive(Debug, thiserror::Error)]
#[error("the approved SKSE launch target is unavailable")]
pub struct LaunchTargetError;

pub fn resolve_skse_launch_target(game_root: &Path) -> Result<PathBuf, LaunchTargetError> {
    let root = std::fs::canonicalize(game_root).map_err(|_| LaunchTargetError)?;
    let target =
        std::fs::canonicalize(root.join("skse64_loader.exe")).map_err(|_| LaunchTargetError)?;
    if !target.is_file() || !target.starts_with(&root) {
        return Err(LaunchTargetError);
    }
    Ok(target)
}
