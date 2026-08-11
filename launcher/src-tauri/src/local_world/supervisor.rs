use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{Duration as ChronoDuration, Utc};
use tokio::sync::Mutex;

use super::contracts::{
    LocalComponentId, LocalComponentSnapshot, LocalComponentState, LocalWorldContractError,
    LocalWorldRemediationCode, LocalWorldSnapshot, LocalWorldState,
};
use super::process::OwnedProcess;

#[derive(Debug, thiserror::Error)]
pub enum LocalWorldError {
    #[error("local_world_adapter_contract_invalid")]
    AdapterContractInvalid,
    #[error("local_world_start_failed")]
    StartFailed,
    #[error("local_world_stop_failed")]
    StopFailed,
    #[error("local_world_operation_timeout")]
    Timeout,
    #[error("local_world_snapshot_invalid")]
    SnapshotInvalid,
}

impl From<LocalWorldContractError> for LocalWorldError {
    fn from(_: LocalWorldContractError) -> Self {
        Self::SnapshotInvalid
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProbeResult {
    pub state: LocalComponentState,
    pub remediation_code: Option<LocalWorldRemediationCode>,
}

impl ProbeResult {
    pub const fn stopped() -> Self {
        Self {
            state: LocalComponentState::Stopped,
            remediation_code: None,
        }
    }
    pub const fn ready() -> Self {
        Self {
            state: LocalComponentState::Ready,
            remediation_code: None,
        }
    }
}

#[async_trait]
pub trait LocalComponentAdapter: Send + Sync {
    fn component_id(&self) -> LocalComponentId;
    async fn probe(&self) -> ProbeResult;
    async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
        Err(LocalWorldError::StartFailed)
    }
    async fn start(&self) -> Result<OwnedProcess, LocalWorldError>;
    async fn stop(&self, process: OwnedProcess) -> Result<(), LocalWorldError>;
}

struct ComponentRuntime {
    state: LocalComponentState,
    remediation_code: Option<LocalWorldRemediationCode>,
    process: Option<OwnedProcess>,
}

impl ComponentRuntime {
    fn stopped() -> Self {
        Self {
            state: LocalComponentState::Stopped,
            remediation_code: None,
            process: None,
        }
    }
}

pub struct LocalWorldSupervisor {
    adapters: Vec<Arc<dyn LocalComponentAdapter>>,
    runtime: Mutex<Vec<ComponentRuntime>>,
    operation: Mutex<()>,
    timeout: Duration,
}

impl LocalWorldSupervisor {
    pub fn new(
        adapters: Vec<Arc<dyn LocalComponentAdapter>>,
        timeout: Duration,
    ) -> Result<Self, LocalWorldError> {
        if adapters.len() != LocalComponentId::ORDER.len()
            || adapters
                .iter()
                .zip(LocalComponentId::ORDER)
                .any(|(adapter, id)| adapter.component_id() != id)
        {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        Ok(Self {
            runtime: Mutex::new(
                (0..adapters.len())
                    .map(|_| ComponentRuntime::stopped())
                    .collect(),
            ),
            adapters,
            operation: Mutex::new(()),
            timeout,
        })
    }

    pub async fn start(&self) -> Result<LocalWorldSnapshot, LocalWorldError> {
        let _operation = self.operation.lock().await;
        for (index, adapter) in self.adapters.iter().enumerate() {
            if self.runtime.lock().await[index].state == LocalComponentState::Ready {
                continue;
            }
            match tokio::time::timeout(self.timeout, adapter.probe()).await {
                Ok(ProbeResult {
                    state: LocalComponentState::Ready,
                    remediation_code,
                }) => {
                    let process = match tokio::time::timeout(self.timeout, adapter.adopt()).await {
                        Ok(Ok(process)) => process,
                        _ => {
                            let mut runtime = self.runtime.lock().await;
                            runtime[index].state = LocalComponentState::NeedsAttention;
                            runtime[index].remediation_code =
                                Some(remediation_for(adapter.component_id()));
                            return self.build_snapshot(&runtime);
                        }
                    };
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::Ready;
                    runtime[index].remediation_code = remediation_code;
                    runtime[index].process = Some(process);
                    continue;
                }
                Ok(ProbeResult {
                    state: LocalComponentState::NeedsAttention,
                    remediation_code,
                }) => {
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::NeedsAttention;
                    runtime[index].remediation_code =
                        remediation_code.or(Some(remediation_for(adapter.component_id())));
                    return self.build_snapshot(&runtime);
                }
                Err(_) => {
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::NeedsAttention;
                    runtime[index].remediation_code = Some(remediation_for(adapter.component_id()));
                    return self.build_snapshot(&runtime);
                }
                Ok(_) => {}
            }
            {
                let mut runtime = self.runtime.lock().await;
                runtime[index].state = LocalComponentState::Starting;
                runtime[index].remediation_code = None;
            }
            match tokio::time::timeout(self.timeout, adapter.start()).await {
                Ok(Ok(process)) => {
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::Ready;
                    runtime[index].process = Some(process);
                }
                Ok(Err(_)) | Err(_) => {
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::NeedsAttention;
                    runtime[index].remediation_code = Some(remediation_for(adapter.component_id()));
                    return self.build_snapshot(&runtime);
                }
            }
        }
        let runtime = self.runtime.lock().await;
        self.build_snapshot(&runtime)
    }

    pub async fn retry(&self) -> Result<LocalWorldSnapshot, LocalWorldError> {
        self.start().await
    }

    pub async fn stop(&self) -> Result<LocalWorldSnapshot, LocalWorldError> {
        let _operation = self.operation.lock().await;
        for index in (0..self.adapters.len()).rev() {
            let process = {
                let mut runtime = self.runtime.lock().await;
                runtime[index].state = LocalComponentState::Stopping;
                runtime[index].process.take()
            };
            if let Some(process) = process {
                if !matches!(
                    tokio::time::timeout(self.timeout, self.adapters[index].stop(process)).await,
                    Ok(Ok(()))
                ) {
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::NeedsAttention;
                    runtime[index].remediation_code =
                        Some(LocalWorldRemediationCode::StopIncomplete);
                    return self.build_snapshot(&runtime);
                }
            }
            let mut runtime = self.runtime.lock().await;
            runtime[index] = ComponentRuntime::stopped();
        }
        let runtime = self.runtime.lock().await;
        self.build_snapshot(&runtime)
    }

    pub async fn snapshot(&self) -> Result<LocalWorldSnapshot, LocalWorldError> {
        for (index, adapter) in self.adapters.iter().enumerate() {
            let was_ready = self.runtime.lock().await[index].state == LocalComponentState::Ready;
            if !was_ready {
                continue;
            }
            match tokio::time::timeout(self.timeout, adapter.probe()).await {
                Ok(ProbeResult {
                    state: LocalComponentState::Ready,
                    ..
                }) => {}
                Ok(result) => {
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::NeedsAttention;
                    runtime[index].remediation_code = result
                        .remediation_code
                        .or(Some(remediation_for(adapter.component_id())));
                }
                Err(_) => {
                    let mut runtime = self.runtime.lock().await;
                    runtime[index].state = LocalComponentState::NeedsAttention;
                    runtime[index].remediation_code = Some(remediation_for(adapter.component_id()));
                }
            }
        }
        let runtime = self.runtime.lock().await;
        self.build_snapshot(&runtime)
    }

    fn build_snapshot(
        &self,
        runtime: &[ComponentRuntime],
    ) -> Result<LocalWorldSnapshot, LocalWorldError> {
        let components = runtime
            .iter()
            .zip(LocalComponentId::ORDER)
            .map(|(entry, component_id)| LocalComponentSnapshot {
                component_id,
                label: component_id.public_label().to_owned(),
                state: entry.state,
                remediation_code: entry.remediation_code,
            })
            .collect::<Vec<_>>();
        let state = if components
            .iter()
            .all(|component| component.state == LocalComponentState::Ready)
        {
            LocalWorldState::Ready
        } else if components
            .iter()
            .any(|component| component.state == LocalComponentState::NeedsAttention)
        {
            LocalWorldState::NeedsAttention
        } else if components
            .iter()
            .any(|component| component.state == LocalComponentState::Starting)
        {
            LocalWorldState::Starting
        } else if components
            .iter()
            .any(|component| component.state == LocalComponentState::Stopping)
        {
            LocalWorldState::Stopping
        } else {
            LocalWorldState::Stopped
        };
        let observed_at = Utc::now();
        LocalWorldSnapshot::new(
            None,
            state,
            components,
            observed_at,
            observed_at + ChronoDuration::seconds(15),
        )
        .map_err(Into::into)
    }
}

fn remediation_for(component_id: LocalComponentId) -> LocalWorldRemediationCode {
    match component_id {
        LocalComponentId::MariaDb => LocalWorldRemediationCode::DatabaseUnavailable,
        LocalComponentId::Redis => LocalWorldRemediationCode::CacheUnavailable,
        LocalComponentId::Fastify => LocalWorldRemediationCode::BackendUnavailable,
        LocalComponentId::ArtifactServer => LocalWorldRemediationCode::ArtifactServerUnavailable,
        LocalComponentId::Skymp => LocalWorldRemediationCode::SkympUnavailable,
    }
}
