use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener},
    thread,
};

use chrono::{Duration, TimeZone, Utc};
use serde_json::json;
use veloria_launcher_lib::{
    local_profile::LocalTestProfile,
    local_stack::{LocalStackClient, ServiceState},
};

fn now() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 8, 10, 12, 0, 0)
        .single()
        .unwrap()
}

fn profile(api_port: u16, skymp: SocketAddr, expires_at: &str) -> LocalTestProfile {
    let value = json!({
        "schemaVersion": 1,
        "label": "LOCAL STAFF TEST",
        "apiOrigin": format!("http://127.0.0.1:{api_port}/"),
        "websocketOrigin": format!("ws://127.0.0.1:{api_port}/"),
        "manifestUrl": format!("http://127.0.0.1:{api_port}/manifest-v2.json"),
        "skyMpHost": skymp.ip().to_string(),
        "skyMpPort": skymp.port(),
        "signingKeyId": "local-stack-contract",
        "verifyingKey": "6GXxH45rU5zB1FZXBCZE6s+ZAtQ1QG6AEMFn8l1KGPI=",
        "expiresAt": expires_at
    });
    LocalTestProfile::parse(&serde_json::to_vec(&value).unwrap(), now()).unwrap()
}

fn http_fixture(response: Vec<u8>) -> (u16, thread::JoinHandle<Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let join = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = vec![0_u8; 4096];
        let length = stream.read(&mut request).unwrap();
        stream.write_all(&response).unwrap();
        request.truncate(length);
        request
    });
    (port, join)
}

fn response(status: &str, body: &[u8], extra_headers: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra_headers}Connection: close\r\n\r\n",
        body.len()
    )
    .into_bytes()
    .into_iter()
    .chain(body.iter().copied())
    .collect()
}

fn skymp_fixture() -> (SocketAddr, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let join = thread::spawn(move || {
        let _connection = listener.accept().unwrap();
    });
    (address, join)
}

#[tokio::test]
async fn exact_backend_and_tcp_readiness_is_fresh_for_less_than_fifteen_seconds() {
    let body = br#"{"status":"ready"}"#;
    let (api_port, http) = http_fixture(response("200 OK", body, ""));
    let (skymp_address, skymp) = skymp_fixture();
    let client =
        LocalStackClient::from_profile(&profile(api_port, skymp_address, "2026-08-11T12:00:00Z"))
            .unwrap();

    let readiness = client.probe(now()).await.unwrap();

    assert_eq!(readiness.backend, ServiceState::Online);
    assert_eq!(readiness.skymp, ServiceState::Online);
    assert!(readiness.is_fresh(now() + Duration::seconds(14)));
    assert!(!readiness.is_fresh(now() + Duration::seconds(15)));
    assert!(!format!("{client:?}").contains("127.0.0.1"));
    let request = String::from_utf8(http.join().unwrap()).unwrap();
    assert!(request.starts_with("GET /readyz HTTP/1.1"));
    skymp.join().unwrap();
    let public = serde_json::to_string(&readiness).unwrap();
    assert!(!public.contains("127.0.0.1"));
    assert!(!public.contains(&api_port.to_string()));
}

#[tokio::test]
async fn non_ready_redirect_unknown_and_oversized_http_responses_fail_closed() {
    let cases = [
        response("503 Service Unavailable", br#"{"status":"not_ready"}"#, ""),
        response(
            "302 Found",
            b"",
            "Location: https://evil.example/readyz\r\n",
        ),
        response("200 OK", br#"{"status":"ready","detail":"private"}"#, ""),
        response("200 OK", &vec![b'x'; 4097], ""),
    ];

    for case in cases {
        let (api_port, http) = http_fixture(case);
        let (skymp_address, skymp) = skymp_fixture();
        let client = LocalStackClient::from_profile(&profile(
            api_port,
            skymp_address,
            "2026-08-11T12:00:00Z",
        ))
        .unwrap();

        let readiness = client.probe(now()).await.unwrap();

        assert_eq!(readiness.backend, ServiceState::NotReady);
        assert_eq!(readiness.skymp, ServiceState::Online);
        http.join().unwrap();
        skymp.join().unwrap();
    }
}

#[tokio::test]
async fn unavailable_tcp_endpoint_is_reported_without_failing_the_probe() {
    let body = br#"{"status":"ready"}"#;
    let (api_port, http) = http_fixture(response("200 OK", body, ""));
    let unavailable = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = unavailable.local_addr().unwrap();
    drop(unavailable);
    let client =
        LocalStackClient::from_profile(&profile(api_port, address, "2026-08-11T12:00:00Z"))
            .unwrap();

    let readiness = client.probe(now()).await.unwrap();

    assert_eq!(readiness.backend, ServiceState::Online);
    assert_eq!(readiness.skymp, ServiceState::Unavailable);
    http.join().unwrap();
}

#[tokio::test]
async fn expired_profile_short_circuits_both_services() {
    let unused_http = TcpListener::bind("127.0.0.1:0").unwrap();
    let api_port = unused_http.local_addr().unwrap().port();
    let unused_skymp = TcpListener::bind("127.0.0.1:0").unwrap();
    let skymp_address = unused_skymp.local_addr().unwrap();
    let client =
        LocalStackClient::from_profile(&profile(api_port, skymp_address, "2026-08-10T12:00:01Z"))
            .unwrap();

    let readiness = client.probe(now() + Duration::seconds(1)).await.unwrap();

    assert_eq!(readiness.backend, ServiceState::ProfileExpired);
    assert_eq!(readiness.skymp, ServiceState::ProfileExpired);
    assert!(!readiness.is_fresh(now() + Duration::seconds(1)));
}
