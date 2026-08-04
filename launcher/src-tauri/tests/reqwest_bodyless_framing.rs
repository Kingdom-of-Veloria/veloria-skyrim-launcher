use std::io::{Read, Write};
use std::net::TcpListener;

#[tokio::test]
async fn reqwest_post_send_uses_supported_bodyless_framing() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind local fixture");
    let address = listener.local_addr().expect("fixture address");
    let captured = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept local request");
        let mut request = Vec::new();
        let mut buffer = [0_u8; 1024];
        loop {
            let read = stream.read(&mut buffer).expect("read local request");
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                break;
            }
        }
        stream
            .write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .expect("write local response");
        String::from_utf8(request).expect("HTTP headers are ASCII")
    });

    let response = reqwest::Client::new()
        .post(format!("http://{address}/auth/game-ticket"))
        .send()
        .await
        .expect("send local request");
    assert_eq!(response.status(), reqwest::StatusCode::NO_CONTENT);

    let request = captured
        .join()
        .expect("join local fixture")
        .to_ascii_lowercase();
    let content_lengths: Vec<_> = request
        .lines()
        .filter(|line| line.starts_with("content-length:"))
        .collect();
    assert!(
        content_lengths.is_empty() || content_lengths == ["content-length: 0"],
        "captured request: {request:?}"
    );
    assert!(!request.contains("\r\ntransfer-encoding:"));
}
