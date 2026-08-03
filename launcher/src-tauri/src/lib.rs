pub mod manifest;
pub mod paths;
pub mod repair;
pub mod verifier;

pub const APP_IDENTIFIER: &str = "com.kingdomsofveloria.launcher";

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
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
