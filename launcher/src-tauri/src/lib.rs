pub mod admission;
pub mod auth;
pub mod commands;
pub mod credentials;
pub mod launch;
pub mod local_profile;
pub mod local_stack;
#[cfg(feature = "local-staff-test")]
pub mod local_world;
pub mod manifest;
pub mod package_install;
pub mod paths;
pub mod prerequisite_actions;
pub mod prerequisites;
pub mod readiness;
pub mod repair;
pub mod ticket;
pub mod verifier;

pub const APP_IDENTIFIER: &str = "com.kingdomsofveloria.launcher";

pub const fn self_updater_enabled() -> bool {
    !cfg!(feature = "local-staff-test")
}

#[cfg(feature = "local-staff-test")]
pub fn local_world_control_from_app_data(
    app_data_dir: &std::path::Path,
) -> Result<local_world::control::LocalWorldControlClient, local_world::runtime::RuntimeError> {
    let secrets = local_world::runtime::RuntimeSecretsStore::new(app_data_dir)?.load_or_create()?;
    local_world::control::LocalWorldControlClient::new(secrets.instance_nonce().to_owned())
        .map_err(|_| local_world::runtime::RuntimeError::Invalid)
}

#[cfg(feature = "local-staff-test")]
pub fn local_world_control_from_installed_paths(
    app_data_dir: &std::path::Path,
    launcher_executable: &std::path::Path,
) -> Result<local_world::control::LocalWorldControlClient, local_world::runtime::RuntimeError> {
    let secrets = local_world::runtime::RuntimeSecretsStore::new(app_data_dir)?.load_or_create()?;
    let sidecar = launcher_executable.parent()
        .ok_or(local_world::runtime::RuntimeError::Invalid)?
        .join("local-world-host.exe");
    local_world::control::LocalWorldControlClient::with_sidecar(
        secrets.instance_nonce().to_owned(), sidecar,
    ).map_err(|_| local_world::runtime::RuntimeError::Invalid)
}

pub fn run() {
    #[cfg(feature = "local-staff-test")]
    let launcher_state = commands::LauncherState::local(
        local_profile::LocalTestProfile::embedded(chrono::Utc::now())
            .expect("the embedded Local Staff Test profile must be valid"),
    )
    .expect("the Local Staff Test services must be constructible");
    #[cfg(feature = "local-staff-test")]
    {
        let app_data = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .expect("the Local Staff Test runtime data directory must be available");
        let executable = std::env::current_exe()
            .expect("the installed launcher path must be available");
        let control = local_world_control_from_installed_paths(&app_data, &executable)
            .expect("the protected Local World control identity must be available");
        launcher_state
            .set_local_world_control(control)
            .expect("the Local World control client must be installable");
    }
    #[cfg(not(feature = "local-staff-test"))]
    let launcher_state = commands::LauncherState::new(commands::development_trust_policy());

    let builder = tauri::Builder::default()
        .manage(launcher_state)
        .plugin(tauri_plugin_dialog::init());
    let builder = if self_updater_enabled() {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };

    let builder = builder.plugin(tauri_plugin_process::init());

    #[cfg(feature = "local-staff-test")]
    builder
        .invoke_handler(tauri::generate_handler![
            commands::login,
            commands::restore_session,
            commands::logout,
            commands::get_account_readiness,
            commands::approve_game_link,
            commands::select_game_directory,
            commands::inspect_prerequisites,
            commands::scan_prerequisites,
            prerequisite_actions::open_prerequisite_action,
            commands::check_local_stack,
            commands::get_local_world,
            commands::start_local_world,
            commands::retry_local_world,
            commands::stop_local_world,
            commands::get_launch_gate,
            commands::verify_installation,
            commands::repair_installation,
            commands::install_signed_prerequisite,
            commands::launch_game,
            commands::get_operation_status,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Kingdoms of Veloria launcher");

    #[cfg(not(feature = "local-staff-test"))]
    builder
        .invoke_handler(tauri::generate_handler![
            commands::login,
            commands::restore_session,
            commands::logout,
            commands::get_account_readiness,
            commands::approve_game_link,
            commands::select_game_directory,
            commands::inspect_prerequisites,
            commands::scan_prerequisites,
            prerequisite_actions::open_prerequisite_action,
            commands::check_local_stack,
            commands::get_launch_gate,
            commands::verify_installation,
            commands::repair_installation,
            commands::install_signed_prerequisite,
            commands::launch_game,
            commands::get_operation_status,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Kingdoms of Veloria launcher");
}

#[cfg(test)]
mod tests {
    #[test]
    fn application_identifier_is_stable() {
        assert_eq!(super::APP_IDENTIFIER, "com.kingdomsofveloria.launcher");
    }
}
