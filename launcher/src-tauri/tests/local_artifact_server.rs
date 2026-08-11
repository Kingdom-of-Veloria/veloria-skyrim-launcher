#![cfg(feature = "local-staff-test")]

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use veloria_launcher_lib::local_world::artifacts::{ArtifactResource, LocalArtifactServer};

#[tokio::test]
async fn serves_only_allowlisted_get_and_head_with_nonce_health() {
    let root = tempdir().unwrap();
    let manifest = root.path().join("manifest-v2.json");
    let package = root.path().join("backend.zip");
    std::fs::write(&manifest, br#"{"schemaVersion":2}"#).unwrap();
    std::fs::write(&package, b"signed-package").unwrap();
    let nonce = "a".repeat(43);
    let mut server = LocalArtifactServer::start_on(
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
        vec![
            ArtifactResource::new("/manifest-v2.json", manifest, "application/json").unwrap(),
            ArtifactResource::new("/packages/backend.zip", package, "application/zip").unwrap(),
        ],
        nonce.clone(),
    )
    .await
    .unwrap();
    let base = format!("http://{}", server.local_addr());
    let client = reqwest::Client::new();

    let get = client
        .get(format!("{base}/packages/backend.zip"))
        .send()
        .await
        .unwrap();
    assert_eq!(get.status(), 200);
    assert_eq!(get.headers()["content-type"], "application/zip");
    assert_eq!(get.headers()["content-length"], "14");
    assert_eq!(get.bytes().await.unwrap().as_ref(), b"signed-package");

    let head = client
        .head(format!("{base}/manifest-v2.json"))
        .send()
        .await
        .unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()["content-length"], "19");
    assert!(head.bytes().await.unwrap().is_empty());

    for path in ["/", "/packages/"] {
        assert_eq!(
            client
                .get(format!("{base}{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
    for request in [
        b"GET /packages/../manifest-v2.json HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".as_slice(),
        b"GET /packages/%2e%2e/manifest-v2.json HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".as_slice(),
    ] {
        let mut traversal = TcpStream::connect(server.local_addr()).await.unwrap();
        traversal.write_all(request).await.unwrap();
        let mut traversal_response = Vec::new();
        traversal
            .read_to_end(&mut traversal_response)
            .await
            .unwrap();
        assert!(traversal_response.starts_with(b"HTTP/1.1 404 Not Found\r\n"));
    }
    assert_eq!(
        client
            .post(format!("{base}/manifest-v2.json"))
            .send()
            .await
            .unwrap()
            .status(),
        405
    );
    assert_eq!(
        client
            .get(format!("{base}/healthz"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        client
            .get(format!("{base}/healthz"))
            .header("x-veloria-local-instance", nonce)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    server.stop().await.unwrap();
    assert!(client.get(format!("{base}/healthz")).send().await.is_err());
}

#[tokio::test]
async fn rejects_non_loopback_and_invalid_resource_routes() {
    let file = tempdir().unwrap().path().join("missing");
    assert!(ArtifactResource::new("/private/file", file.clone(), "text/plain").is_err());
    assert!(LocalArtifactServer::start_on(
        SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
        vec![],
        "b".repeat(43),
    )
    .await
    .is_err());
}
