use veloria_launcher_lib::admission::{
    parse_game_link_approval, validate_user_code, GameLinkApproval,
};
use veloria_launcher_lib::commands::approve_game_link;

#[test]
fn exposes_the_native_approval_command() {
    let _command = approve_game_link;
}

#[test]
fn accepts_only_the_exact_public_eight_character_code_contract() {
    assert!(validate_user_code("KOV7-M2PX").is_ok());
    for invalid in [
        "kov7-m2px",
        "KOV7M2PX",
        "KOV7-M2P",
        "KOV7-M2PX-",
        "KOV7 M2PX",
        "KOV7-M2P!",
    ] {
        assert!(validate_user_code(invalid).is_err(), "accepted {invalid}");
    }
}

#[test]
fn accepts_only_the_exact_backend_approval_response() {
    assert_eq!(
        parse_game_link_approval(br#"{"schemaVersion":1,"status":"approved"}"#).unwrap(),
        GameLinkApproval { accepted: true },
    );
    for invalid in [
        br#"{"schemaVersion":1,"status":"pending"}"#.as_slice(),
        br#"{"schemaVersion":1,"status":"approved","ticket":"secret"}"#.as_slice(),
        br#"{"status":"approved"}"#.as_slice(),
        br#"not-json"#.as_slice(),
    ] {
        assert!(parse_game_link_approval(invalid).is_err());
    }
}

#[test]
fn public_result_and_errors_do_not_expose_credentials() {
    let accepted = GameLinkApproval { accepted: true };
    assert_eq!(serde_json::to_string(&accepted).unwrap(), r#"{"accepted":true}"#);
    let error = validate_user_code("PRIVATE-TOKEN").unwrap_err();
    assert!(!format!("{error:?}").contains("PRIVATE-TOKEN"));
}
