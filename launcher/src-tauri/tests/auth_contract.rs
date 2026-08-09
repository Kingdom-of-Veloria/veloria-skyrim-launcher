use chrono::{TimeZone, Utc};
use veloria_launcher_lib::auth::{parse_login_response, AuthErrorCode, AuthPolicy};

#[test]
fn production_auth_policy_accepts_only_the_api_https_origin() {
    assert!(AuthPolicy::production()
        .validate_url("https://api.kingdomsofveloria.com/auth/launcher/login")
        .is_ok());

    for rejected in [
        "http://api.kingdomsofveloria.com/auth/launcher/login",
        "https://evil.example/auth/launcher/login",
        "https://api.kingdomsofveloria.com.evil.example/auth/launcher/login",
        "https://user:pass@api.kingdomsofveloria.com/auth/launcher/login",
        "https://account.kingdomsofveloria.com/auth/launcher/login",
    ] {
        assert!(
            AuthPolicy::production().validate_url(rejected).is_err(),
            "{rejected}"
        );
    }
}

#[test]
fn login_response_enforces_the_thirty_day_refresh_limit_and_redacts_tokens() {
    let now = Utc.with_ymd_and_hms(2026, 8, 3, 12, 0, 0).unwrap();
    let response = br#"{
      "accessToken":"access-secret",
      "accessExpiresIn":900,
      "refreshToken":"refresh-secret",
      "refreshExpiresIn":2592000,
      "account":{"username":"Dagmar","role":"owner","whitelisted":true,"approvedCharacter":true}
    }"#;

    let parsed = parse_login_response(response, now).unwrap();

    assert_eq!(parsed.account.username, "Dagmar");
    assert_eq!(parsed.account.role, "owner");
    assert!(!format!("{parsed:?}").contains("access-secret"));
    assert!(!format!("{parsed:?}").contains("refresh-secret"));
}

#[test]
fn login_response_rejects_refresh_lifetimes_over_thirty_days() {
    let now = Utc.with_ymd_and_hms(2026, 8, 3, 12, 0, 0).unwrap();
    let response = br#"{
      "accessToken":"access-secret",
      "accessExpiresIn":900,
      "refreshToken":"refresh-secret",
      "refreshExpiresIn":2592001,
      "account":{"username":"Dagmar","role":"owner","whitelisted":true,"approvedCharacter":true}
    }"#;

    let error = parse_login_response(response, now).unwrap_err();

    assert_eq!(error.code(), AuthErrorCode::InvalidResponse);
}

#[test]
fn login_response_rejects_access_lifetimes_over_fifteen_minutes() {
    let now = Utc.with_ymd_and_hms(2026, 8, 3, 12, 0, 0).unwrap();
    let response = br#"{
      "accessToken":"access-secret",
      "accessExpiresIn":901,
      "refreshToken":"refresh-secret",
      "refreshExpiresIn":2592000,
      "account":{"username":"Dagmar","role":"owner","whitelisted":true,"approvedCharacter":true}
    }"#;

    let error = parse_login_response(response, now).unwrap_err();

    assert_eq!(error.code(), AuthErrorCode::InvalidResponse);
}
