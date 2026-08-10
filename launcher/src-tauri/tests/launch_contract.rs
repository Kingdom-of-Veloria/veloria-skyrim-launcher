use std::fs;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tempfile::tempdir;
use veloria_launcher_lib::launch::{
    launch_verified_skse, remove_legacy_handoff, resolve_skse_launch_target, GameProcessLauncher,
    LaunchTargetError,
};

#[derive(Default)]
struct RecordingLauncher {
    calls: Mutex<Vec<(PathBuf, PathBuf)>>,
}

impl GameProcessLauncher for RecordingLauncher {
    fn spawn(&self, executable: &Path, current_directory: &Path) -> Result<(), LaunchTargetError> {
        self.calls
            .lock()
            .unwrap()
            .push((executable.to_path_buf(), current_directory.to_path_buf()));
        Ok(())
    }
}

#[test]
fn legacy_plaintext_handoff_is_removed_without_creating_a_replacement() {
    let game = tempdir().unwrap();
    let path = game
        .path()
        .join("Data/Platform/PluginsNoLoad/auth-data-no-load.js");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"//legacy secret").unwrap();

    remove_legacy_handoff(game.path()).unwrap();
    assert!(!path.exists());
    remove_legacy_handoff(game.path()).unwrap();
    assert!(!path.exists());
}

#[test]
fn launch_target_accepts_only_root_level_skse() {
    let game = tempdir().unwrap();
    fs::create_dir_all(game.path().join("Data")).unwrap();
    fs::write(
        game.path().join("Data/skse64_loader.exe"),
        b"wrong location",
    )
    .unwrap();
    assert!(resolve_skse_launch_target(game.path()).is_err());

    fs::write(game.path().join("skse64_loader.exe"), b"approved location").unwrap();
    let target = resolve_skse_launch_target(game.path()).unwrap();
    assert_eq!(
        target,
        game.path()
            .join("skse64_loader.exe")
            .canonicalize()
            .unwrap()
    );
}

#[test]
fn direct_launch_uses_only_the_verified_root_loader_and_working_directory() {
    let game = tempdir().unwrap();
    fs::write(game.path().join("skse64_loader.exe"), b"approved location").unwrap();
    let recorder = RecordingLauncher::default();

    launch_verified_skse(game.path(), &recorder).unwrap();

    let calls = recorder.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].0,
        game.path()
            .join("skse64_loader.exe")
            .canonicalize()
            .unwrap()
    );
    assert_eq!(calls[0].1, game.path().canonicalize().unwrap());
}
