use chrono::{TimeZone, Utc};
use serde_json::json;
use veloria_launcher_lib::local_world::contracts::{
    LocalComponentId, LocalComponentSnapshot, LocalComponentState, LocalWorldRequest,
    LocalWorldSnapshot, LocalWorldState,
};
use veloria_launcher_lib::local_world::control::{
    decode_control_request, encode_control_request, LocalWorldControlClient, MAX_CONTROL_FRAME_BYTES,
};

#[test]
fn snapshot_serializes_only_the_closed_sanitized_contract() {
    let snapshot = LocalWorldSnapshot::new(
        None,
        LocalWorldState::Ready,
        LocalComponentId::ORDER
            .map(|component_id| LocalComponentSnapshot {
                component_id,
                label: component_id.public_label().to_owned(),
                state: LocalComponentState::Ready,
                remediation_code: None,
            })
            .to_vec(),
        Utc.with_ymd_and_hms(2026, 8, 11, 16, 0, 0).unwrap(),
        Utc.with_ymd_and_hms(2026, 8, 11, 16, 0, 15).unwrap(),
    )
    .unwrap();
    let value = serde_json::to_value(snapshot).unwrap();
    let encoded = serde_json::to_string(&value).unwrap();

    assert_eq!(value["components"].as_array().unwrap().len(), 5);
    for forbidden in [
        "path",
        "url",
        "args",
        "environment",
        "secret",
        "token",
        "password",
        "command",
    ] {
        assert!(!encoded.to_ascii_lowercase().contains(forbidden));
    }
}

#[test]
fn component_ids_match_the_launcher_wire_contract() {
    assert_eq!(
        serde_json::to_value(LocalComponentId::ORDER).unwrap(),
        json!(["mariadb", "redis", "fastify", "artifact_server", "skymp"]),
    );
}

#[test]
fn malformed_or_injected_lifecycle_requests_fail_closed() {
    assert!(serde_json::from_value::<LocalWorldRequest>(json!({
        "schemaVersion": 1,
        "intent": "start",
        "path": "C:/attacker.exe"
    }))
    .is_err());
    assert!(serde_json::from_value::<LocalWorldRequest>(json!({
        "schemaVersion": 1,
        "intent": "restart-everything"
    }))
    .is_err());
}

#[test]
fn snapshots_require_exact_component_order_and_fresh_times() {
    let components = LocalComponentId::ORDER
        .map(|component_id| LocalComponentSnapshot {
            component_id,
            label: component_id.public_label().to_owned(),
            state: LocalComponentState::Stopped,
            remediation_code: None,
        })
        .to_vec();
    let observed = Utc.with_ymd_and_hms(2026, 8, 11, 16, 0, 0).unwrap();

    assert!(LocalWorldSnapshot::new(
        None,
        LocalWorldState::Stopped,
        components[..4].to_vec(),
        observed,
        observed,
    )
    .is_err());
    assert!(LocalWorldSnapshot::new(
        None,
        LocalWorldState::Stopped,
        components,
        observed,
        observed,
    )
    .is_err());
}

#[test]
fn authenticated_control_frames_reject_injection_wrong_nonce_and_oversize() {
    let valid = encode_control_request(
        veloria_launcher_lib::local_world::contracts::LocalWorldIntent::Start,
        "private-instance-nonce",
    )
    .unwrap();
    assert_eq!(
        decode_control_request(&valid, "private-instance-nonce")
            .unwrap()
            .schema_version,
        1
    );
    assert!(decode_control_request(&valid, "wrong-nonce").is_err());
    assert!(decode_control_request(
        &vec![b'x'; MAX_CONTROL_FRAME_BYTES + 1],
        "private-instance-nonce"
    )
    .is_err());
    for injected in ["path", "args", "url", "port", "environment", "componentId"] {
        let mut value: serde_json::Value = serde_json::from_slice(&valid).unwrap();
        value[injected] = json!("hostile");
        assert!(decode_control_request(
            &serde_json::to_vec(&value).unwrap(),
            "private-instance-nonce"
        )
        .is_err());
    }
}

#[test]
fn launcher_bootstrap_accepts_only_the_fixed_sibling_host_name() {
    assert!(LocalWorldControlClient::with_sidecar(
        "private-instance-nonce-private-instance-nonce".to_owned(),
        std::path::PathBuf::from(r"C:\Program Files\Kingdoms of Veloria\local-world-host.exe"),
    )
    .is_ok());
    assert!(LocalWorldControlClient::with_sidecar(
        "private-instance-nonce-private-instance-nonce".to_owned(),
        std::path::PathBuf::from(r"C:\Temp\custom-host.exe"),
    )
    .is_err());
}

#[cfg(windows)]
#[tokio::test]
async fn protected_named_pipe_round_trip_returns_only_a_valid_snapshot() {
    use veloria_launcher_lib::local_world::contracts::LocalWorldIntent;
    use veloria_launcher_lib::local_world::control::{decode_control_response, windows_pipe};

    let server = tokio::spawn(async {
        windows_pipe::serve_one(|request| async move {
            let decoded = decode_control_request(&request, "private-instance-nonce")?;
            assert_eq!(decoded.intent, LocalWorldIntent::Snapshot);
            let observed = Utc::now();
            let snapshot = LocalWorldSnapshot::new(
                None,
                LocalWorldState::Stopped,
                LocalComponentId::ORDER
                    .map(|component_id| LocalComponentSnapshot {
                        component_id,
                        label: component_id.public_label().to_owned(),
                        state: LocalComponentState::Stopped,
                        remediation_code: None,
                    })
                    .to_vec(),
                observed,
                observed + chrono::Duration::seconds(15),
            )
            .unwrap();
            serde_json::to_vec(&snapshot).map_err(|_| {
                veloria_launcher_lib::local_world::control::LocalWorldControlError::Invalid
            })
        })
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    let request =
        encode_control_request(LocalWorldIntent::Snapshot, "private-instance-nonce").unwrap();
    let response = windows_pipe::exchange(&request).await.unwrap();
    assert_eq!(
        decode_control_response(&response).unwrap().state,
        LocalWorldState::Stopped
    );
    server.await.unwrap().unwrap();
}
