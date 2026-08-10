use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use url::Url;
use zeroize::Zeroize;

use crate::auth::{AccessToken, AuthPolicy};

#[derive(Clone)]
pub struct GameTicket(String);

impl GameTicket {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for GameTicket {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("GameTicket([REDACTED])")
    }
}

impl Drop for GameTicket {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Debug)]
pub struct TicketReceipt {
    pub ticket: GameTicket,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TicketWire {
    ticket: String,
    expires_in: i64,
    #[serde(default)]
    account_id: Option<serde_json::Value>,
    #[serde(default)]
    character_id: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TicketErrorCode {
    InvalidEndpoint,
    InvalidResponse,
    RequestFailed,
    NotAllowed,
}

#[derive(Debug, thiserror::Error)]
#[error("the game ticket request failed")]
pub struct TicketError {
    code: TicketErrorCode,
}

impl TicketError {
    fn new(code: TicketErrorCode) -> Self {
        Self { code }
    }

    pub fn code(&self) -> TicketErrorCode {
        self.code
    }
}

pub fn parse_ticket_response(
    bytes: &[u8],
    now: DateTime<Utc>,
) -> Result<TicketReceipt, TicketError> {
    let wire: TicketWire = serde_json::from_slice(bytes)
        .map_err(|_| TicketError::new(TicketErrorCode::InvalidResponse))?;
    if wire.ticket.is_empty() || wire.ticket.len() > 512 || !(1..=60).contains(&wire.expires_in) {
        return Err(TicketError::new(TicketErrorCode::InvalidResponse));
    }
    let _public_identity = (wire.account_id, wire.character_id);
    Ok(TicketReceipt {
        ticket: GameTicket(wire.ticket),
        expires_at: now + Duration::seconds(wire.expires_in),
    })
}

#[derive(Clone)]
pub struct TicketClient {
    client: reqwest::Client,
    policy: AuthPolicy,
}

impl TicketClient {
    pub fn production() -> Result<Self, TicketError> {
        Self::with_policy(AuthPolicy::production())
    }

    pub fn for_validated_origin(origin: Url) -> Result<Self, TicketError> {
        let policy = AuthPolicy::for_validated_origin(origin)
            .map_err(|_| TicketError::new(TicketErrorCode::InvalidEndpoint))?;
        Self::with_policy(policy)
    }

    fn with_policy(policy: AuthPolicy) -> Result<Self, TicketError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|_| TicketError::new(TicketErrorCode::RequestFailed))?;
        Ok(Self { client, policy })
    }

    pub async fn issue(
        &self,
        access_token: &AccessToken,
        now: DateTime<Utc>,
    ) -> Result<TicketReceipt, TicketError> {
        let url = self
            .policy
            .endpoint("/auth/game-ticket")
            .map_err(|_| TicketError::new(TicketErrorCode::InvalidEndpoint))?;
        let response = self
            .client
            .post(url)
            .bearer_auth(access_token.expose())
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|_| TicketError::new(TicketErrorCode::RequestFailed))?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED
            || response.status() == reqwest::StatusCode::FORBIDDEN
        {
            return Err(TicketError::new(TicketErrorCode::NotAllowed));
        }
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|length| length > 64 * 1024)
        {
            return Err(TicketError::new(TicketErrorCode::RequestFailed));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| TicketError::new(TicketErrorCode::RequestFailed))?;
        if bytes.len() > 64 * 1024 {
            return Err(TicketError::new(TicketErrorCode::InvalidResponse));
        }
        parse_ticket_response(&bytes, now)
    }
}
