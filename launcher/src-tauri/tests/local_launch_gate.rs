use chrono::{Duration, TimeZone, Utc};
use veloria_launcher_lib::readiness::{evaluate_launch_gate, LaunchGateInput};

type GateInvalidator = (&'static str, Box<dyn Fn(&mut LaunchGateInput)>);

fn now() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 8, 10, 12, 0, 0)
        .single()
        .unwrap()
}

fn ready_input() -> LaunchGateInput {
    LaunchGateInput {
        now: now(),
        profile_expires_at: Some(now() + Duration::hours(1)),
        local_stack_ready: true,
        local_stack_valid_until: Some(now() + Duration::seconds(15)),
        account_ready: true,
        installation_id: "installation-a".to_owned(),
        prerequisite_installation_id: Some("installation-a".to_owned()),
        prerequisites_ready: true,
        release_id: "release-a".to_owned(),
        verification_installation_id: Some("installation-a".to_owned()),
        verification_release_id: Some("release-a".to_owned()),
        verification_valid_until: Some(now() + Duration::minutes(30)),
        veloria_files_ready: true,
        operation_in_progress: false,
    }
}

#[test]
fn all_six_fresh_bound_gates_are_required_for_play() {
    let snapshot = evaluate_launch_gate(&ready_input());
    assert!(snapshot.all_ready());
    assert!(snapshot.blocking_codes.is_empty());

    let cases: Vec<GateInvalidator> = vec![
        (
            "profile_unavailable",
            Box::new(|input| input.profile_expires_at = None),
        ),
        (
            "local_stack_not_ready",
            Box::new(|input| input.local_stack_ready = false),
        ),
        (
            "account_not_ready",
            Box::new(|input| input.account_ready = false),
        ),
        (
            "prerequisites_not_ready",
            Box::new(|input| input.prerequisites_ready = false),
        ),
        (
            "veloria_files_not_ready",
            Box::new(|input| input.veloria_files_ready = false),
        ),
        (
            "verification_stale",
            Box::new(|input| input.verification_valid_until = None),
        ),
    ];
    for (code, invalidate) in cases {
        let mut input = ready_input();
        invalidate(&mut input);
        let snapshot = evaluate_launch_gate(&input);
        assert!(!snapshot.all_ready(), "{code} unexpectedly allowed Play");
        assert!(snapshot.blocking_codes.contains(&code), "missing {code}");
    }
}

#[test]
fn selection_release_freshness_logout_and_operation_changes_relock_play() {
    let mut installation_changed = ready_input();
    installation_changed.installation_id = "installation-b".to_owned();
    assert_eq!(
        evaluate_launch_gate(&installation_changed).blocking_codes,
        vec!["prerequisites_not_ready", "verification_stale"]
    );

    let mut release_changed = ready_input();
    release_changed.release_id = "release-b".to_owned();
    assert_eq!(
        evaluate_launch_gate(&release_changed).blocking_codes,
        vec!["verification_stale"]
    );

    let mut stack_expired = ready_input();
    stack_expired.now = now() + Duration::seconds(15);
    assert!(evaluate_launch_gate(&stack_expired)
        .blocking_codes
        .contains(&"local_stack_not_ready"));

    let mut verification_expired = ready_input();
    verification_expired.now = now() + Duration::minutes(30);
    assert!(evaluate_launch_gate(&verification_expired)
        .blocking_codes
        .contains(&"verification_stale"));

    let mut logged_out = ready_input();
    logged_out.account_ready = false;
    assert!(evaluate_launch_gate(&logged_out)
        .blocking_codes
        .contains(&"account_not_ready"));

    let mut busy = ready_input();
    busy.operation_in_progress = true;
    assert_eq!(
        evaluate_launch_gate(&busy).blocking_codes,
        vec!["operation_in_progress"]
    );
}
