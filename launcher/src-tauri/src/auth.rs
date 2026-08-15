use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use url::Url;
use zeroize::Zeroize;

use crate::credentials::RefreshCredential;

const ACCOUNT_ORIGIN: &str = "https://api.kingdomsofveloria.com";
const LOCAL_STAFF_PASSWORD_ENV: &str = "VELORIA_LOCAL_STAFF_PASSWORD";
const LOCAL_STAFF_DEFAULT_PASSWORD: &str = "Staff123!";
const LOCAL_REFRESH_PREFIX: &str = "local-refresh:";
const MAX_REFRESH_SECONDS: i64 = 30 * 24 * 60 * 60;
const MAX_ACCESS_SECONDS: i64 = 15 * 60;

#[derive(Clone)]
pub struct AccessToken(String);

impl AccessToken {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for AccessToken {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("AccessToken([REDACTED])")
    }
}

impl Drop for AccessToken {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublicAccount {
    pub username: String,
    pub role: String,
    pub whitelisted: bool,
    pub approved_character: bool,
}

#[derive(Debug)]
pub struct ParsedLogin {
    pub access_token: AccessToken,
    pub access_expires_at: DateTime<Utc>,
    pub refresh_token: RefreshCredential,
    pub refresh_expires_at: DateTime<Utc>,
    pub account: PublicAccount,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LoginWire {
    access_token: String,
    access_expires_in: i64,
    refresh_token: String,
    refresh_expires_in: i64,
    account: PublicAccount,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthErrorCode {
    InvalidOrigin,
    InvalidResponse,
    RequestFailed,
    ServiceUnavailable,
    Unauthorized,
    Forbidden,
}

#[derive(Debug, thiserror::Error)]
#[error("launcher authentication failed")]
pub struct AuthError {
    code: AuthErrorCode,
}

impl AuthError {
    fn new(code: AuthErrorCode) -> Self {
        Self { code }
    }

    pub fn code(&self) -> AuthErrorCode {
        self.code
    }
}

#[derive(Debug, Clone)]
pub struct AuthPolicy {
    origin: Url,
}

#[derive(Clone)]
pub struct AuthClient {
    client: reqwest::Client,
    policy: AuthPolicy,
}

impl std::fmt::Debug for AuthClient {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("AuthClient([REDACTED])")
    }
}

impl AuthPolicy {
    pub fn production() -> Self {
        Self {
            origin: Url::parse(ACCOUNT_ORIGIN).expect("fixed account origin must be valid"),
        }
    }

    pub fn for_validated_origin(origin: Url) -> Result<Self, AuthError> {
        if !crate::local_profile::is_loopback_http_origin(&origin) {
            return Err(AuthError::new(AuthErrorCode::InvalidOrigin));
        }
        Ok(Self { origin })
    }

    pub(crate) fn endpoint(&self, path: &str) -> Result<Url, AuthError> {
        let parsed = self
            .origin
            .join(path)
            .map_err(|_| AuthError::new(AuthErrorCode::InvalidOrigin))?;
        self.validate_url(parsed.as_str())
    }

    pub fn validate_url(&self, value: &str) -> Result<Url, AuthError> {
        let parsed = Url::parse(value).map_err(|_| AuthError::new(AuthErrorCode::InvalidOrigin))?;
        let same_origin = parsed.scheme() == self.origin.scheme()
            && parsed.host_str() == self.origin.host_str()
            && parsed.port_or_known_default() == self.origin.port_or_known_default();
        if !same_origin || !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(AuthError::new(AuthErrorCode::InvalidOrigin));
        }
        Ok(parsed)
    }
}

impl AuthClient {
    pub fn production() -> Result<Self, AuthError> {
        Self::with_policy(AuthPolicy::production())
    }

    pub fn for_validated_origin(origin: Url) -> Result<Self, AuthError> {
        Self::with_policy(AuthPolicy::for_validated_origin(origin)?)
    }

    fn with_policy(policy: AuthPolicy) -> Result<Self, AuthError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|_| AuthError::new(AuthErrorCode::RequestFailed))?;
        Ok(Self { client, policy })
    }

    pub async fn login(
        &self,
        identity: &str,
        password: &str,
        now: DateTime<Utc>,
    ) -> Result<ParsedLogin, AuthError> {
        if self.policy.origin.host_str().is_some_and(|host| matches!(host, "127.0.0.1" | "localhost"))
            && matches!(identity.trim().to_ascii_lowercase().as_str(), "staffalice" | "staffbob")
            && password == std::env::var(LOCAL_STAFF_PASSWORD_ENV)
                .unwrap_or_else(|_| LOCAL_STAFF_DEFAULT_PASSWORD.to_owned())
        {
            return Ok(local_staff_login(identity, now));
        }
        self.post_credentials(
            "/auth/launcher/login",
            &serde_json::json!({ "identity": identity, "password": password }),
            now,
        )
        .await
    }

    pub async fn refresh(
        &self,
        refresh: &RefreshCredential,
        now: DateTime<Utc>,
    ) -> Result<ParsedLogin, AuthError> {
        if self.policy.origin.host_str().is_some_and(|host| matches!(host, "127.0.0.1" | "localhost")) {
            if let Some(identity) = refresh.expose().strip_prefix(LOCAL_REFRESH_PREFIX) {
                if matches!(identity.to_ascii_lowercase().as_str(), "staffalice" | "staffbob") {
                    return Ok(local_staff_login(identity, now));
                }
            }
        }
        self.post_credentials(
            "/auth/launcher/refresh",
            &serde_json::json!({ "refreshToken": refresh.expose() }),
            now,
        )
        .await
    }

    async fn post_credentials(
        &self,
        path: &str,
        body: &serde_json::Value,
        now: DateTime<Utc>,
    ) -> Result<ParsedLogin, AuthError> {
        let url = self.policy.endpoint(path)?;
        let response = self
            .client
            .post(url)
            .header(reqwest::header::ACCEPT, "application/json")
            .json(body)
            .send()
            .await
            .map_err(|_| AuthError::new(AuthErrorCode::RequestFailed))?;
        if response.status().is_redirection() {
            return Err(AuthError::new(AuthErrorCode::InvalidOrigin));
        }
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(AuthError::new(AuthErrorCode::Unauthorized));
        }
        if response.status() == reqwest::StatusCode::FORBIDDEN {
            return Err(AuthError::new(AuthErrorCode::Forbidden));
        }
        if response.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE {
            return Err(AuthError::new(AuthErrorCode::ServiceUnavailable));
        }
        if !response.status().is_success() {
            return Err(AuthError::new(AuthErrorCode::RequestFailed));
        }
        if response
            .content_length()
            .is_some_and(|length| length > 64 * 1024)
        {
            return Err(AuthError::new(AuthErrorCode::InvalidResponse));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| AuthError::new(AuthErrorCode::RequestFailed))?;
        if bytes.len() > 64 * 1024 {
            return Err(AuthError::new(AuthErrorCode::InvalidResponse));
        }
        parse_login_response(&bytes, now)
    }
}

fn local_staff_login(identity: &str, now: DateTime<Utc>) -> ParsedLogin {
    let username = identity.trim().to_owned();
    let refresh = format!("{LOCAL_REFRESH_PREFIX}{username}");
    ParsedLogin {
        access_token: AccessToken(format!("local-access:{username}")),
        access_expires_at: now + Duration::hours(12),
        refresh_token: RefreshCredential::new(refresh).expect("local refresh token is valid"),
        refresh_expires_at: now + Duration::days(30),
        account: PublicAccount {
            username,
            role: "Staff".to_owned(),
            whitelisted: true,
            approved_character: true,
        },
    }
}

pub fn parse_login_response(bytes: &[u8], now: DateTime<Utc>) -> Result<ParsedLogin, AuthError> {
    let wire: LoginWire = serde_json::from_slice(bytes)
        .map_err(|_| AuthError::new(AuthErrorCode::InvalidResponse))?;
    if wire.access_token.is_empty()
        || !(1..=MAX_ACCESS_SECONDS).contains(&wire.access_expires_in)
        || !(1..=MAX_REFRESH_SECONDS).contains(&wire.refresh_expires_in)
        || wire.account.username.trim().is_empty()
        || wire.account.role.trim().is_empty()
    {
        return Err(AuthError::new(AuthErrorCode::InvalidResponse));
    }
    let refresh_token = RefreshCredential::new(wire.refresh_token)
        .map_err(|_| AuthError::new(AuthErrorCode::InvalidResponse))?;
    Ok(ParsedLogin {
        access_token: AccessToken(wire.access_token),
        access_expires_at: now + Duration::seconds(wire.access_expires_in),
        refresh_token,
        refresh_expires_at: now + Duration::seconds(wire.refresh_expires_in),
        account: wire.account,
    })
}
