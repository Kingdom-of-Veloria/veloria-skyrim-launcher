use std::{
    io::{Read, Write},
    net::TcpListener,
};

use chrono::{TimeZone, Utc};
use url::Url;
use veloria_launcher_lib::auth::{parse_login_response, AuthClient, AuthErrorCode, AuthPolicy};
use veloria_launcher_lib::ticket::TicketClient;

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
fn local_auth_constructor_accepts_only_a_root_loopback_origin() {
    assert!(
        AuthClient::for_validated_origin(Url::parse("http://127.0.0.1:33080/").unwrap()).is_ok()
    );
    for rejected in [
        "https://127.0.0.1:33080/",
        "http://evil.example:33080/",
        "http://staff@127.0.0.1:33080/",
        "http://127.0.0.1:33080/api/",
        "http://127.0.0.1:33080/?token=private",
    ] {
        let error = AuthClient::for_validated_origin(Url::parse(rejected).unwrap()).unwrap_err();
        assert_eq!(error.code(), AuthErrorCode::InvalidOrigin);
    }
}

#[tokio::test]
async fn local_auth_client_uses_only_the_fixed_login_route() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let captured = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = vec![0_u8; 4096];
        let length = stream.read(&mut request).unwrap();
        let body = r#"{
          "accessToken":"access-secret",
          "accessExpiresIn":900,
          "refreshToken":"refresh-secret",
          "refreshExpiresIn":2592000,
          "account":{"username":"Staff","role":"staff","whitelisted":true,"approvedCharacter":true}
        }"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body,
        )
        .unwrap();
        String::from_utf8(request[..length].to_vec()).unwrap()
    });
    let client =
        AuthClient::for_validated_origin(Url::parse(&format!("http://{address}/")).unwrap())
            .unwrap();
    let now = Utc.with_ymd_and_hms(2026, 8, 10, 12, 0, 0).unwrap();

    let login = client.login("Staff", "not-logged", now).await.unwrap();

    assert_eq!(login.account.username, "Staff");
    let request = captured.join().unwrap();
    assert!(request.starts_with("POST /auth/launcher/login HTTP/1.1"));
}

#[tokio::test]
async fn local_auth_client_classifies_database_unavailability() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0_u8; 4096];
        let _ = stream.read(&mut request).unwrap();
        let body = r#"{"error":"authentication_unavailable"}"#;
        write!(
            stream,
            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body,
        )
        .unwrap();
    });
    let client =
        AuthClient::for_validated_origin(Url::parse(&format!("http://{address}/")).unwrap())
            .unwrap();
    let now = Utc.with_ymd_and_hms(2026, 8, 11, 12, 0, 0).unwrap();

    let error = client
        .login("StaffAlice", "not-logged", now)
        .await
        .unwrap_err();

    server.join().unwrap();
    assert_eq!(error.code(), AuthErrorCode::ServiceUnavailable);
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

#[tokio::test]
async fn local_ticket_client_uses_only_the_fixed_game_ticket_route() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let captured = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = vec![0_u8; 4096];
        let length = stream.read(&mut request).unwrap();
        let body = r#"{"ticket":"single-use-ticket","expiresIn":60}"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body,
        )
        .unwrap();
        String::from_utf8(request[..length].to_vec()).unwrap()
    });
    let now = Utc.with_ymd_and_hms(2026, 8, 10, 12, 0, 0).unwrap();
    let login = parse_login_response(
        br#"{
          "accessToken":"access-secret",
          "accessExpiresIn":900,
          "refreshToken":"refresh-secret",
          "refreshExpiresIn":2592000,
          "account":{"username":"Staff","role":"staff","whitelisted":true,"approvedCharacter":true}
        }"#,
        now,
    )
    .unwrap();
    let client =
        TicketClient::for_validated_origin(Url::parse(&format!("http://{address}/")).unwrap())
            .unwrap();

    let receipt = client.issue(&login.access_token, now).await.unwrap();

    assert_eq!(receipt.expires_at, now + chrono::Duration::seconds(60));
    let request = captured.join().unwrap();
    assert!(request.starts_with("POST /auth/game-ticket HTTP/1.1"));
}
