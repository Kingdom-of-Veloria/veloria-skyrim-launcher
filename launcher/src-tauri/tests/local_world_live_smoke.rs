#![cfg(feature = "local-staff-test")]

use veloria_launcher_lib::local_world::contracts::{LocalComponentState, LocalWorldState};
use veloria_launcher_lib::local_world::host::build_installed_supervisor;
use veloria_launcher_lib::local_world::runtime::RuntimeSecretsStore;
use std::io::Write;
use std::process::{Command, Stdio};

#[tokio::test]
#[ignore = "runs the installed XAMPP, Docker, Fastify, artifact, and SkyMP stack"]
async fn real_local_world_reaches_ready_and_stops_cleanly() {
    let install_root = std::env::var_os("VELORIA_LIVE_INSTALL_ROOT")
        .map(std::path::PathBuf::from)
        .expect("VELORIA_LIVE_INSTALL_ROOT must identify the staged installed layout");
    let app_data = std::env::var_os("VELORIA_LIVE_APP_DATA")
        .map(std::path::PathBuf::from)
        .expect("VELORIA_LIVE_APP_DATA must identify the disposable test state root");
    let skyrim_data = std::env::var_os("VELORIA_LIVE_SKYRIM_DATA")
        .map(std::path::PathBuf::from)
        .expect("VELORIA_LIVE_SKYRIM_DATA must identify the selected Skyrim Data directory");
    std::fs::create_dir_all(&app_data).unwrap();
    let supervisor = build_installed_supervisor(&install_root, &app_data, &skyrim_data).unwrap();

    let started = supervisor.start().await.unwrap();
    assert_eq!(started.state, LocalWorldState::Ready, "{started:?}");
    assert!(started
        .components
        .iter()
        .all(|component| component.state == LocalComponentState::Ready));

    let stopped = supervisor.stop().await.unwrap();
    assert_eq!(stopped.state, LocalWorldState::Stopped, "{stopped:?}");
}

#[tokio::test]
#[ignore = "provisions and authenticates both staff accounts against the installed local stack"]
async fn real_local_world_provisions_and_authenticates_staff_accounts() {
    let install_root = std::env::var_os("VELORIA_LIVE_INSTALL_ROOT")
        .map(std::path::PathBuf::from).expect("installed layout");
    let app_data = std::env::var_os("VELORIA_LIVE_APP_DATA")
        .map(std::path::PathBuf::from).expect("disposable app data");
    let skyrim_data = std::env::var_os("VELORIA_LIVE_SKYRIM_DATA")
        .map(std::path::PathBuf::from).expect("Skyrim Data");
    std::fs::create_dir_all(&app_data).unwrap();
    let supervisor = build_installed_supervisor(&install_root, &app_data, &skyrim_data).unwrap();
    let started = supervisor.start().await.unwrap();
    assert_eq!(started.state, LocalWorldState::Ready, "{started:?}");

    let secrets = RuntimeSecretsStore::new(&app_data).unwrap().load_or_create().unwrap();
    let password_a = format!("Local Alice {} Aa9!", uuid::Uuid::new_v4());
    let password_b = format!("Local Bob {} Bb8!", uuid::Uuid::new_v4());
    let node = install_root.join("local-world-runtime/node-v22.23.2-win-x64/node.exe");
    let backend = install_root.join("local-world-runtime/backend");
    let mut command = Command::new(node);
    command.arg(backend.join("scripts/provision-local-staff.mjs"))
        .current_dir(&backend).env_clear().env("DATABASE_URL", format!(
            "mysql://veloria_staff:{}@127.0.0.1:3306/veloria_staff_alpha",
            secrets.database_password(),
        ))
        .env("NODE_ENV", "development")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for inherited in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(inherited) { command.env(inherited, value); }
    }
    let mut child = command.spawn().unwrap();
    {
        let stdin = child.stdin.as_mut().unwrap();
        for (character, password) in [("StaffAlice", &password_a), ("StaffBob", &password_b)] {
            writeln!(stdin, "{}", serde_json::json!({"characterName":character,"password":password})).unwrap();
        }
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "staff provisioning failed: stdout={}, stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );

    let client = reqwest::Client::new();
    for (identity, password) in [("StaffAlice", &password_a), ("StaffBob", &password_b)] {
        let response = client.post("http://127.0.0.1:33080/auth/launcher/login")
            .header("x-veloria-local-instance", secrets.instance_nonce())
            .json(&serde_json::json!({"identity":identity,"password":password}))
            .send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["account"]["username"], identity);
    }

    assert_eq!(supervisor.stop().await.unwrap().state, LocalWorldState::Stopped);
}
