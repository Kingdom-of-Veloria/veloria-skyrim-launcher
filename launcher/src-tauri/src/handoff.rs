use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::paths::resolve_managed_path;

const HANDOFF_PATH: &str = "Data/Platform/PluginsNoLoad/auth-data-no-load.js";

#[derive(Debug, thiserror::Error)]
#[error("the temporary game authentication handoff could not be created")]
pub struct HandoffError;

#[derive(Debug)]
pub struct TicketHandoff {
    path: PathBuf,
}

impl TicketHandoff {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TicketHandoff {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn create_ticket_handoff(
    game_root: &Path,
    ticket: &str,
) -> Result<TicketHandoff, HandoffError> {
    if ticket.is_empty() || ticket.len() > 512 {
        return Err(HandoffError);
    }
    let target = resolve_managed_path(game_root, HANDOFF_PATH).map_err(|_| HandoffError)?;
    let parent = target.parent().ok_or(HandoffError)?;
    fs::create_dir_all(parent).map_err(|_| HandoffError)?;
    let target = resolve_managed_path(game_root, HANDOFF_PATH).map_err(|_| HandoffError)?;
    if target.exists() {
        let metadata = fs::symlink_metadata(&target).map_err(|_| HandoffError)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(HandoffError);
        }
        fs::remove_file(&target).map_err(|_| HandoffError)?;
    }
    let temporary = parent.join(format!(".veloria-auth-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| HandoffError)?;
    let payload = serde_json::json!({ "session": ticket });
    write!(file, "//{payload}").map_err(|_| HandoffError)?;
    file.sync_all().map_err(|_| HandoffError)?;
    drop(file);
    fs::rename(&temporary, &target).map_err(|_| {
        let _ = fs::remove_file(&temporary);
        HandoffError
    })?;
    Ok(TicketHandoff { path: target })
}
