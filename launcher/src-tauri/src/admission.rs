use serde::{Deserialize, Serialize};
use url::Url;
use zeroize::Zeroize;

use crate::auth::AuthPolicy;

const ACCOUNT_ORIGIN: &str = "https://api.kingdomsofveloria.com";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameLinkApproval {
    pub accepted: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("game link approval was rejected")]
pub struct AdmissionError;

#[derive(Clone)]
pub struct AdmissionClient {
    client: reqwest::Client,
    origin: Url,
}

impl std::fmt::Debug for AdmissionClient {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("AdmissionClient([REDACTED])")
    }
}

impl AdmissionClient {
    pub fn production() -> Result<Self, AdmissionError> {
        Self::new(ACCOUNT_ORIGIN)
    }

    pub fn for_validated_origin(origin: Url) -> Result<Self, AdmissionError> {
        AuthPolicy::for_validated_origin(origin.clone()).map_err(|_| AdmissionError)?;
        Self::with_origin(origin)
    }

    fn new(origin: &str) -> Result<Self, AdmissionError> {
        let origin = Url::parse(origin).map_err(|_| AdmissionError)?;
        if origin.username() != "" || origin.password().is_some() {
            return Err(AdmissionError);
        }
        Self::with_origin(origin)
    }

    fn with_origin(origin: Url) -> Result<Self, AdmissionError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|_| AdmissionError)?;
        Ok(Self { client, origin })
    }

    pub async fn approve(
        &self,
        access_token: &str,
        user_code: &str,
    ) -> Result<GameLinkApproval, AdmissionError> {
        validate_user_code(user_code)?;
        if access_token.is_empty() || access_token.len() > 4096 {
            return Err(AdmissionError);
        }
        let url = self
            .origin
            .join("/auth/launcher/skymp-admission/approve")
            .map_err(|_| AdmissionError)?;
        let response = self
            .client
            .post(url)
            .bearer_auth(access_token)
            .header(reqwest::header::ACCEPT, "application/json")
            .json(&serde_json::json!({ "userCode": user_code }))
            .send()
            .await
            .map_err(|_| AdmissionError)?;
        if response.status().is_redirection()
            || !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|length| length > 4096)
        {
            return Err(AdmissionError);
        }
        let mut bytes = response.bytes().await.map_err(|_| AdmissionError)?.to_vec();
        if bytes.len() > 4096 {
            bytes.zeroize();
            return Err(AdmissionError);
        }
        let result = parse_game_link_approval(&bytes);
        bytes.zeroize();
        result
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApprovalWire {
    schema_version: u8,
    status: String,
}

pub fn validate_user_code(value: &str) -> Result<(), AdmissionError> {
    let bytes = value.as_bytes();
    if bytes.len() == 9
        && bytes[4] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || byte.is_ascii_uppercase() || byte.is_ascii_digit())
    {
        Ok(())
    } else {
        Err(AdmissionError)
    }
}

pub fn parse_game_link_approval(bytes: &[u8]) -> Result<GameLinkApproval, AdmissionError> {
    let wire: ApprovalWire = serde_json::from_slice(bytes).map_err(|_| AdmissionError)?;
    if wire.schema_version != 1 || wire.status != "approved" {
        return Err(AdmissionError);
    }
    Ok(GameLinkApproval { accepted: true })
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    use super::{AdmissionClient, Url};

    #[tokio::test]
    async fn posts_the_code_with_bearer_authority_and_returns_only_public_status() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = vec![0_u8; 4096];
            let length = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..length]);
            assert!(request.starts_with("POST /auth/launcher/skymp-admission/approve HTTP/1.1"));
            assert!(request
                .to_ascii_lowercase()
                .contains("authorization: bearer access-secret"));
            assert!(request.contains(r#"{"userCode":"KOV7-M2PX"}"#));
            let body = r#"{"schemaVersion":1,"status":"approved"}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body,
            )
            .unwrap();
        });
        let client = AdmissionClient::for_validated_origin(
            Url::parse(&format!("http://{address}/")).unwrap(),
        )
        .unwrap();
        let result = client.approve("access-secret", "KOV7-M2PX").await.unwrap();
        assert!(result.accepted);
        assert!(!format!("{client:?}").contains("access-secret"));
        server.join().unwrap();
    }
}
