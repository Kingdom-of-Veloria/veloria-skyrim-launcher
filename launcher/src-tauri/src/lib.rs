pub mod admission;
pub mod auth;
pub mod commands;
pub mod credentials;
pub mod launch;
pub mod local_profile;
pub mod local_stack;
pub mod manifest;
pub mod paths;
pub mod prerequisites;
pub mod readiness;
pub mod repair;
pub mod ticket;
pub mod verifier;

pub const APP_IDENTIFIER: &str = "com.kingdomsofveloria.launcher";

pub fn run() {
    tauri::Builder::default()
        .manage(commands::LauncherState::new(
            commands::development_trust_policy(),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            commands::login,
            commands::restore_session,
            commands::logout,
            commands::get_account_readiness,
            commands::approve_game_link,
            commands::select_game_directory,
            commands::verify_installation,
            commands::repair_installation,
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
