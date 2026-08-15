use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalComponentId {
    #[serde(rename = "mariadb")]
    MariaDb,
    Redis,
    Fastify,
    ArtifactServer,
    Skymp,
}

impl LocalComponentId {
    pub const ORDER: [Self; 5] = [
        Self::MariaDb,
        Self::Redis,
        Self::Fastify,
        Self::ArtifactServer,
        Self::Skymp,
    ];

    pub const fn public_label(self) -> &'static str {
        match self {
            Self::MariaDb => "MariaDB",
            Self::Redis => "Redis",
            Self::Fastify => "Fastify Backend",
            Self::ArtifactServer => "Artifact Server",
            Self::Skymp => "SkyMP Server",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalComponentState {
    Stopped,
    Starting,
    Ready,
    NeedsAttention,
    Stopping,
}

pub type LocalWorldState = LocalComponentState;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalWorldRemediationCode {
    ProfileInvalid,
    RuntimeInvalid,
    DockerUnavailable,
    DatabaseUnavailable,
    CacheUnavailable,
    BackendUnavailable,
    ArtifactServerUnavailable,
    SkympUnavailable,
    OperationInProgress,
    StopIncomplete,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalComponentSnapshot {
    pub component_id: LocalComponentId,
    pub label: String,
    pub state: LocalComponentState,
    pub remediation_code: Option<LocalWorldRemediationCode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalWorldSnapshot {
    pub operation_id: Option<String>,
    pub state: LocalWorldState,
    pub components: Vec<LocalComponentSnapshot>,
    pub observed_at: DateTime<Utc>,
    pub valid_until: DateTime<Utc>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum LocalWorldContractError {
    #[error("local_world_component_contract_invalid")]
    ComponentContractInvalid,
    #[error("local_world_snapshot_time_invalid")]
    SnapshotTimeInvalid,
}

impl LocalWorldSnapshot {
    pub fn new(
        operation_id: Option<String>,
        state: LocalWorldState,
        components: Vec<LocalComponentSnapshot>,
        observed_at: DateTime<Utc>,
        valid_until: DateTime<Utc>,
    ) -> Result<Self, LocalWorldContractError> {
        let snapshot = Self {
            operation_id,
            state,
            components,
            observed_at,
            valid_until,
        };
        snapshot.validate()?;
        Ok(snapshot)
    }

    pub fn validate(&self) -> Result<(), LocalWorldContractError> {
        if self.valid_until <= self.observed_at {
            return Err(LocalWorldContractError::SnapshotTimeInvalid);
        }
        if self.components.len() != LocalComponentId::ORDER.len()
            || self
                .components
                .iter()
                .zip(LocalComponentId::ORDER)
                .any(|(actual, expected)| {
                    actual.component_id != expected || actual.label != expected.public_label()
                })
        {
            return Err(LocalWorldContractError::ComponentContractInvalid);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalWorldIntent {
    Snapshot,
    Start,
    Retry,
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalWorldRequest {
    pub schema_version: u32,
    pub intent: LocalWorldIntent,
}
