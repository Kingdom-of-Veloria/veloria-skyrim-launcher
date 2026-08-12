use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use chrono::{Duration as ChronoDuration, Utc};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use tokio::sync::Mutex;

use super::contracts::{
    LocalComponentId, LocalComponentSnapshot, LocalComponentState, LocalWorldContractError,
    LocalWorldRemediationCode, LocalWorldSnapshot, LocalWorldState,
};
use super::process::{
    run_direct_in, run_direct_in_with_environment, spawn_detached_in,
    spawn_detached_in_with_environment_and_logs,
    spawn_detached_in_with_environment_and_named_logs, OwnedProcess,
};

const LOCAL_SKYMP_SERVER_ID: &str = "018f0000-0000-7000-8000-000000000001";
const LOCAL_SKYMP_KEY_VERSION: &str = "local-v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SkyMpSettings {
    port: u16,
    offline_mode: bool,
    gamemode_path: String,
    name: String,
    max_players: u16,
    data_dir: String,
    load_order: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerKeysDocument {
    schema_version: u32,
    servers: Vec<ServerKeyRecord>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerKeyRecord {
    server_id: String,
    current: ServerKeyMaterial,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerKeyMaterial {
    version: String,
    secret: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SkyMpReadinessReceipt {
    schema_version: u32,
    server_id: String,
    key_version: String,
    instance_nonce: String,
    port: u16,
    pid: u32,
    expires_at_unix: i64,
    mac: String,
}

pub struct SkyMpLaunchContract {
    node_executable: PathBuf,
    entrypoint: PathBuf,
    settings_path: PathBuf,
    working_directory: PathBuf,
    key_file: PathBuf,
    channel_key_file: PathBuf,
    state_directory: PathBuf,
    server_id: String,
    instance_nonce: String,
    key_version: String,
    secret: Vec<u8>,
    port: u16,
}

impl std::fmt::Debug for SkyMpLaunchContract {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("SkyMpLaunchContract([REDACTED])")
    }
}

impl SkyMpLaunchContract {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        node_executable: PathBuf,
        entrypoint: PathBuf,
        settings_path: PathBuf,
        working_directory: PathBuf,
        key_file: PathBuf,
        state_directory: PathBuf,
        server_id: String,
        instance_nonce: String,
    ) -> Result<Self, LocalWorldError> {
        let node_name = node_executable.file_name().and_then(|value| value.to_str());
        let node_parent = node_executable.parent().and_then(Path::file_name).and_then(|value| value.to_str());
        if node_name != Some("node.exe")
            || node_parent != Some("node-v22.23.2-win-x64")
            || entrypoint.file_name().and_then(|value| value.to_str()) != Some("skymp5-server.js")
            || settings_path.file_name().and_then(|value| value.to_str()) != Some("server-settings.json")
            || !entrypoint.starts_with(&working_directory)
            || !settings_path.starts_with(&working_directory)
            || server_id != LOCAL_SKYMP_SERVER_ID
            || instance_nonce.len() < 43
        {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        let settings: SkyMpSettings = serde_json::from_slice(
            &fs::read(&settings_path).map_err(|_| LocalWorldError::AdapterContractInvalid)?,
        ).map_err(|_| LocalWorldError::AdapterContractInvalid)?;
        if settings.port != 7777
            || !settings.offline_mode
            || settings.gamemode_path != "./VeloriaBridgeServer.js"
            || settings.name != "Kingdoms of Veloria Local Staff Test"
            || settings.max_players != 8
            || !Path::new(&settings.data_dir).is_absolute()
            || ["Skyrim.esm", "Update.esm", "Dawnguard.esm", "HearthFires.esm", "Dragonborn.esm"]
                .iter().any(|master| !Path::new(&settings.data_dir).join(master).is_file())
            || !settings.load_order.is_empty()
            || !working_directory.join("VeloriaBridgeServer.js").is_file()
        {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        let keys: ServerKeysDocument = serde_json::from_slice(
            &fs::read(&key_file).map_err(|_| LocalWorldError::AdapterContractInvalid)?,
        ).map_err(|_| LocalWorldError::AdapterContractInvalid)?;
        if keys.schema_version != 1 || keys.servers.len() != 1 {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        let key = &keys.servers[0];
        if key.server_id != server_id || key.current.version != LOCAL_SKYMP_KEY_VERSION {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        let secret = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(&key.current.secret)
            .map_err(|_| LocalWorldError::AdapterContractInvalid)?;
        if secret.len() != 32 {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        let channel_key_file = key_file.parent()
            .ok_or(LocalWorldError::AdapterContractInvalid)?
            .join("channel-keys.json");
        if !channel_key_file.is_file() {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        Ok(Self {
            node_executable, entrypoint, settings_path, working_directory, key_file,
            channel_key_file, state_directory, server_id, instance_nonce, key_version: key.current.version.clone(),
            secret, port: settings.port,
        })
    }

    pub fn from_existing(existing: &Self) -> Result<Self, LocalWorldError> {
        Self::new(
            existing.node_executable.clone(), existing.entrypoint.clone(), existing.settings_path.clone(),
            existing.working_directory.clone(), existing.key_file.clone(), existing.state_directory.clone(),
            existing.server_id.clone(), existing.instance_nonce.clone(),
        )
    }

    pub const fn port(&self) -> u16 { self.port }
    pub fn key_version(&self) -> &str { &self.key_version }
    pub fn settings_path(&self) -> &Path { &self.settings_path }
    pub fn key_file(&self) -> &Path { &self.key_file }
    pub fn readiness_receipt_path(&self) -> PathBuf { self.state_directory.join("skymp-readiness.json") }
    pub fn fixed_args(&self) -> Vec<String> { vec![self.entrypoint.to_string_lossy().into_owned()] }
    pub fn environment(&self) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("SKYMP_ENVIRONMENT".to_owned(), "local".to_owned()),
            ("SKYMP_API_ORIGIN".to_owned(), "http://127.0.0.1:33080".to_owned()),
            ("SKYMP_SERVER_ID".to_owned(), self.server_id.clone()),
            ("SKYMP_SERVER_KEYS_FILE".to_owned(), self.key_file.to_string_lossy().into_owned()),
            ("SKYMP_CHANNEL_KEYS_FILE".to_owned(), self.channel_key_file.to_string_lossy().into_owned()),
            ("SKYMP_STATE_DIRECTORY".to_owned(), self.state_directory.to_string_lossy().into_owned()),
            ("SKYMP_SETTINGS_FILE".to_owned(), self.settings_path.to_string_lossy().into_owned()),
            ("SKYMP_LOCAL_INSTANCE_NONCE".to_owned(), self.instance_nonce.clone()),
        ])
    }

}

pub struct SkyMpLocalAdapter {
    contract: Arc<SkyMpLaunchContract>,
    log_directory: PathBuf,
}

impl std::fmt::Debug for SkyMpLocalAdapter {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("SkyMpLocalAdapter([REDACTED])")
    }
}

impl SkyMpLocalAdapter {
    pub fn new(contract: SkyMpLaunchContract, log_directory: PathBuf) -> Result<Self, LocalWorldError> {
        if !log_directory.starts_with(&contract.state_directory) {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        Ok(Self { contract: Arc::new(contract), log_directory })
    }

    async fn strong_probe(&self) -> Result<(), LocalWorldError> {
        let bytes = tokio::fs::read(self.contract.readiness_receipt_path())
            .await.map_err(|_| LocalWorldError::AdapterContractInvalid)?;
        let pid = verified_skymp_readiness_pid(&self.contract, true, &bytes)?;
        if super::process::expected_process_is_running(pid, &self.contract.node_executable) {
            Ok(())
        } else {
            Err(LocalWorldError::AdapterContractInvalid)
        }
    }

    async fn verified_pid(&self) -> Result<u32, LocalWorldError> {
        let bytes = tokio::fs::read(self.contract.readiness_receipt_path())
            .await.map_err(|_| LocalWorldError::AdapterContractInvalid)?;
        let pid = verified_skymp_readiness_pid(&self.contract, true, &bytes)?;
        if super::process::expected_process_is_running(pid, &self.contract.node_executable) {
            Ok(pid)
        } else {
            Err(LocalWorldError::AdapterContractInvalid)
        }
    }
}


#[async_trait]
impl LocalComponentAdapter for SkyMpLocalAdapter {
    fn component_id(&self) -> LocalComponentId { LocalComponentId::Skymp }

    async fn probe(&self) -> ProbeResult {
        if self.strong_probe().await.is_ok() { ProbeResult::ready() } else { ProbeResult::stopped() }
    }

    async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
        let pid = self.verified_pid().await?;
        OwnedProcess::adopt(pid, "veloria-local-skymp".to_owned())
            .map_err(|_| LocalWorldError::StartFailed)
    }

    async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
        let _ = fs::remove_file(self.contract.readiness_receipt_path());
        let process = spawn_detached_in_with_environment_and_logs(
            &self.contract.node_executable,
            &self.contract.fixed_args(),
            "veloria-local-skymp".to_owned(),
            &self.contract.working_directory,
            &self.contract.environment(),
            &self.log_directory,
        ).map_err(|_| LocalWorldError::StartFailed)?;
        let ready = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if self.strong_probe().await.is_ok() { return; }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }).await;
        if ready.is_err() {
            let _ = process.terminate();
            return Err(LocalWorldError::StartFailed);
        }
        Ok(process)
    }

    async fn stop(&self, process: OwnedProcess) -> Result<(), LocalWorldError> {
        process.terminate().map_err(|_| LocalWorldError::StopFailed)?;
        let _ = fs::remove_file(self.contract.readiness_receipt_path());
        Ok(())
    }
}

pub struct InstalledSkyMpAdapter {
    node_executable: PathBuf,
    entrypoint: PathBuf,
    settings_path: PathBuf,
    working_directory: PathBuf,
    key_file: PathBuf,
    state_directory: PathBuf,
    server_id: String,
    instance_nonce: String,
    log_directory: PathBuf,
}

impl InstalledSkyMpAdapter {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        node_executable: PathBuf,
        entrypoint: PathBuf,
        settings_path: PathBuf,
        working_directory: PathBuf,
        key_file: PathBuf,
        state_directory: PathBuf,
        server_id: String,
        instance_nonce: String,
        log_directory: PathBuf,
    ) -> Result<Self, LocalWorldError> {
        if node_executable.file_name().and_then(|value| value.to_str()) != Some("node.exe")
            || node_executable.parent().and_then(Path::file_name).and_then(|value| value.to_str()) != Some("node-v22.23.2-win-x64")
            || entrypoint.file_name().and_then(|value| value.to_str()) != Some("skymp5-server.js")
            || settings_path.file_name().and_then(|value| value.to_str()) != Some("server-settings.json")
            || !entrypoint.starts_with(&working_directory)
            || !settings_path.starts_with(&working_directory)
            || server_id != LOCAL_SKYMP_SERVER_ID
            || instance_nonce.len() < 43
            || !log_directory.starts_with(&state_directory)
        {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        Ok(Self { node_executable, entrypoint, settings_path, working_directory, key_file,
            state_directory, server_id, instance_nonce, log_directory })
    }

    fn contract(&self) -> Result<SkyMpLaunchContract, LocalWorldError> {
        SkyMpLaunchContract::new(
            self.node_executable.clone(), self.entrypoint.clone(), self.settings_path.clone(),
            self.working_directory.clone(), self.key_file.clone(), self.state_directory.clone(),
            self.server_id.clone(), self.instance_nonce.clone(),
        )
    }
}

#[async_trait]
impl LocalComponentAdapter for InstalledSkyMpAdapter {
    fn component_id(&self) -> LocalComponentId { LocalComponentId::Skymp }

    async fn probe(&self) -> ProbeResult {
        let Ok(contract) = self.contract() else { return ProbeResult::stopped(); };
        let Ok(adapter) = SkyMpLocalAdapter::new(contract, self.log_directory.clone()) else {
            return ProbeResult::stopped();
        };
        if adapter.strong_probe().await.is_ok() { ProbeResult::ready() } else { ProbeResult::stopped() }
    }

    async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
        let adapter = SkyMpLocalAdapter::new(self.contract()?, self.log_directory.clone())?;
        adapter.adopt().await
    }

    async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
        let adapter = SkyMpLocalAdapter::new(self.contract()?, self.log_directory.clone())?;
        adapter.start().await
    }

    async fn stop(&self, process: OwnedProcess) -> Result<(), LocalWorldError> {
        process.terminate().map_err(|_| LocalWorldError::StopFailed)?;
        let _ = fs::remove_file(self.state_directory.join("skymp-readiness.json"));
        Ok(())
    }
}

fn readiness_canonical(server_id: &str, key_version: &str, nonce: &str, port: u16, pid: u32, expires: i64) -> String {
    format!("veloria:local-skymp-ready:v1\n{server_id}\n{key_version}\n{nonce}\n{port}\n{pid}\n{expires}")
}

pub fn validate_skymp_readiness_receipt(
    contract: &SkyMpLaunchContract,
    tcp_available: bool,
    bytes: &[u8],
) -> Result<(), LocalWorldError> {
    verified_skymp_readiness_pid(contract, tcp_available, bytes).map(|_| ())
}

fn verified_skymp_readiness_pid(
    contract: &SkyMpLaunchContract,
    tcp_available: bool,
    bytes: &[u8],
) -> Result<u32, LocalWorldError> {
    if !tcp_available || bytes.len() > 4_096 {
        return Err(LocalWorldError::AdapterContractInvalid);
    }
    let receipt: SkyMpReadinessReceipt = serde_json::from_slice(bytes)
        .map_err(|_| LocalWorldError::AdapterContractInvalid)?;
    let now = Utc::now().timestamp();
    if receipt.schema_version != 1
        || receipt.server_id != contract.server_id
        || receipt.key_version != contract.key_version
        || receipt.instance_nonce != contract.instance_nonce
        || receipt.port != contract.port
        || receipt.pid == 0
        || receipt.expires_at_unix < now
        || receipt.expires_at_unix > now + 90
    {
        return Err(LocalWorldError::AdapterContractInvalid);
    }
    let supplied = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(&receipt.mac)
        .map_err(|_| LocalWorldError::AdapterContractInvalid)?;
    let canonical = readiness_canonical(
        &receipt.server_id, &receipt.key_version, &receipt.instance_nonce, receipt.port, receipt.pid, receipt.expires_at_unix,
    );
    let mut verifier = Hmac::<Sha256>::new_from_slice(&contract.secret)
        .map_err(|_| LocalWorldError::AdapterContractInvalid)?;
    verifier.update(canonical.as_bytes());
    verifier.verify_slice(&supplied).map_err(|_| LocalWorldError::AdapterContractInvalid)?;
    Ok(receipt.pid)
}

pub struct FastifyLocalAdapter {
    node_executable: PathBuf,
    server_entrypoint: PathBuf,
    provision_entrypoint: PathBuf,
    working_directory: PathBuf,
    instance_nonce: String,
    client: reqwest::Client,
    installed_runtime: Option<FastifyInstalledRuntime>,
}

struct FastifyInstalledRuntime {
    migration_entrypoint: PathBuf,
    seed_entrypoint: PathBuf,
    environment: BTreeMap<String, String>,
    log_directory: PathBuf,
}

impl std::fmt::Debug for FastifyLocalAdapter {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("FastifyLocalAdapter([REDACTED])")
    }
}

impl FastifyLocalAdapter {
    pub fn new(
        node_executable: PathBuf,
        server_entrypoint: PathBuf,
        provision_entrypoint: PathBuf,
        working_directory: PathBuf,
        instance_nonce: String,
    ) -> Result<Self, LocalWorldError> {
        let node_name = node_executable.file_name().and_then(|value| value.to_str());
        let node_parent = node_executable
            .parent()
            .and_then(Path::file_name)
            .and_then(|value| value.to_str());
        if node_name != Some("node.exe")
            || node_parent != Some("node-v22.23.2-win-x64")
            || server_entrypoint
                .file_name()
                .and_then(|value| value.to_str())
                != Some("server.js")
            || provision_entrypoint
                .file_name()
                .and_then(|value| value.to_str())
                != Some("provision-local-bridge.mjs")
            || !server_entrypoint.starts_with(&working_directory)
            || !provision_entrypoint.starts_with(&working_directory)
            || instance_nonce.len() < 43
        {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        Ok(Self {
            node_executable,
            server_entrypoint,
            provision_entrypoint,
            working_directory,
            instance_nonce,
            client: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(1))
                .timeout(Duration::from_secs(2))
                .build()
                .map_err(|_| LocalWorldError::AdapterContractInvalid)?,
            installed_runtime: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_installed(
        node_executable: PathBuf,
        server_entrypoint: PathBuf,
        migration_entrypoint: PathBuf,
        seed_entrypoint: PathBuf,
        provision_entrypoint: PathBuf,
        working_directory: PathBuf,
        instance_nonce: String,
        environment: BTreeMap<String, String>,
        log_directory: PathBuf,
    ) -> Result<Self, LocalWorldError> {
        if migration_entrypoint.file_name().and_then(|value| value.to_str()) != Some("run-migrations.mjs")
            || !migration_entrypoint.starts_with(&working_directory)
            || seed_entrypoint.file_name().and_then(|value| value.to_str()) != Some("seed-local-canary.mjs")
            || !seed_entrypoint.starts_with(&working_directory)
            || !log_directory.is_absolute()
        {
            return Err(LocalWorldError::AdapterContractInvalid);
        }
        let mut adapter = Self::new(
            node_executable, server_entrypoint, provision_entrypoint, working_directory,
            instance_nonce,
        )?;
        adapter.installed_runtime = Some(FastifyInstalledRuntime {
            migration_entrypoint, seed_entrypoint, environment, log_directory,
        });
        Ok(adapter)
    }
}

#[async_trait]
impl LocalComponentAdapter for FastifyLocalAdapter {
    fn component_id(&self) -> LocalComponentId {
        LocalComponentId::Fastify
    }

    async fn probe(&self) -> ProbeResult {
        let response = self
            .client
            .get("http://127.0.0.1:33080/readyz")
            .header("x-veloria-local-instance", &self.instance_nonce)
            .send()
            .await;
        if matches!(response, Ok(value) if value.status() == reqwest::StatusCode::OK) {
            ProbeResult::ready()
        } else {
            ProbeResult::stopped()
        }
    }

    async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
        let pid = super::process::loopback_tcp_listener_pid(33080)
            .ok_or(LocalWorldError::StartFailed)?;
        if !super::process::expected_process_is_running(pid, &self.node_executable) {
            return Err(LocalWorldError::StartFailed);
        }
        OwnedProcess::adopt(pid, "veloria-local-fastify".to_owned())
            .map_err(|_| LocalWorldError::StartFailed)
    }

    async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
        if let Some(runtime) = &self.installed_runtime {
            let mut migration_environment = BTreeMap::from([
                ("DATABASE_URL".to_owned(), runtime.environment.get("VELORIA_LOCAL_DATABASE_URL").cloned().ok_or(LocalWorldError::StartFailed)?),
                ("NODE_ENV".to_owned(), "development".to_owned()),
            ]);
            if let Some(value) = runtime.environment.get("PATH") {
                migration_environment.insert("PATH".to_owned(), value.clone());
            }
            run_direct_in_with_environment(
                &self.node_executable,
                &[runtime.migration_entrypoint.to_string_lossy().into_owned()],
                &self.working_directory,
                &migration_environment,
            ).map_err(|_| LocalWorldError::StartFailed)?;
            run_direct_in_with_environment(
                &self.node_executable,
                &[runtime.seed_entrypoint.to_string_lossy().into_owned()],
                &self.working_directory,
                &migration_environment,
            ).map_err(|_| LocalWorldError::StartFailed)?;
            run_direct_in_with_environment(
                &self.node_executable,
                &[self.provision_entrypoint.to_string_lossy().into_owned()],
                &self.working_directory,
                &runtime.environment,
            ).map_err(|_| LocalWorldError::StartFailed)?;
            let process = spawn_detached_in_with_environment_and_named_logs(
                &self.node_executable,
                &[self.server_entrypoint.to_string_lossy().into_owned()],
                "veloria-local-fastify".to_owned(),
                &self.working_directory,
                &runtime.environment,
                &runtime.log_directory,
                "fastify",
            ).map_err(|_| LocalWorldError::StartFailed)?;
            let ready = tokio::time::timeout(Duration::from_secs(30), async {
                loop {
                    if self.probe().await.state == LocalComponentState::Ready { return; }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }).await;
            if ready.is_err() {
                let _ = process.terminate();
                return Err(LocalWorldError::StartFailed);
            }
            return Ok(process);
        }
        run_direct_in(
            &self.node_executable,
            &[self.provision_entrypoint.to_string_lossy().into_owned()],
            &self.working_directory,
        )
        .map_err(|_| LocalWorldError::StartFailed)?;
        spawn_detached_in(
            &self.node_executable,
            &[self.server_entrypoint.to_string_lossy().into_owned()],
            "veloria-local-fastify".to_owned(),
            Some(&self.working_directory),
        )
        .map_err(|_| LocalWorldError::StartFailed)
    }

    async fn stop(&self, process: OwnedProcess) -> Result<(), LocalWorldError> {
        process.terminate().map_err(|_| LocalWorldError::StopFailed)
    }
}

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
