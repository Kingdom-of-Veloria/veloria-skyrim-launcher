use std::net::IpAddr;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{DateTime, Utc};
use ed25519_dalek::VerifyingKey;
use serde::Deserialize;
use thiserror::Error;
use url::{Host, Url};

const LOCAL_STAFF_TEST_LABEL: &str = "LOCAL STAFF TEST";
const SUPPORTED_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalProfileErrorCode {
    InvalidJson,
    UnsupportedSchema,
    InvalidLabel,
    InvalidOrigin,
    InvalidManifestUrl,
    InvalidSkyMpEndpoint,
    InvalidSigningKey,
    Expired,
    BuildProfileUnavailable,
}

#[derive(Debug, Error)]
#[error("Local Staff Test profile rejected ({code:?})")]
pub struct LocalProfileError {
    code: LocalProfileErrorCode,
}

impl LocalProfileError {
    fn new(code: LocalProfileErrorCode) -> Self {
        Self { code }
    }

    pub fn code(&self) -> LocalProfileErrorCode {
        self.code
    }
}

#[derive(Debug, Clone)]
pub struct LocalTestProfile {
    api_origin: Url,
    websocket_origin: Url,
    manifest_url: Url,
    skymp_host: String,
    skymp_port: u16,
    signing_key_id: String,
    verifying_key: VerifyingKey,
    expires_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LocalTestProfileWire {
    schema_version: u32,
    label: String,
    api_origin: String,
    websocket_origin: String,
    manifest_url: String,
    sky_mp_host: String,
    sky_mp_port: u32,
    signing_key_id: String,
    verifying_key: String,
    expires_at: String,
}

impl LocalTestProfile {
    pub fn parse(bytes: &[u8], now: DateTime<Utc>) -> Result<Self, LocalProfileError> {
        let wire: LocalTestProfileWire = serde_json::from_slice(bytes)
            .map_err(|_| LocalProfileError::new(LocalProfileErrorCode::InvalidJson))?;

        if wire.schema_version != SUPPORTED_SCHEMA_VERSION {
            return Err(LocalProfileError::new(
                LocalProfileErrorCode::UnsupportedSchema,
            ));
        }
        if wire.label != LOCAL_STAFF_TEST_LABEL {
            return Err(LocalProfileError::new(LocalProfileErrorCode::InvalidLabel));
        }

        let api_origin = parse_origin(&wire.api_origin, "http")?;
        let websocket_origin = parse_origin(&wire.websocket_origin, "ws")?;
        let manifest_url = parse_manifest_url(&wire.manifest_url)?;
        let skymp_host = parse_skymp_host(&wire.sky_mp_host)?;
        let skymp_port = u16::try_from(wire.sky_mp_port)
            .ok()
            .filter(|port| *port != 0)
            .ok_or_else(|| LocalProfileError::new(LocalProfileErrorCode::InvalidSkyMpEndpoint))?;
        let signing_key_id = parse_signing_key_id(&wire.signing_key_id)?;
        let verifying_key = parse_verifying_key(&wire.verifying_key)?;
        let expires_at = DateTime::parse_from_rfc3339(&wire.expires_at)
            .map_err(|_| LocalProfileError::new(LocalProfileErrorCode::InvalidJson))?
            .with_timezone(&Utc);

        if expires_at <= now {
            return Err(LocalProfileError::new(LocalProfileErrorCode::Expired));
        }

        Ok(Self {
            api_origin,
            websocket_origin,
            manifest_url,
            skymp_host,
            skymp_port,
            signing_key_id,
            verifying_key,
            expires_at,
        })
    }

    #[cfg(feature = "local-staff-test")]
    pub fn embedded(now: DateTime<Utc>) -> Result<Self, LocalProfileError> {
        Self::parse(
            include_bytes!(env!("VELORIA_LOCAL_TEST_PROFILE_EMBED")),
            now,
        )
    }

    #[cfg(not(feature = "local-staff-test"))]
    pub fn embedded(_now: DateTime<Utc>) -> Result<Self, LocalProfileError> {
        Err(LocalProfileError::new(
            LocalProfileErrorCode::BuildProfileUnavailable,
        ))
    }

    pub fn api_origin(&self) -> &Url {
        &self.api_origin
    }

    pub fn websocket_origin(&self) -> &Url {
        &self.websocket_origin
    }

    pub fn manifest_url(&self) -> &Url {
        &self.manifest_url
    }

    pub fn sky_mp_host(&self) -> &str {
        &self.skymp_host
    }

    pub fn sky_mp_port(&self) -> u16 {
        self.skymp_port
    }

    pub fn signing_key_id(&self) -> &str {
        &self.signing_key_id
    }

    pub fn verifying_key(&self) -> &VerifyingKey {
        &self.verifying_key
    }

    pub fn expires_at(&self) -> DateTime<Utc> {
        self.expires_at
    }
}

fn parse_origin(raw: &str, required_scheme: &str) -> Result<Url, LocalProfileError> {
    let url = parse_loopback_url(raw, LocalProfileErrorCode::InvalidOrigin)?;
    if url.scheme() != required_scheme || url.path() != "/" {
        return Err(LocalProfileError::new(LocalProfileErrorCode::InvalidOrigin));
    }
    Ok(url)
}

fn parse_manifest_url(raw: &str) -> Result<Url, LocalProfileError> {
    let url = parse_loopback_url(raw, LocalProfileErrorCode::InvalidManifestUrl)?;
    if url.scheme() != "http" || url.path() == "/" {
        return Err(LocalProfileError::new(
            LocalProfileErrorCode::InvalidManifestUrl,
        ));
    }
    Ok(url)
}

fn parse_loopback_url(
    raw: &str,
    error_code: LocalProfileErrorCode,
) -> Result<Url, LocalProfileError> {
    let url = Url::parse(raw).map_err(|_| LocalProfileError::new(error_code))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port_or_known_default().is_none()
        || !url.host().is_some_and(is_loopback_url_host)
    {
        return Err(LocalProfileError::new(error_code));
    }
    Ok(url)
}

fn is_loopback_url_host(host: Host<&str>) -> bool {
    match host {
        Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
        Host::Ipv4(address) => address.is_loopback(),
        Host::Ipv6(address) => address.is_loopback(),
    }
}

pub(crate) fn is_loopback_http_origin(url: &Url) -> bool {
    url.scheme() == "http"
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default().is_some()
        && url.host().is_some_and(is_loopback_url_host)
}

fn parse_skymp_host(raw: &str) -> Result<String, LocalProfileError> {
    if raw.trim() != raw || !is_loopback_host(raw.trim_matches(['[', ']'])) {
        return Err(LocalProfileError::new(
            LocalProfileErrorCode::InvalidSkyMpEndpoint,
        ));
    }
    Ok(raw.to_owned())
}

fn is_loopback_host(raw: &str) -> bool {
    raw.eq_ignore_ascii_case("localhost")
        || raw
            .parse::<IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

fn parse_signing_key_id(raw: &str) -> Result<String, LocalProfileError> {
    if raw.is_empty() || raw.trim() != raw {
        return Err(LocalProfileError::new(
            LocalProfileErrorCode::InvalidSigningKey,
        ));
    }
    Ok(raw.to_owned())
}

fn parse_verifying_key(raw: &str) -> Result<VerifyingKey, LocalProfileError> {
    let bytes = STANDARD
        .decode(raw)
        .map_err(|_| LocalProfileError::new(LocalProfileErrorCode::InvalidSigningKey))?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| LocalProfileError::new(LocalProfileErrorCode::InvalidSigningKey))?;
    VerifyingKey::from_bytes(&bytes)
        .map_err(|_| LocalProfileError::new(LocalProfileErrorCode::InvalidSigningKey))
}
