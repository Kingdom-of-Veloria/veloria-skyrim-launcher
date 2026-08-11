use chrono::{TimeZone, Utc};
use serde_json::json;
use veloria_launcher_lib::local_world::contracts::{
    LocalComponentId, LocalComponentSnapshot, LocalComponentState, LocalWorldRequest,
    LocalWorldSnapshot, LocalWorldState,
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
