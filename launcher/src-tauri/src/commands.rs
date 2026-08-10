use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use ed25519_dalek::VerifyingKey;
use semver::Version;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;
use zeroize::Zeroize;

use crate::admission::{validate_user_code, AdmissionClient, GameLinkApproval};
use crate::auth::{AuthClient, AuthErrorCode, ParsedLogin, PublicAccount};
use crate::credentials::{CredentialVault, MemoryCredentialVault, WindowsCredentialVault};
use crate::launch::{remove_legacy_handoff, resolve_skse_launch_target};
use crate::manifest::{verify_and_parse_manifest, TrustPolicy, VerifiedManifest};
use crate::readiness::{evaluate_production_client_readiness, ClientReadiness};
use crate::repair::{build_download_client, repair_asset, DownloadPolicy, RepairRequest};
use crate::verifier::{verify_managed_assets, IntegrityStatus, VerificationReport};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommandErrorCode {
    InstallationUnknown,
    VerificationUnknown,
    VerificationInstallationMismatch,
    VerificationExpired,
    OperationUnknown,
    OperationInProgress,
    InstallationInvalid,
    InputInvalid,
    ManifestRejected,
    VerificationFailed,
    RepairFailed,
    AuthenticationFailed,
    SessionUnknown,
    SessionExpired,
    SecureStorageUnavailable,
    StateUnavailable,
    LaunchNotAllowed,
    LaunchFailed,
}

#[derive(Debug, thiserror::Error, Serialize)]
#[error("{message}")]
pub struct CommandError {
    code: CommandErrorCode,
    message: &'static str,
}

impl CommandError {
    fn safe(code: CommandErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub fn code(&self) -> CommandErrorCode {
        self.code
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedInstallation {
    pub installation_id: String,
    pub skyrim_runtime: Option<String>,
    pub skse_runtime: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OperationKind {
    Verify,
    Repair,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OperationState {
    Running,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationStatus {
    pub operation_id: String,
    pub kind: OperationKind,
    pub state: OperationState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProgressStage {
    Scanning,
    Hashing,
    Downloading,
    Promoting,
    Complete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub sequence: u64,
    pub stage: ProgressStage,
    pub completed: u64,
    pub total: u64,
}

#[derive(Debug, Default)]
pub struct ProgressSequencer {
    sequence: AtomicU64,
}

impl ProgressSequencer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn next(&self, stage: ProgressStage, completed: u64, total: u64) -> ProgressEvent {
        ProgressEvent {
            sequence: self.sequence.fetch_add(1, Ordering::SeqCst) + 1,
            stage,
            completed,
            total,
        }
    }
}

#[derive(Debug, Clone)]
struct InstallationRecord {
    path: PathBuf,
}

#[derive(Debug, Clone)]
struct StoredVerification {
    installation_id: Uuid,
    manifest: Option<VerifiedManifest>,
    report: VerificationReport,
    expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
struct SessionRecord {
    access_token: crate::auth::AccessToken,
    access_expires_at: DateTime<Utc>,
    refresh_expires_at: DateTime<Utc>,
    account: PublicAccount,
}

pub struct LauncherState {
    trust: TrustPolicy,
    installations: Mutex<HashMap<Uuid, InstallationRecord>>,
    verifications: Mutex<HashMap<Uuid, StoredVerification>>,
    operations: Mutex<HashMap<Uuid, OperationStatus>>,
    operation_active: AtomicBool,
    auth: AuthClient,
    admission: AdmissionClient,
    credentials: Arc<dyn CredentialVault>,
    sessions: Mutex<HashMap<Uuid, SessionRecord>>,
}

impl std::fmt::Debug for LauncherState {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("LauncherState([REDACTED])")
    }
}

impl LauncherState {
    pub fn new(trust: TrustPolicy) -> Self {
        Self::with_services(
            trust,
            AuthClient::production().expect("fixed production auth client must build"),
            Arc::new(WindowsCredentialVault),
        )
    }

    fn with_services(
        trust: TrustPolicy,
        auth: AuthClient,
        credentials: Arc<dyn CredentialVault>,
    ) -> Self {
        Self {
            trust,
            installations: Mutex::new(HashMap::new()),
            verifications: Mutex::new(HashMap::new()),
            operations: Mutex::new(HashMap::new()),
            operation_active: AtomicBool::new(false),
            auth,
            admission: AdmissionClient::production()
                .expect("fixed production admission client must build"),
            credentials,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn for_test() -> Self {
        Self::with_services(
            development_trust_policy(),
            AuthClient::production().expect("fixed production auth client must build"),
            Arc::new(MemoryCredentialVault::default()),
        )
    }

    pub fn register_installation_for_test(
        &self,
        path: PathBuf,
    ) -> Result<SelectedInstallation, CommandError> {
        let installation_id = Uuid::new_v4();
        self.installations
            .lock()
            .map_err(|_| state_unavailable())?
            .insert(installation_id, InstallationRecord { path });
        Ok(SelectedInstallation {
            installation_id: installation_id.to_string(),
            skyrim_runtime: None,
            skse_runtime: None,
        })
    }

    pub fn installation_path(&self, installation_id: Uuid) -> Result<PathBuf, CommandError> {
        self.installations
            .lock()
            .map_err(|_| state_unavailable())?
            .get(&installation_id)
            .map(|record| record.path.clone())
            .ok_or_else(|| {
                CommandError::safe(
                    CommandErrorCode::InstallationUnknown,
                    "The selected installation is no longer available.",
                )
            })
    }

    pub fn begin_operation(&self, kind: OperationKind) -> Result<OperationLease<'_>, CommandError> {
        if self.operation_active.swap(true, Ordering::SeqCst) {
            return Err(CommandError::safe(
                CommandErrorCode::OperationInProgress,
                "Another launcher operation is already running.",
            ));
        }

        let operation_id = Uuid::new_v4();
        let status = OperationStatus {
            operation_id: operation_id.to_string(),
            kind,
            state: OperationState::Running,
        };
        if self
            .operations
            .lock()
            .map_err(|_| state_unavailable())?
            .insert(operation_id, status)
            .is_some()
        {
            self.operation_active.store(false, Ordering::SeqCst);
            return Err(state_unavailable());
        }

        Ok(OperationLease {
            state: self,
            operation_id,
        })
    }

    pub fn operation_status(&self, operation_id: Uuid) -> Result<OperationStatus, CommandError> {
        self.operations
            .lock()
            .map_err(|_| state_unavailable())?
            .get(&operation_id)
            .cloned()
            .ok_or_else(|| {
                CommandError::safe(
                    CommandErrorCode::OperationUnknown,
                    "The launcher operation is unknown.",
                )
            })
    }

    pub fn store_verification_for_test(
        &self,
        installation_id: Uuid,
        report: VerificationReport,
        created_at: DateTime<Utc>,
        lifetime: Duration,
    ) -> Uuid {
        let verification_id = Uuid::new_v4();
        let expires_at = created_at
            + chrono::Duration::from_std(lifetime).unwrap_or_else(|_| chrono::Duration::zero());
        self.verifications.lock().expect("test state lock").insert(
            verification_id,
            StoredVerification {
                installation_id,
                manifest: None,
                report,
                expires_at,
            },
        );
        verification_id
    }

    pub fn verification_for_repair(
        &self,
        installation_id: Uuid,
        verification_id: Uuid,
        now: DateTime<Utc>,
    ) -> Result<VerificationReport, CommandError> {
        let verifications = self.verifications.lock().map_err(|_| state_unavailable())?;
        let stored = verifications.get(&verification_id).ok_or_else(|| {
            CommandError::safe(
                CommandErrorCode::VerificationUnknown,
                "The verification report is unknown.",
            )
        })?;
        if stored.installation_id != installation_id {
            return Err(CommandError::safe(
                CommandErrorCode::VerificationInstallationMismatch,
                "The verification report belongs to another installation.",
            ));
        }
        if stored.expires_at <= now {
            return Err(CommandError::safe(
                CommandErrorCode::VerificationExpired,
                "The verification report has expired.",
            ));
        }
        Ok(stored.report.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSession {
    pub session_id: String,
    pub username: String,
    pub role: String,
    pub whitelisted: bool,
    pub approved_character: bool,
    pub refresh_expires_at: DateTime<Utc>,
}

fn store_session(
    state: &LauncherState,
    login: ParsedLogin,
) -> Result<AccountSession, CommandError> {
    let session_id = Uuid::new_v4();
    let public = AccountSession {
        session_id: session_id.to_string(),
        username: login.account.username.clone(),
        role: login.account.role.clone(),
        whitelisted: login.account.whitelisted,
        approved_character: login.account.approved_character,
        refresh_expires_at: login.refresh_expires_at,
    };
    state
        .sessions
        .lock()
        .map_err(|_| state_unavailable())?
        .insert(
            session_id,
            SessionRecord {
                access_token: login.access_token,
                access_expires_at: login.access_expires_at,
                refresh_expires_at: login.refresh_expires_at,
                account: login.account,
            },
        );
    Ok(public)
}

#[tauri::command]
pub async fn login(
    identity: String,
    mut password: String,
    remember: bool,
    state: State<'_, LauncherState>,
) -> Result<AccountSession, CommandError> {
    if identity.trim().is_empty()
        || identity.len() > 320
        || password.is_empty()
        || password.len() > 1024
    {
        password.zeroize();
        return Err(authentication_failed());
    }
    let result = state
        .auth
        .login(identity.trim(), &password, Utc::now())
        .await;
    password.zeroize();
    let parsed = result.map_err(map_auth_error)?;
    if remember {
        state
            .credentials
            .store_refresh(&parsed.refresh_token)
            .map_err(|_| secure_storage_unavailable())?;
    } else {
        state
            .credentials
            .delete_refresh()
            .map_err(|_| secure_storage_unavailable())?;
    }
    store_session(&state, parsed)
}

#[tauri::command]
pub async fn restore_session(
    state: State<'_, LauncherState>,
) -> Result<Option<AccountSession>, CommandError> {
    let Some(refresh) = state
        .credentials
        .load_refresh()
        .map_err(|_| secure_storage_unavailable())?
    else {
        return Ok(None);
    };
    match state.auth.refresh(&refresh, Utc::now()).await {
        Ok(parsed) => {
            state
                .credentials
                .store_refresh(&parsed.refresh_token)
                .map_err(|_| secure_storage_unavailable())?;
            store_session(&state, parsed).map(Some)
        }
        Err(error) => {
            state
                .credentials
                .delete_refresh()
                .map_err(|_| secure_storage_unavailable())?;
            Err(map_auth_error(error))
        }
    }
}

#[tauri::command]
pub fn logout(session_id: String, state: State<'_, LauncherState>) -> Result<(), CommandError> {
    let session_id = parse_id(&session_id)?;
    state
        .sessions
        .lock()
        .map_err(|_| state_unavailable())?
        .remove(&session_id);
    state
        .credentials
        .delete_refresh()
        .map_err(|_| secure_storage_unavailable())
}

#[tauri::command]
pub fn get_account_readiness(
    session_id: String,
    state: State<'_, LauncherState>,
) -> Result<AccountSession, CommandError> {
    let session_id = parse_id(&session_id)?;
    let sessions = state.sessions.lock().map_err(|_| state_unavailable())?;
    let record = sessions.get(&session_id).ok_or_else(session_unknown)?;
    let now = Utc::now();
    if record.access_expires_at <= now
        || record.refresh_expires_at <= now
        || record.access_token.expose().is_empty()
    {
        return Err(session_expired());
    }
    Ok(AccountSession {
        session_id: session_id.to_string(),
        username: record.account.username.clone(),
        role: record.account.role.clone(),
        whitelisted: record.account.whitelisted,
        approved_character: record.account.approved_character,
        refresh_expires_at: record.refresh_expires_at,
    })
}

#[tauri::command]
pub async fn approve_game_link(
    session_id: String,
    mut user_code: String,
    state: State<'_, LauncherState>,
) -> Result<GameLinkApproval, CommandError> {
    if validate_user_code(&user_code).is_err() {
        user_code.zeroize();
        return Err(CommandError::safe(
            CommandErrorCode::InputInvalid,
            "Enter the game-link code exactly as shown in Skyrim.",
        ));
    }
    let session_id = parse_id(&session_id)?;
    let session = state
        .sessions
        .lock()
        .map_err(|_| state_unavailable())?
        .get(&session_id)
        .cloned()
        .ok_or_else(session_unknown)?;
    if session.access_expires_at <= Utc::now() || session.refresh_expires_at <= Utc::now() {
        user_code.zeroize();
        return Err(session_expired());
    }
    let result = state
        .admission
        .approve(session.access_token.expose(), &user_code)
        .await
        .unwrap_or(GameLinkApproval { accepted: false });
    user_code.zeroize();
    Ok(result)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationSummary {
    pub operation_id: String,
    pub verification_id: String,
    pub report: VerificationReport,
    pub readiness: ClientReadiness,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LaunchReceipt {
    pub launched: bool,
}

pub fn development_trust_policy() -> TrustPolicy {
    const DEVELOPMENT_PUBLIC_KEY: [u8; 32] = [
        0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7, 0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64, 0x07,
        0x3a, 0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25, 0xaf, 0x02, 0x1a, 0x68, 0xf7, 0x07,
        0x51, 0x1a,
    ];

    TrustPolicy {
        accepted_schema_versions: BTreeSet::from(["2.0.0".to_owned()]),
        accepted_signing_key_id: "veloria-launcher-development-2026-01".to_owned(),
        launcher_version: Version::new(0, 2, 0),
        public_key: VerifyingKey::from_bytes(&DEVELOPMENT_PUBLIC_KEY)
            .expect("embedded development public key must be valid"),
        allowed_download_hosts: BTreeSet::from(["cdn.kingdomsofveloria.com".to_owned()]),
        allowed_download_ports: BTreeSet::from([443]),
    }
}

#[tauri::command]
pub fn select_game_directory(
    app: AppHandle,
    state: State<'_, LauncherState>,
) -> Result<Option<SelectedInstallation>, CommandError> {
    let Some(selection) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = selection.into_path().map_err(|_| {
        CommandError::safe(
            CommandErrorCode::InstallationInvalid,
            "The selected installation directory is invalid.",
        )
    })?;
    let canonical = std::fs::canonicalize(path).map_err(|_| {
        CommandError::safe(
            CommandErrorCode::InstallationInvalid,
            "The selected installation directory is invalid.",
        )
    })?;
    if !canonical.is_dir() || !canonical.join("SkyrimSE.exe").is_file() {
        return Err(CommandError::safe(
            CommandErrorCode::InstallationInvalid,
            "Select the Skyrim Special Edition installation directory.",
        ));
    }

    let installation_id = Uuid::new_v4();
    state
        .installations
        .lock()
        .map_err(|_| state_unavailable())?
        .insert(installation_id, InstallationRecord { path: canonical });
    Ok(Some(SelectedInstallation {
        installation_id: installation_id.to_string(),
        skyrim_runtime: None,
        skse_runtime: None,
    }))
}

#[tauri::command]
pub async fn verify_installation(
    installation_id: String,
    progress: Channel<ProgressEvent>,
    state: State<'_, LauncherState>,
) -> Result<VerificationSummary, CommandError> {
    let installation_id = parse_id(&installation_id)?;
    let lease = state.begin_operation(OperationKind::Verify)?;
    let sequencer = ProgressSequencer::new();
    let installation = state.installation_path(installation_id)?;
    send_progress(&progress, sequencer.next(ProgressStage::Scanning, 0, 1))?;
    let manifest = verify_and_parse_manifest(
        include_bytes!("../../public/manifest-v2.json"),
        include_bytes!("../../public/manifest-v2.sig"),
        &state.trust,
        Utc::now(),
    )
    .map_err(|_| {
        CommandError::safe(
            CommandErrorCode::ManifestRejected,
            "The signed launcher manifest was rejected.",
        )
    })?;
    send_progress(&progress, sequencer.next(ProgressStage::Hashing, 0, 1))?;
    let report = verify_managed_assets(&installation, &manifest.assets).map_err(|_| {
        CommandError::safe(
            CommandErrorCode::VerificationFailed,
            "The launcher could not verify the selected installation.",
        )
    })?;
    let readiness = evaluate_production_client_readiness(&installation, &manifest.assets, &report);
    let verification_id = store_verification(
        &state,
        installation_id,
        Some(manifest),
        report.clone(),
        Utc::now(),
        Duration::from_secs(30 * 60),
    )?;
    send_progress(&progress, sequencer.next(ProgressStage::Complete, 1, 1))?;
    Ok(VerificationSummary {
        operation_id: lease.operation_id().to_string(),
        verification_id: verification_id.to_string(),
        report,
        readiness,
    })
}

#[tauri::command]
pub async fn repair_installation(
    installation_id: String,
    verification_id: String,
    progress: Channel<ProgressEvent>,
    state: State<'_, LauncherState>,
) -> Result<VerificationSummary, CommandError> {
    let installation_id = parse_id(&installation_id)?;
    let verification_id = parse_id(&verification_id)?;
    let lease = state.begin_operation(OperationKind::Repair)?;
    let installation = state.installation_path(installation_id)?;
    let stored = stored_verification(&state, installation_id, verification_id, Utc::now())?;
    let manifest = stored.manifest.ok_or_else(|| {
        CommandError::safe(
            CommandErrorCode::VerificationUnknown,
            "The verification report cannot be repaired.",
        )
    })?;
    let auto_repair = manifest
        .policy_defaults
        .get("managed-strict")
        .is_some_and(|policy| policy.auto_repair);
    if !auto_repair {
        return Err(CommandError::safe(
            CommandErrorCode::RepairFailed,
            "Automatic repair is disabled by the signed manifest.",
        ));
    }

    let download_policy = DownloadPolicy {
        allowed_hosts: state.trust.allowed_download_hosts.clone(),
        allowed_ports: state.trust.allowed_download_ports.clone(),
    };
    let client = build_download_client(&download_policy).map_err(|_| repair_failed())?;
    let repairable: Vec<_> = stored
        .report
        .components
        .iter()
        .filter(|component| component.status != IntegrityStatus::Valid && component.repair_eligible)
        .collect();
    let sequencer = ProgressSequencer::new();
    let total = repairable.len() as u64;
    for (index, component) in repairable.into_iter().enumerate() {
        send_progress(
            &progress,
            sequencer.next(ProgressStage::Downloading, index as u64, total),
        )?;
        let asset = manifest
            .assets
            .iter()
            .find(|asset| asset.id == component.component_id)
            .ok_or_else(repair_failed)?;
        let request = RepairRequest {
            game_root: &installation,
            relative_path: &asset.path,
            expected_size: asset.size,
            expected_sha256: asset.sha256.clone(),
        };
        repair_asset(&client, &download_policy, request, &asset.download_url)
            .await
            .map_err(|_| repair_failed())?;
        send_progress(
            &progress,
            sequencer.next(ProgressStage::Promoting, index as u64 + 1, total),
        )?;
    }

    let report = verify_managed_assets(&installation, &manifest.assets).map_err(|_| {
        CommandError::safe(
            CommandErrorCode::VerificationFailed,
            "The launcher could not reverify the repaired installation.",
        )
    })?;
    let readiness = evaluate_production_client_readiness(&installation, &manifest.assets, &report);
    let new_verification_id = store_verification(
        &state,
        installation_id,
        Some(manifest),
        report.clone(),
        Utc::now(),
        Duration::from_secs(30 * 60),
    )?;
    send_progress(
        &progress,
        sequencer.next(ProgressStage::Complete, total, total),
    )?;
    Ok(VerificationSummary {
        operation_id: lease.operation_id().to_string(),
        verification_id: new_verification_id.to_string(),
        report,
        readiness,
    })
}

#[tauri::command]
pub async fn launch_game(
    session_id: String,
    installation_id: String,
    verification_id: String,
    state: State<'_, LauncherState>,
) -> Result<LaunchReceipt, CommandError> {
    let session_id = parse_id(&session_id)?;
    let installation_id = parse_id(&installation_id)?;
    let verification_id = parse_id(&verification_id)?;
    let now = Utc::now();
    let session = state
        .sessions
        .lock()
        .map_err(|_| state_unavailable())?
        .get(&session_id)
        .cloned()
        .ok_or_else(session_unknown)?;
    if session.access_expires_at <= now || session.refresh_expires_at <= now {
        return Err(session_expired());
    }
    if !session.account.whitelisted || !session.account.approved_character {
        return Err(launch_not_allowed());
    }

    let installation = state.installation_path(installation_id)?;
    let stored = stored_verification(&state, installation_id, verification_id, now)?;
    let manifest = stored.manifest.ok_or_else(launch_not_allowed)?;
    let readiness =
        evaluate_production_client_readiness(&installation, &manifest.assets, &stored.report);
    if stored
        .report
        .components
        .iter()
        .any(|component| component.status != IntegrityStatus::Valid)
        || !readiness.skse_ready
        || !readiness.skymp_ready
    {
        return Err(launch_not_allowed());
    }

    remove_legacy_handoff(&installation).map_err(|_| launch_failed())?;
    let executable = resolve_skse_launch_target(&installation).map_err(|_| launch_failed())?;
    Command::new(executable)
        .current_dir(&installation)
        .spawn()
        .map_err(|_| launch_failed())?;
    Ok(LaunchReceipt { launched: true })
}

#[tauri::command]
pub fn get_operation_status(
    operation_id: String,
    state: State<'_, LauncherState>,
) -> Result<OperationStatus, CommandError> {
    state.operation_status(parse_id(&operation_id)?)
}

fn parse_id(value: &str) -> Result<Uuid, CommandError> {
    Uuid::parse_str(value).map_err(|_| {
        CommandError::safe(
            CommandErrorCode::InputInvalid,
            "The launcher request contains an invalid identifier.",
        )
    })
}

fn send_progress(
    channel: &Channel<ProgressEvent>,
    event: ProgressEvent,
) -> Result<(), CommandError> {
    channel.send(event).map_err(|_| state_unavailable())
}

fn store_verification(
    state: &LauncherState,
    installation_id: Uuid,
    manifest: Option<VerifiedManifest>,
    report: VerificationReport,
    created_at: DateTime<Utc>,
    lifetime: Duration,
) -> Result<Uuid, CommandError> {
    let verification_id = Uuid::new_v4();
    let expires_at =
        created_at + chrono::Duration::from_std(lifetime).map_err(|_| state_unavailable())?;
    state
        .verifications
        .lock()
        .map_err(|_| state_unavailable())?
        .insert(
            verification_id,
            StoredVerification {
                installation_id,
                manifest,
                report,
                expires_at,
            },
        );
    Ok(verification_id)
}

fn stored_verification(
    state: &LauncherState,
    installation_id: Uuid,
    verification_id: Uuid,
    now: DateTime<Utc>,
) -> Result<StoredVerification, CommandError> {
    let verifications = state
        .verifications
        .lock()
        .map_err(|_| state_unavailable())?;
    let stored = verifications.get(&verification_id).ok_or_else(|| {
        CommandError::safe(
            CommandErrorCode::VerificationUnknown,
            "The verification report is unknown.",
        )
    })?;
    if stored.installation_id != installation_id {
        return Err(CommandError::safe(
            CommandErrorCode::VerificationInstallationMismatch,
            "The verification report belongs to another installation.",
        ));
    }
    if stored.expires_at <= now {
        return Err(CommandError::safe(
            CommandErrorCode::VerificationExpired,
            "The verification report has expired.",
        ));
    }
    Ok(stored.clone())
}

fn repair_failed() -> CommandError {
    CommandError::safe(
        CommandErrorCode::RepairFailed,
        "The launcher could not safely repair the managed component.",
    )
}

fn authentication_failed() -> CommandError {
    CommandError::safe(
        CommandErrorCode::AuthenticationFailed,
        "The username, email, or password was not accepted.",
    )
}

fn session_unknown() -> CommandError {
    CommandError::safe(
        CommandErrorCode::SessionUnknown,
        "Sign in before continuing.",
    )
}

fn session_expired() -> CommandError {
    CommandError::safe(
        CommandErrorCode::SessionExpired,
        "Your launcher session has expired. Sign in again.",
    )
}

fn launch_not_allowed() -> CommandError {
    CommandError::safe(
        CommandErrorCode::LaunchNotAllowed,
        "Your account, character, ticket, or verified client is not ready to play.",
    )
}

fn launch_failed() -> CommandError {
    CommandError::safe(
        CommandErrorCode::LaunchFailed,
        "The launcher could not safely start Skyrim through SKSE.",
    )
}

fn secure_storage_unavailable() -> CommandError {
    CommandError::safe(
        CommandErrorCode::SecureStorageUnavailable,
        "Windows secure credential storage is unavailable.",
    )
}

fn map_auth_error(error: crate::auth::AuthError) -> CommandError {
    match error.code() {
        AuthErrorCode::Forbidden => CommandError::safe(
            CommandErrorCode::AuthenticationFailed,
            "This account cannot enter the realm yet.",
        ),
        AuthErrorCode::Unauthorized => authentication_failed(),
        AuthErrorCode::InvalidOrigin
        | AuthErrorCode::InvalidResponse
        | AuthErrorCode::RequestFailed => CommandError::safe(
            CommandErrorCode::AuthenticationFailed,
            "The account service could not complete sign-in.",
        ),
    }
}

#[derive(Debug)]
pub struct OperationLease<'a> {
    state: &'a LauncherState,
    operation_id: Uuid,
}

impl OperationLease<'_> {
    pub fn operation_id(&self) -> Uuid {
        self.operation_id
    }
}

impl Drop for OperationLease<'_> {
    fn drop(&mut self) {
        if let Ok(mut operations) = self.state.operations.lock() {
            if let Some(status) = operations.get_mut(&self.operation_id) {
                status.state = OperationState::Completed;
            }
        }
        self.state.operation_active.store(false, Ordering::SeqCst);
    }
}

fn state_unavailable() -> CommandError {
    CommandError::safe(
        CommandErrorCode::StateUnavailable,
        "The launcher state is unavailable.",
    )
}
