use std::fs;

use chrono::{TimeZone, Utc};
use tempfile::tempdir;
use veloria_launcher_lib::handoff::create_ticket_handoff;
use veloria_launcher_lib::launch::resolve_skse_launch_target;
use veloria_launcher_lib::ticket::{parse_ticket_response, TicketErrorCode};

#[test]
fn ticket_response_is_redacted_and_limited_to_sixty_seconds() {
    let now = Utc.with_ymd_and_hms(2026, 8, 3, 12, 0, 0).unwrap();
    let receipt =
        parse_ticket_response(br#"{"ticket":"one-time-secret","expiresIn":60}"#, now).unwrap();

    assert!(!format!("{receipt:?}").contains("one-time-secret"));
    assert_eq!(receipt.expires_at, now + chrono::Duration::seconds(60));

    let error = parse_ticket_response(br#"{"ticket":"too-long","expiresIn":61}"#, now).unwrap_err();
    assert_eq!(error.code(), TicketErrorCode::InvalidResponse);
}

#[test]
fn handoff_is_confined_beneath_the_game_root_and_deleted_on_drop() {
    let game = tempdir().unwrap();
    let handoff = create_ticket_handoff(game.path(), "one-time-secret").unwrap();
    let path = handoff.path().to_owned();

    assert!(path.starts_with(game.path().canonicalize().unwrap()));
    assert!(fs::read_to_string(&path)
        .unwrap()
        .contains("one-time-secret"));
    drop(handoff);
    assert!(!path.exists());
}

#[test]
fn launch_target_accepts_only_root_level_skse() {
    let game = tempdir().unwrap();
    fs::create_dir_all(game.path().join("Data")).unwrap();
    fs::write(
        game.path().join("Data/skse64_loader.exe"),
        b"wrong location",
    )
    .unwrap();
    assert!(resolve_skse_launch_target(game.path()).is_err());

    fs::write(game.path().join("skse64_loader.exe"), b"approved location").unwrap();
    let target = resolve_skse_launch_target(game.path()).unwrap();
    assert_eq!(
        target,
        game.path()
            .join("skse64_loader.exe")
            .canonicalize()
            .unwrap()
    );
}
