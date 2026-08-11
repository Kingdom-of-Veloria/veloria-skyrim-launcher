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
    runtime_bundles: Vec<RuntimeBundle>,
    artifact_routes: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct RuntimeBundle {
    component_id: String,
    entry_point: Option<String>,
    sha256: String,
    size: u64,
    download_url: Url,
}

impl RuntimeBundle {
    pub fn component_id(&self) -> &str {
        &self.component_id
    }
    pub fn entry_point(&self) -> Option<&str> {
        self.entry_point.as_deref()
    }
    pub fn sha256(&self) -> &str {
        &self.sha256
    }
    pub fn size(&self) -> u64 {
        self.size
    }
    pub fn download_url(&self) -> &Url {
        &self.download_url
    }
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
    #[serde(default)]
    runtime_bundles: Vec<RuntimeBundleWire>,
    #[serde(default)]
    artifact_routes: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RuntimeBundleWire {
    component_id: String,
    #[serde(default)]
    entry_point: Option<String>,
    sha256: String,
    size: u64,
    download_url: String,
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
        let runtime_bundles = parse_runtime_bundles(wire.runtime_bundles)?;
        let artifact_routes = parse_artifact_routes(wire.artifact_routes)?;

        Ok(Self {
            api_origin,
            websocket_origin,
            manifest_url,
            skymp_host,
            skymp_port,
            signing_key_id,
            verifying_key,
            expires_at,
            runtime_bundles,
            artifact_routes,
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

    pub fn runtime_bundles(&self) -> &[RuntimeBundle] {
        &self.runtime_bundles
    }

    pub fn artifact_routes(&self) -> &[String] {
        &self.artifact_routes
    }
}

fn parse_runtime_bundles(
    wires: Vec<RuntimeBundleWire>,
) -> Result<Vec<RuntimeBundle>, LocalProfileError> {
    if wires.is_empty() {
        return Ok(Vec::new());
    }
    let expected = [
        (
            "local-world-compose",
            None,
            "/packages/local-world-compose.yaml",
        ),
        (
            "skymp-server",
            Some("server/dist_back/skymp5-server.js"),
            "/packages/skymp-server.zip",
        ),
        (
            "veloria-local-backend",
            Some("backend/dist/local-staff/server.js"),
            "/packages/veloria-local-backend.zip",
        ),
    ];
    if wires.len() != expected.len() {
        return Err(LocalProfileError::new(LocalProfileErrorCode::InvalidJson));
    }
    wires
        .into_iter()
        .zip(expected)
        .map(|(wire, (component_id, entry_point, route))| {
            if wire.component_id != component_id
                || wire.entry_point.as_deref() != entry_point
                || wire.size == 0
                || wire.sha256.len() != 64
                || !wire
                    .sha256
                    .bytes()
                    .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
            {
                return Err(LocalProfileError::new(LocalProfileErrorCode::InvalidJson));
            }
            let download_url = parse_loopback_url(
                &wire.download_url,
                LocalProfileErrorCode::InvalidManifestUrl,
            )?;
            if download_url.scheme() != "http"
                || download_url.port() != Some(33081)
                || download_url.path() != route
            {
                return Err(LocalProfileError::new(
                    LocalProfileErrorCode::InvalidManifestUrl,
                ));
            }
            Ok(RuntimeBundle {
                component_id: wire.component_id,
                entry_point: wire.entry_point,
                sha256: wire.sha256,
                size: wire.size,
                download_url,
            })
        })
        .collect()
}

fn parse_artifact_routes(routes: Vec<String>) -> Result<Vec<String>, LocalProfileError> {
    if routes.is_empty() {
        return Ok(routes);
    }
    if routes.len() > 128
        || routes[0] != "/manifest-v2.json"
        || routes
            .get(1)
            .is_none_or(|value| value != "/manifest-v2.sig")
        || routes.iter().any(|route| {
            !(route.starts_with("/files/")
                || route.starts_with("/packages/")
                || route == "/manifest-v2.json"
                || route == "/manifest-v2.sig")
                || route.contains("..")
                || route.contains('%')
                || route.ends_with('/')
        })
    {
        return Err(LocalProfileError::new(LocalProfileErrorCode::InvalidJson));
    }
    Ok(routes)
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
