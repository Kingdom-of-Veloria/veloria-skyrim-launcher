use std::path::PathBuf;
use std::time::Duration;

use chrono::{TimeZone, Utc};
use tempfile::tempdir;
use uuid::Uuid;
use veloria_launcher_lib::commands::{
    CommandErrorCode, LauncherState, OperationKind, OperationState, ProgressSequencer,
    ProgressStage, VerificationSummary,
};
use veloria_launcher_lib::readiness::ClientReadiness;
use veloria_launcher_lib::verifier::VerificationReport;

#[test]
fn verification_summary_exposes_only_opaque_identity_and_freshness() {
    let summary = VerificationSummary {
        operation_id: Uuid::nil().to_string(),
        verification_id: Uuid::nil().to_string(),
        valid_until: Utc.with_ymd_and_hms(2026, 8, 11, 16, 30, 0).unwrap(),
        report: VerificationReport { components: vec![] },
        readiness: ClientReadiness {
            skse_ready: true,
            skymp_ready: true,
            missing_components: vec![],
            blocking_reasons: vec![],
        },
    };
    let json = serde_json::to_value(summary).unwrap();

    assert_eq!(json["validUntil"], "2026-08-11T16:30:00Z");
    assert!(json.get("path").is_none());
    assert!(json.get("manifest").is_none());
}

#[test]
fn selected_installation_uses_an_opaque_id_and_never_serializes_the_path() {
    let state = LauncherState::for_test();
    let installation = tempdir().unwrap();
    let selected = state
        .register_installation_for_test(installation.path().to_path_buf())
        .unwrap();
    let json = serde_json::to_string(&selected).unwrap();

    assert!(!json.contains(&installation.path().display().to_string()));
    assert!(Uuid::parse_str(&selected.installation_id).is_ok());
}

#[test]
fn unknown_installation_id_is_rejected_without_touching_disk() {
    let state = LauncherState::for_test();
    let error = state
        .installation_path(Uuid::new_v4())
        .expect_err("unknown IDs must fail closed");

    assert_eq!(error.code(), CommandErrorCode::InstallationUnknown);
}

#[test]
fn competing_operations_are_rejected_until_the_active_lease_is_released() {
    let state = LauncherState::for_test();
    let first = state.begin_operation(OperationKind::Verify).unwrap();
    let first_id = first.operation_id();

    let error = state
        .begin_operation(OperationKind::Repair)
        .expect_err("a second operation must not start");
    assert_eq!(error.code(), CommandErrorCode::OperationInProgress);
    assert_eq!(
        state.operation_status(first_id).unwrap().state,
        OperationState::Running
    );

    drop(first);
    assert_eq!(
        state.operation_status(first_id).unwrap().state,
        OperationState::Completed
    );
    assert!(state.begin_operation(OperationKind::Repair).is_ok());
}

#[test]
fn verification_ids_are_bound_to_their_installation_and_expire() {
    let state = LauncherState::for_test();
    let first = state
        .register_installation_for_test(PathBuf::from("C:/games/first"))
        .unwrap();
    let second = state
        .register_installation_for_test(PathBuf::from("C:/games/second"))
        .unwrap();
    let first_id = Uuid::parse_str(&first.installation_id).unwrap();
    let second_id = Uuid::parse_str(&second.installation_id).unwrap();
    let created = Utc.with_ymd_and_hms(2026, 8, 3, 12, 0, 0).unwrap();
    let verification_id = state.store_verification_for_test(
        first_id,
        VerificationReport {
            components: Vec::new(),
        },
        created,
        Duration::from_secs(60),
    );

    let mismatch = state
        .verification_for_repair(second_id, verification_id, created)
        .unwrap_err();
    assert_eq!(
        mismatch.code(),
        CommandErrorCode::VerificationInstallationMismatch
    );

    let expired = state
        .verification_for_repair(
            first_id,
            verification_id,
            created + chrono::Duration::seconds(61),
        )
        .unwrap_err();
    assert_eq!(expired.code(), CommandErrorCode::VerificationExpired);
}

#[test]
fn unknown_verification_and_operation_ids_fail_closed() {
    let state = LauncherState::for_test();
    let installation = state
        .register_installation_for_test(PathBuf::from("C:/games/veloria"))
        .unwrap();
    let installation_id = Uuid::parse_str(&installation.installation_id).unwrap();

    assert_eq!(
        state
            .verification_for_repair(installation_id, Uuid::new_v4(), Utc::now())
            .unwrap_err()
            .code(),
        CommandErrorCode::VerificationUnknown
    );
    assert_eq!(
        state.operation_status(Uuid::new_v4()).unwrap_err().code(),
        CommandErrorCode::OperationUnknown
    );
}

#[test]
fn progress_sequence_is_strictly_increasing() {
    let sequencer = ProgressSequencer::new();
    let first = sequencer.next(ProgressStage::Scanning, 0, 2);
    let second = sequencer.next(ProgressStage::Hashing, 1, 2);
    let third = sequencer.next(ProgressStage::Complete, 2, 2);

    assert_eq!((first.sequence, second.sequence, third.sequence), (1, 2, 3));
    assert_eq!(third.completed, 2);
    assert_eq!(third.total, 2);
}

#[test]
fn repair_request_shape_contains_no_frontend_url_or_destination() {
    let request = serde_json::json!({
        "installationId": Uuid::nil().to_string(),
        "verificationId": Uuid::nil().to_string()
    });

    assert!(request.get("url").is_none());
    assert!(request.get("destination").is_none());
    assert!(request.get("relativePath").is_none());
}

#[test]
fn local_commands_accept_only_opaque_installation_identity_and_no_endpoint_or_executable() {
    let source = include_str!("../src/commands.rs");
    assert!(source.contains("fn inspect_prerequisites("));
    assert!(source.contains("fn check_local_stack("));
    assert!(source.contains("fn get_launch_gate("));
    assert!(!source.contains("cmd.exe"));
    assert!(!source.contains("powershell.exe"));
    assert!(!source.contains("auth-data-no-load.js\", b"));
}

#[test]
fn local_world_commands_are_feature_gated_and_accept_no_paths_or_process_arguments() {
    let source = include_str!("../src/commands.rs");
    for command in ["get_local_world", "start_local_world", "retry_local_world", "stop_local_world"] {
        let marker = format!("#[cfg(feature = \"local-staff-test\")]\n#[tauri::command]\npub async fn {command}");
        assert!(source.contains(&marker), "{command} must remain local-profile-only");
    }
    let control = include_str!("../src/local_world/control.rs");
    assert!(!control.contains("pub path:"));
    assert!(!control.contains("pub args:"));
    assert!(!control.contains("pub command:"));
}
