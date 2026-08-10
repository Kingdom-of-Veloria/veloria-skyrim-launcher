use std::{
    io::{Read, Write},
    net::TcpListener,
    thread,
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{TimeZone, Utc};
use ed25519_dalek::SigningKey;
use serde_json::json;
use tempfile::tempdir;
use uuid::Uuid;
use veloria_launcher_lib::{
    commands::{
        verify_installation_with_progress, CommandErrorCode, LauncherState, ProgressEvent,
        ProgressStage,
    },
    local_profile::LocalTestProfile,
};

fn now() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 8, 10, 12, 0, 0)
        .single()
        .unwrap()
}

fn profile(port: u16, signing_key: &SigningKey) -> LocalTestProfile {
    let value = json!({
        "schemaVersion": 1,
        "label": "LOCAL STAFF TEST",
        "apiOrigin": format!("http://127.0.0.1:{port}/"),
        "websocketOrigin": format!("ws://127.0.0.1:{port}/"),
        "manifestUrl": format!("http://127.0.0.1:{port}/manifest-v2.json"),
        "skyMpHost": "127.0.0.1",
        "skyMpPort": 7777,
        "signingKeyId": "progress-contract",
        "verifyingKey": STANDARD.encode(signing_key.verifying_key().as_bytes()),
        "expiresAt": "2026-08-11T12:00:00Z"
    });
    LocalTestProfile::parse(&serde_json::to_vec(&value).unwrap(), now()).unwrap()
}

fn registered_state(port: u16, signing_key: &SigningKey) -> (LauncherState, Uuid) {
    let state = LauncherState::local(profile(port, signing_key)).unwrap();
    let game = tempdir().unwrap();
    std::fs::write(game.path().join("SkyrimSE.exe"), b"game").unwrap();
    let retained = game.keep();
    let selected = state.register_installation_for_test(retained).unwrap();
    (state, Uuid::parse_str(&selected.installation_id).unwrap())
}

fn assert_terminal_failure(events: &[ProgressEvent]) {
    assert_eq!(events.first().unwrap().stage, ProgressStage::Preparing);
    assert_eq!(events.last().unwrap().stage, ProgressStage::Failed);
    assert!(!events
        .iter()
        .any(|event| { event.stage == ProgressStage::Scanning && event.completed == 0 }));
    assert!(events
        .windows(2)
        .all(|pair| pair[0].sequence < pair[1].sequence));
}

#[tokio::test]
async fn unavailable_manifest_service_emits_preparing_then_failed_with_a_safe_code() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let (state, installation_id) = registered_state(port, &SigningKey::from_bytes(&[3; 32]));
    let mut events = Vec::new();

    let error = verify_installation_with_progress(&state, installation_id, |event| {
        events.push(event);
        Ok(())
    })
    .await
    .unwrap_err();

    assert_eq!(error.code(), CommandErrorCode::ManifestRejected);
    assert_terminal_failure(&events);
}

#[tokio::test]
async fn invalid_manifest_signature_emits_failed_before_returning_manifest_rejected() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let fixture = thread::spawn(move || {
        for body in [b"{}".as_slice(), &[0_u8; 64]] {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 2048];
            let _ = stream.read(&mut request).unwrap();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.write_all(body).unwrap();
        }
    });
    let (state, installation_id) = registered_state(port, &SigningKey::from_bytes(&[5; 32]));
    let mut events = Vec::new();

    let error = verify_installation_with_progress(&state, installation_id, |event| {
        events.push(event);
        Ok(())
    })
    .await
    .unwrap_err();

    fixture.join().unwrap();
    assert_eq!(error.code(), CommandErrorCode::ManifestRejected);
    assert_terminal_failure(&events);
}
