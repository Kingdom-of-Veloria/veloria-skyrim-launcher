use std::time::Duration as StdDuration;

use chrono::{DateTime, Duration, Utc};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

use crate::local_profile::LocalTestProfile;

const FRESHNESS_SECONDS: i64 = 15;
const MAX_READY_BYTES: usize = 4 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    Online,
    NotReady,
    Unavailable,
    ProfileExpired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStackReadiness {
    pub backend: ServiceState,
    pub skymp: ServiceState,
    pub observed_at: DateTime<Utc>,
    pub valid_until: DateTime<Utc>,
}

impl LocalStackReadiness {
    pub fn is_fresh(&self, now: DateTime<Utc>) -> bool {
        now < self.valid_until
            && self.backend != ServiceState::ProfileExpired
            && self.skymp != ServiceState::ProfileExpired
    }
}

#[derive(Debug, thiserror::Error)]
#[error("local stack readiness is unavailable")]
pub struct LocalStackError;

#[derive(Clone)]
pub struct LocalStackClient {
    client: reqwest::Client,
    ready_url: url::Url,
    skymp_host: String,
    skymp_port: u16,
    profile_expires_at: DateTime<Utc>,
}

impl std::fmt::Debug for LocalStackClient {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("LocalStackClient([REDACTED])")
    }
}

impl LocalStackClient {
    pub fn from_profile(profile: &LocalTestProfile) -> Result<Self, LocalStackError> {
        let ready_url = profile
            .api_origin()
            .join("readyz")
            .map_err(|_| LocalStackError)?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(StdDuration::from_secs(3))
            .timeout(StdDuration::from_secs(5))
            .build()
            .map_err(|_| LocalStackError)?;
        Ok(Self {
            client,
            ready_url,
            skymp_host: profile.sky_mp_host().to_owned(),
            skymp_port: profile.sky_mp_port(),
            profile_expires_at: profile.expires_at(),
        })
    }

    pub async fn probe(&self, now: DateTime<Utc>) -> Result<LocalStackReadiness, LocalStackError> {
        if now >= self.profile_expires_at {
            return Ok(LocalStackReadiness {
                backend: ServiceState::ProfileExpired,
                skymp: ServiceState::ProfileExpired,
                observed_at: now,
                valid_until: now,
            });
        }

        let (backend, skymp) = tokio::join!(self.probe_backend(), self.probe_skymp());
        Ok(LocalStackReadiness {
            backend,
            skymp,
            observed_at: now,
            valid_until: std::cmp::min(
                now + Duration::seconds(FRESHNESS_SECONDS),
                self.profile_expires_at,
            ),
        })
    }

    async fn probe_backend(&self) -> ServiceState {
        let response = match self
            .client
            .get(self.ready_url.clone())
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => return ServiceState::Unavailable,
        };
        if response.status() != reqwest::StatusCode::OK
            || response
                .content_length()
                .is_some_and(|length| length > MAX_READY_BYTES as u64)
        {
            return ServiceState::NotReady;
        }

        let mut bytes = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let Ok(chunk) = chunk else {
                return ServiceState::Unavailable;
            };
            if bytes.len().saturating_add(chunk.len()) > MAX_READY_BYTES {
                return ServiceState::NotReady;
            }
            bytes.extend_from_slice(&chunk);
        }
        let Ok(ready) = serde_json::from_slice::<ReadyWire>(&bytes) else {
            return ServiceState::NotReady;
        };
        if ready.status == "ready" {
            ServiceState::Online
        } else {
            ServiceState::NotReady
        }
    }

    async fn probe_skymp(&self) -> ServiceState {
        match tokio::time::timeout(
            StdDuration::from_secs(3),
            tokio::net::TcpStream::connect((self.skymp_host.as_str(), self.skymp_port)),
        )
        .await
        {
            Ok(Ok(_)) => ServiceState::Online,
            Ok(Err(_)) | Err(_) => ServiceState::Unavailable,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadyWire {
    status: String,
}
