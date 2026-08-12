use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use tempfile::tempdir;
use veloria_launcher_lib::local_world::supervisor::{
    validate_skymp_readiness_receipt, SkyMpLaunchContract,
};

const SERVER_ID: &str = "018f0000-0000-7000-8000-000000000001";
const NONCE: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUV0123456789_-";
const SECRET: &str = "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE";

fn write_fixture(root: &std::path::Path) -> SkyMpLaunchContract {
    let node_root = root.join("node-v22.23.2-win-x64");
    let server_root = root.join("skymp-server");
    let state_root = root.join("state");
    let skyrim_data = root.join("Skyrim Special Edition").join("Data");
    fs::create_dir_all(&node_root).unwrap();
    fs::create_dir_all(&server_root).unwrap();
    fs::create_dir_all(&state_root).unwrap();
    fs::create_dir_all(&skyrim_data).unwrap();
    for master in ["Skyrim.esm", "Update.esm", "Dawnguard.esm", "HearthFires.esm", "Dragonborn.esm"] {
        fs::write(skyrim_data.join(master), b"master").unwrap();
    }
    fs::write(node_root.join("node.exe"), b"node").unwrap();
    fs::write(server_root.join("skymp5-server.js"), b"server").unwrap();
    fs::write(server_root.join("VeloriaBridgeServer.js"), b"plugin").unwrap();
    fs::write(
        server_root.join("server-settings.json"),
        serde_json::to_vec(&serde_json::json!({
            "port": 7777,
            "offlineMode": true,
            "gamemodePath": "./VeloriaBridgeServer.js",
            "name": "Kingdoms of Veloria Local Staff Test",
            "maxPlayers": 8,
            "dataDir": skyrim_data,
            "loadOrder": []
        })).unwrap(),
    )
    .unwrap();
    fs::write(
        state_root.join("server-keys.json"),
        format!(
            "{{\"schemaVersion\":1,\"servers\":[{{\"serverId\":\"{SERVER_ID}\",\"current\":{{\"version\":\"local-v1\",\"secret\":\"{SECRET}\"}}}}]}}\n"
        ),
    )
    .unwrap();
    fs::write(
        state_root.join("channel-keys.json"),
        format!("{{\"schemaVersion\":1,\"current\":{{\"version\":\"local-v1\",\"secret\":\"{SECRET}\"}}}}\n"),
    )
    .unwrap();
    SkyMpLaunchContract::new(
        node_root.join("node.exe"),
        server_root.join("skymp5-server.js"),
        server_root.join("server-settings.json"),
        server_root,
        state_root.join("server-keys.json"),
        state_root,
        SERVER_ID.to_owned(),
        NONCE.to_owned(),
    )
    .unwrap()
}

fn readiness_receipt() -> Vec<u8> {
    let expires = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64 + 60;
    let canonical = format!(
        "veloria:local-skymp-ready:v1\n{SERVER_ID}\nlocal-v1\n{NONCE}\n7777\n{}\n{expires}", std::process::id()
    );
    let mut signer = Hmac::<Sha256>::new_from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(SECRET).unwrap()).unwrap();
    signer.update(canonical.as_bytes());
    serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 1,
        "serverId": SERVER_ID,
        "keyVersion": "local-v1",
        "instanceNonce": NONCE,
        "port": 7777,
        "pid": std::process::id(),
        "expiresAtUnix": expires,
        "mac": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(signer.finalize().into_bytes()),
    })).unwrap()
}

#[test]
fn fixed_launch_contract_rejects_wrong_node_settings_and_key_version() {
    let root = tempdir().unwrap();
    let valid = write_fixture(root.path());
    assert_eq!(valid.port(), 7777);
    assert_eq!(valid.key_version(), "local-v1");

    fs::write(valid.settings_path(), br#"{"port":7778}"#).unwrap();
    assert!(SkyMpLaunchContract::from_existing(&valid).is_err());
}

#[test]
fn readiness_requires_tcp_and_a_fresh_backend_signed_receipt() {
    let root = tempdir().unwrap();
    let contract = write_fixture(root.path());
    let receipt = readiness_receipt();
    assert!(validate_skymp_readiness_receipt(&contract, true, &receipt).is_ok());
    assert!(validate_skymp_readiness_receipt(&contract, false, &receipt).is_err());

    let mut tampered = receipt.clone();
    let index = tampered.iter().position(|byte| *byte == b'7').unwrap();
    tampered[index] = b'8';
    assert!(validate_skymp_readiness_receipt(&contract, true, &tampered).is_err());
    assert!(validate_skymp_readiness_receipt(&contract, true, b"{}").is_err());
}

#[test]
fn matching_contract_owns_fixed_environment_without_secret_arguments() {
    let root = tempdir().unwrap();
    let contract = write_fixture(root.path());
    let environment = contract.environment();
    assert_eq!(environment.get("SKYMP_ENVIRONMENT").map(String::as_str), Some("local"));
    assert_eq!(environment.get("SKYMP_API_ORIGIN").map(String::as_str), Some("http://127.0.0.1:33080"));
    assert_eq!(environment.get("SKYMP_SERVER_ID").map(String::as_str), Some(SERVER_ID));
    assert_eq!(environment.get("SKYMP_SERVER_KEYS_FILE").map(String::as_str), contract.key_file().to_str());
    assert!(environment.get("SKYMP_CHANNEL_KEYS_FILE").is_some());
    assert!(contract.fixed_args().iter().all(|value| !value.contains(SECRET)));
}
