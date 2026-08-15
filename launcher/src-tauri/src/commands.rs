use std::collections::{BTreeSet, HashMap};
#[cfg(feature = "local-staff-test")]
use std::io::Write;
use std::path::PathBuf;
#[cfg(feature = "local-staff-test")]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use ed25519_dalek::VerifyingKey;
use futures_util::StreamExt;
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;
use zeroize::Zeroize;

use crate::admission::{validate_user_code, AdmissionClient, GameLinkApproval};
use crate::auth::{AuthClient, AuthErrorCode, ParsedLogin, PublicAccount};
use crate::bundled_release::BundledReleaseSource;
use crate::credentials::{CredentialVault, MemoryCredentialVault, WindowsCredentialVault};
use crate::launch::{
    launch_after_gate, launch_verified_skse, remove_legacy_handoff, DirectGameProcessLauncher,
};
use crate::local_profile::LocalTestProfile;
use crate::local_stack::{LocalStackClient, LocalStackReadiness, ServiceState};
#[cfg(feature = "local-staff-test")]
use crate::local_world::contracts::{LocalWorldIntent, LocalWorldSnapshot};
#[cfg(feature = "local-staff-test")]
use crate::local_world::supervisor::LocalWorldSupervisor;
use crate::manifest::{verify_and_parse_manifest, TrustPolicy, VerifiedManifest};
use crate::package_install::{bundle_for_component, install_package_from_stream};
use crate::prerequisites::{
    inspect_prerequisites as inspect_direct_prerequisites, inspect_prerequisites_incremental,
    PrerequisiteInput, PrerequisiteSummary, VersionMetadataReader, WindowsVersionMetadataReader,
};
use crate::readiness::{
    evaluate_client_readiness, evaluate_launch_gate, evaluate_production_client_readiness,
    ClientReadiness, LaunchGateInput, LaunchGateSnapshot,
};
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
    AuthenticationUnavailable,
    SessionUnknown,
    SessionExpired,
    SecureStorageUnavailable,
    StateUnavailable,
    LaunchNotAllowed,
    LaunchFailed,
    OfficialInstallUnavailable,
    PrerequisiteInstallFailed,
    LocalStaffProvisioningFailed,
}

#[derive(Debug, thiserror::Error, Serialize)]
#[error("{message}")]
pub struct CommandError {
    code: CommandErrorCode,
    message: &'static str,
}

impl CommandError {
    pub(crate) fn safe(code: CommandErrorCode, message: &'static str) -> Self {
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

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavedInstallation {
    schema_version: u32,
    game_root: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OperationKind {
    Verify,
    Repair,
    InstallPrerequisite,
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
    Preparing,
    Scanning,
    Hashing,
    Downloading,
    Staging,
    Promoting,
    Complete,
    Failed,
    Cancelled,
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

#[derive(Clone)]
struct LocalRuntime {
    profile_expires_at: DateTime<Utc>,
    stack: LocalStackClient,
    bundled_release: BundledReleaseSource,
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
    prerequisites: Mutex<HashMap<Uuid, PrerequisiteSummary>>,
    local_runtime: Option<LocalRuntime>,
    local_stack_readiness: Mutex<Option<LocalStackReadiness>>,
    current_release_id: Mutex<Option<String>>,
    awaiting_game_link: AtomicBool,
    #[cfg(feature = "local-staff-test")]
    local_world_supervisor: Mutex<Option<Arc<LocalWorldSupervisor>>>,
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
            AdmissionClient::production().expect("fixed production admission client must build"),
            Arc::new(WindowsCredentialVault),
            None,
        )
    }

    pub fn local(profile: LocalTestProfile) -> Result<Self, CommandError> {
        let executable = std::env::current_exe().map_err(|_| state_unavailable())?;
        let install_root = executable.parent().ok_or_else(state_unavailable)?;
        Self::local_with_release_root(profile, install_root)
    }

    #[doc(hidden)]
    pub fn local_with_release_root(
        profile: LocalTestProfile,
        install_root: &std::path::Path,
    ) -> Result<Self, CommandError> {
        let origin = profile.api_origin().clone();
        let auth =
            AuthClient::for_validated_origin(origin.clone()).map_err(|_| state_unavailable())?;
        let admission =
            AdmissionClient::for_validated_origin(origin).map_err(|_| state_unavailable())?;
        let stack = LocalStackClient::from_profile(&profile).map_err(|_| state_unavailable())?;
        let trust = local_trust_policy(&profile)?;
        let bundled_release = BundledReleaseSource::from_install_root(install_root)
            .map_err(|_| state_unavailable())?;
        Ok(Self::with_services(
            trust,
            auth,
            admission,
            Arc::new(WindowsCredentialVault),
            Some(LocalRuntime {
                profile_expires_at: profile.expires_at(),
                stack,
                bundled_release,
            }),
        ))
    }

    fn with_services(
        trust: TrustPolicy,
        auth: AuthClient,
        admission: AdmissionClient,
        credentials: Arc<dyn CredentialVault>,
        local_runtime: Option<LocalRuntime>,
    ) -> Self {
        Self {
            trust,
            installations: Mutex::new(HashMap::new()),
            verifications: Mutex::new(HashMap::new()),
            operations: Mutex::new(HashMap::new()),
            operation_active: AtomicBool::new(false),
            auth,
            admission,
            credentials,
            sessions: Mutex::new(HashMap::new()),
            prerequisites: Mutex::new(HashMap::new()),
            local_runtime,
            local_stack_readiness: Mutex::new(None),
            current_release_id: Mutex::new(None),
            awaiting_game_link: AtomicBool::new(false),
            #[cfg(feature = "local-staff-test")]
            local_world_supervisor: Mutex::new(None),
        }
    }

    #[cfg(feature = "local-staff-test")]
    pub fn set_local_world_supervisor(
        &self,
        supervisor: Arc<LocalWorldSupervisor>,
    ) -> Result<(), CommandError> {
        *self
            .local_world_supervisor
            .lock()
            .map_err(|_| state_unavailable())? = Some(supervisor);
        Ok(())
    }

    #[cfg(feature = "local-staff-test")]
    fn configure_local_world_for_installation(
        &self,
        game_root: &std::path::Path,
    ) -> Result<(), CommandError> {
        let executable = std::env::current_exe().map_err(|_| state_unavailable())?;
        let install_root = executable.parent().ok_or_else(state_unavailable)?;
        let app_data = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or_else(state_unavailable)?;
        let supervisor = crate::local_world::host::build_installed_supervisor(
            install_root,
            &app_data,
            &game_root.join("Data"),
        )
        .map_err(|_| state_unavailable())?;
        self.set_local_world_supervisor(supervisor)
    }

    pub fn for_test() -> Self {
        Self::with_services(
            development_trust_policy(),
            AuthClient::production().expect("fixed production auth client must build"),
            AdmissionClient::production().expect("fixed production admission client must build"),
            Arc::new(MemoryCredentialVault::default()),
            None,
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

    pub fn prerequisites_for_test(&self, installation_id: Uuid) -> Option<PrerequisiteSummary> {
        self.prerequisites
            .lock()
            .expect("test prerequisite state lock")
            .get(&installation_id)
            .cloned()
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

    pub fn launch_gate_snapshot(
        &self,
        session_id: Uuid,
        installation_id: Uuid,
        verification_id: Uuid,
        now: DateTime<Utc>,
    ) -> Result<LaunchGateSnapshot, CommandError> {
        let account_ready = self
            .sessions
            .lock()
            .map_err(|_| state_unavailable())?
            .get(&session_id)
            .is_some_and(|session| {
                session.access_expires_at > now
                    && session.refresh_expires_at > now
                    && session.account.whitelisted
                    && session.account.approved_character
            });
        let prerequisite = self
            .prerequisites
            .lock()
            .map_err(|_| state_unavailable())?
            .get(&installation_id)
            .cloned();
        let stack = self
            .local_stack_readiness
            .lock()
            .map_err(|_| state_unavailable())?
            .clone();
        let verification = self
            .verifications
            .lock()
            .map_err(|_| state_unavailable())?
            .get(&verification_id)
            .cloned();
        let current_release = self
            .current_release_id
            .lock()
            .map_err(|_| state_unavailable())?
            .clone()
            .unwrap_or_default();
        let (
            verification_installation_id,
            verification_release_id,
            verification_valid_until,
            veloria_files_ready,
        ) = verification.map_or((None, None, None, false), |stored| {
            let release = stored
                .manifest
                .as_ref()
                .map(|manifest| manifest.release_id.clone());
            let veloria = stored.manifest.as_ref().is_some_and(|manifest| {
                let required: Vec<_> = manifest
                    .assets
                    .iter()
                    .filter(|asset| asset.required && asset.redistribution == "veloria-owned")
                    .collect();
                !required.is_empty()
                    && required.iter().all(|asset| {
                        stored.report.components.iter().any(|component| {
                            component.component_id == asset.id
                                && component.status == IntegrityStatus::Valid
                        })
                    })
            });
            (
                Some(stored.installation_id.to_string()),
                release,
                Some(stored.expires_at),
                veloria,
            )
        });
        let input = LaunchGateInput {
            now,
            profile_expires_at: self
                .local_runtime
                .as_ref()
                .map(|runtime| runtime.profile_expires_at),
            local_stack_ready: stack.as_ref().is_some_and(|readiness| {
                readiness.backend == ServiceState::Online && readiness.skymp == ServiceState::Online
            }),
            local_stack_valid_until: stack.as_ref().map(|readiness| readiness.valid_until),
            account_ready,
            installation_id: installation_id.to_string(),
            prerequisite_installation_id: prerequisite
                .as_ref()
                .map(|_| installation_id.to_string()),
            prerequisites_ready: prerequisite
                .as_ref()
                .is_some_and(|summary| summary.all_ready()),
            release_id: current_release,
            verification_installation_id,
            verification_release_id,
            verification_valid_until,
            veloria_files_ready,
            operation_in_progress: self.operation_active.load(Ordering::SeqCst),
        };
        Ok(evaluate_launch_gate(&input))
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
    pub valid_until: DateTime<Utc>,
    pub report: VerificationReport,
    pub readiness: ClientReadiness,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LaunchReceipt {
    pub launched: bool,
    pub awaiting_game_link: bool,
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
        allow_loopback_http: false,
    }
}

pub fn local_trust_policy(profile: &LocalTestProfile) -> Result<TrustPolicy, CommandError> {
    let host = profile
        .manifest_url()
        .host_str()
        .ok_or_else(state_unavailable)?
        .to_ascii_lowercase();
    let port = profile
        .manifest_url()
        .port_or_known_default()
        .ok_or_else(state_unavailable)?;
    Ok(TrustPolicy {
        accepted_schema_versions: BTreeSet::from(["2.0.0".to_owned()]),
        accepted_signing_key_id: profile.signing_key_id().to_owned(),
        launcher_version: Version::new(0, 2, 0),
        public_key: *profile.verifying_key(),
        allowed_download_hosts: BTreeSet::from([host]),
        allowed_download_ports: BTreeSet::from([port]),
        allow_loopback_http: true,
    })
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
        .insert(installation_id, InstallationRecord { path: canonical.clone() });
    #[cfg(feature = "local-staff-test")]
    state.configure_local_world_for_installation(&canonical)?;
    let selected_path = state.installation_path(installation_id)?;
    persist_selected_installation(&selected_path)?;
    Ok(Some(SelectedInstallation {
        installation_id: installation_id.to_string(),
        skyrim_runtime: None,
        skse_runtime: None,
    }))
}

#[tauri::command]
pub fn restore_game_directory(
    state: State<'_, LauncherState>,
) -> Result<Option<SelectedInstallation>, CommandError> {
    let Some(path) = load_selected_installation()? else {
        return Ok(None);
    };
    let canonical = std::fs::canonicalize(path).map_err(|_| {
        CommandError::safe(
            CommandErrorCode::InstallationInvalid,
            "The saved Skyrim installation is unavailable.",
        )
    })?;
    if !canonical.is_dir() || !canonical.join("SkyrimSE.exe").is_file() {
        return Ok(None);
    }
    let installation_id = Uuid::new_v4();
    state
        .installations
        .lock()
        .map_err(|_| state_unavailable())?
        .insert(installation_id, InstallationRecord { path: canonical.clone() });
    #[cfg(feature = "local-staff-test")]
    state.configure_local_world_for_installation(&canonical)?;
    Ok(Some(SelectedInstallation {
        installation_id: installation_id.to_string(),
        skyrim_runtime: None,
        skse_runtime: None,
    }))
}

fn local_state_path() -> Result<PathBuf, CommandError> {
    let root = std::env::var_os("LOCALAPPDATA").ok_or_else(state_unavailable)?;
    Ok(PathBuf::from(root)
        .join("Kingdoms of Veloria Launcher")
        .join("local-state.json"))
}

fn persist_selected_installation(path: &std::path::Path) -> Result<(), CommandError> {
    let destination = local_state_path()?;
    let parent = destination.parent().ok_or_else(state_unavailable)?;
    std::fs::create_dir_all(parent).map_err(|_| state_unavailable())?;
    let payload = serde_json::to_vec(&SavedInstallation {
        schema_version: 1,
        game_root: path.to_owned(),
    })
    .map_err(|_| state_unavailable())?;
    let temporary = parent.join(format!(".local-state-{}.tmp", Uuid::new_v4()));
    std::fs::write(&temporary, payload).map_err(|_| state_unavailable())?;
    crate::repair::atomic_replace(&temporary, &destination).map_err(|_| state_unavailable())
}

fn load_selected_installation() -> Result<Option<PathBuf>, CommandError> {
    let source = local_state_path()?;
    if !source.is_file() {
        return Ok(None);
    }
    let bytes = std::fs::read(source).map_err(|_| state_unavailable())?;
    let saved: SavedInstallation =
        serde_json::from_slice(&bytes).map_err(|_| state_unavailable())?;
    if saved.schema_version != 1 {
        return Err(state_unavailable());
    }
    Ok(Some(saved.game_root))
}

#[tauri::command]
pub fn inspect_prerequisites(
    installation_id: String,
    state: State<'_, LauncherState>,
) -> Result<PrerequisiteSummary, CommandError> {
    let installation_id = parse_id(&installation_id)?;
    inspect_and_store_prerequisites(&state, installation_id)
}

#[tauri::command]
pub fn scan_prerequisites(
    installation_id: String,
    progress: Channel<ProgressEvent>,
    state: State<'_, LauncherState>,
) -> Result<PrerequisiteSummary, CommandError> {
    let installation_id = parse_id(&installation_id)?;
    let plugin_list = vortex_plugin_list()?;
    scan_prerequisites_with(
        &state,
        installation_id,
        &plugin_list,
        &WindowsVersionMetadataReader,
        |event| send_progress(&progress, event),
    )
}

pub fn scan_prerequisites_with(
    state: &LauncherState,
    installation_id: Uuid,
    plugin_list: &std::path::Path,
    versions: &dyn VersionMetadataReader,
    mut emit: impl FnMut(ProgressEvent) -> Result<(), CommandError>,
) -> Result<PrerequisiteSummary, CommandError> {
    const GATE_COUNT: u64 = 8;
    let installation = state.installation_path(installation_id)?;
    let sequencer = ProgressSequencer::new();
    emit(sequencer.next(ProgressStage::Scanning, 0, GATE_COUNT))?;
    let mut completed = 0;
    let summary = inspect_prerequisites_incremental(
        &PrerequisiteInput {
            game_root: &installation,
            plugin_list,
            expected_skyrim: "1.6.1170",
            expected_skse: "2.2.6",
        },
        versions,
        |_| {
            completed += 1;
            emit(sequencer.next(ProgressStage::Scanning, completed, GATE_COUNT))
        },
    )?;
    emit(sequencer.next(ProgressStage::Complete, GATE_COUNT, GATE_COUNT))?;
    state
        .prerequisites
        .lock()
        .map_err(|_| state_unavailable())?
        .insert(installation_id, summary.clone());
    Ok(summary)
}

fn inspect_and_store_prerequisites(
    state: &LauncherState,
    installation_id: Uuid,
) -> Result<PrerequisiteSummary, CommandError> {
    let installation = state.installation_path(installation_id)?;
    let plugin_list = vortex_plugin_list()?;
    let summary = inspect_direct_prerequisites(&PrerequisiteInput {
        game_root: &installation,
        plugin_list: &plugin_list,
        expected_skyrim: "1.6.1170",
        expected_skse: "2.2.6",
    });
    state
        .prerequisites
        .lock()
        .map_err(|_| state_unavailable())?
        .insert(installation_id, summary.clone());
    Ok(summary)
}

fn vortex_plugin_list() -> Result<PathBuf, CommandError> {
    let local_app_data = std::env::var_os("LOCALAPPDATA").ok_or_else(|| {
        CommandError::safe(
            CommandErrorCode::InstallationInvalid,
            "The Vortex plugin list could not be located.",
        )
    })?;
    Ok(PathBuf::from(local_app_data)
        .join("Skyrim Special Edition")
        .join("plugins.txt"))
}

#[tauri::command]
pub async fn check_local_stack(
    state: State<'_, LauncherState>,
) -> Result<LocalStackReadiness, CommandError> {
    let runtime = state.local_runtime.as_ref().ok_or_else(state_unavailable)?;
    let readiness = runtime
        .stack
        .probe(Utc::now())
        .await
        .map_err(|_| state_unavailable())?;
    #[cfg(feature = "local-staff-test")]
    let readiness = {
        // The local backend intentionally requires the per-run instance nonce
        // on /readyz.  The supervisor is the component that owns that nonce,
        // so a plain HTTP probe cannot be the authoritative source after the
        // Local World has started.  Promote the native gate from the signed
        // supervisor snapshot instead of leaving Play blocked while the UI
        // correctly shows every local component READY.
        let world = state
            .local_world_supervisor
            .lock()
            .map_err(|_| state_unavailable())?
            .clone();
        if let Some(supervisor) = world {
            if let Ok(snapshot) = supervisor.snapshot().await {
                if snapshot.state == crate::local_world::contracts::LocalWorldState::Ready
                    && snapshot.valid_until > snapshot.observed_at
                {
                    LocalStackReadiness {
                        backend: ServiceState::Online,
                        skymp: ServiceState::Online,
                        observed_at: snapshot.observed_at,
                        valid_until: snapshot.valid_until,
                    }
                } else {
                    readiness
                }
            } else {
                readiness
            }
        } else {
            readiness
        }
    };
    *state
        .local_stack_readiness
        .lock()
        .map_err(|_| state_unavailable())? = Some(readiness.clone());
    Ok(readiness)
}

#[cfg(feature = "local-staff-test")]
async fn local_world_request(
    state: &LauncherState,
    intent: LocalWorldIntent,
) -> Result<LocalWorldSnapshot, CommandError> {
    let supervisor = state
        .local_world_supervisor
        .lock()
        .map_err(|_| state_unavailable())?
        .clone()
        .ok_or_else(state_unavailable)?;
    let snapshot = match intent {
        LocalWorldIntent::Snapshot => supervisor.snapshot().await,
        LocalWorldIntent::Start => supervisor.start().await,
        LocalWorldIntent::Retry => supervisor.retry().await,
        LocalWorldIntent::Stop => supervisor.stop().await,
    };
    snapshot.map_err(|_| state_unavailable())
}

#[cfg(feature = "local-staff-test")]
#[tauri::command]
pub async fn get_local_world(state: State<'_, LauncherState>) -> Result<LocalWorldSnapshot, CommandError> {
    local_world_request(&state, LocalWorldIntent::Snapshot).await
}

#[cfg(feature = "local-staff-test")]
#[tauri::command]
pub async fn start_local_world(state: State<'_, LauncherState>) -> Result<LocalWorldSnapshot, CommandError> {
    local_world_request(&state, LocalWorldIntent::Start).await
}

#[cfg(feature = "local-staff-test")]
#[tauri::command]
pub async fn retry_local_world(state: State<'_, LauncherState>) -> Result<LocalWorldSnapshot, CommandError> {
    local_world_request(&state, LocalWorldIntent::Retry).await
}

#[cfg(feature = "local-staff-test")]
#[tauri::command]
pub async fn stop_local_world(state: State<'_, LauncherState>) -> Result<LocalWorldSnapshot, CommandError> {
    local_world_request(&state, LocalWorldIntent::Stop).await
}

#[cfg(feature = "local-staff-test")]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStaffProvisioningResult {
    accounts: [&'static str; 2],
}

#[cfg(feature = "local-staff-test")]
fn provision_local_staff_process(
    mut alice_password: String,
    mut bob_password: String,
) -> Result<LocalStaffProvisioningResult, CommandError> {
    let result = (|| {
        if alice_password.len() > 1024 || bob_password.len() > 1024 {
            return Err(CommandError::safe(CommandErrorCode::InputInvalid, "The test passwords are invalid."));
        }
        let executable = std::env::current_exe().map_err(|_| state_unavailable())?;
        let install_root = executable.parent().ok_or_else(state_unavailable)?;
        let node = install_root.join("local-world-runtime/node-v22.23.2-win-x64/node.exe");
        let backend = install_root.join("local-world-runtime/backend");
        let entrypoint = backend.join("scripts/provision-local-staff.mjs");
        if !node.is_file() || !entrypoint.is_file() {
            return Err(state_unavailable());
        }
        let app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).ok_or_else(state_unavailable)?;
        let secrets = crate::local_world::runtime::RuntimeSecretsStore::new(&app_data)
            .and_then(|store| store.load_or_create())
            .map_err(|_| state_unavailable())?;
        let database_url = format!(
            "mysql://veloria_staff:{}@127.0.0.1:33306/veloria_staff_alpha",
            secrets.database_password(),
        );
        let records = [
            serde_json::json!({"characterName":"StaffAlice","password":&alice_password}),
            serde_json::json!({"characterName":"StaffBob","password":&bob_password}),
        ];
        let mut command = Command::new(node);
        command.arg(entrypoint)
            .current_dir(backend)
            .env_clear()
            .env("DATABASE_URL", database_url)
            .env("NODE_ENV", "development")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for inherited in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(inherited) {
                command.env(inherited, value);
            }
        }
        let mut child = command.spawn().map_err(|_| state_unavailable())?;
        {
            let input = child.stdin.as_mut().ok_or_else(state_unavailable)?;
            for record in records {
                serde_json::to_writer(&mut *input, &record).map_err(|_| state_unavailable())?;
                input.write_all(b"\n").map_err(|_| state_unavailable())?;
            }
        }
        let status = child.wait().map_err(|_| state_unavailable())?;
        if !status.success() {
            return Err(CommandError::safe(
                CommandErrorCode::LocalStaffProvisioningFailed,
                "The local test accounts could not be created. They may already be configured.",
            ));
        }
        Ok(LocalStaffProvisioningResult { accounts: ["StaffAlice", "StaffBob"] })
    })();
    alice_password.zeroize();
    bob_password.zeroize();
    result
}

#[cfg(feature = "local-staff-test")]
#[tauri::command]
pub fn provision_local_staff(
    alice_password: String,
    bob_password: String,
) -> Result<LocalStaffProvisioningResult, CommandError> {
    provision_local_staff_process(alice_password, bob_password)
}

#[tauri::command]
pub fn get_launch_gate(
    session_id: String,
    installation_id: String,
    verification_id: String,
    state: State<'_, LauncherState>,
) -> Result<LaunchGateSnapshot, CommandError> {
    state.launch_gate_snapshot(
        parse_id(&session_id)?,
        parse_id(&installation_id)?,
        parse_id(&verification_id)?,
        Utc::now(),
    )
}

#[tauri::command]
pub async fn verify_installation(
    installation_id: String,
    progress: Channel<ProgressEvent>,
    state: State<'_, LauncherState>,
) -> Result<VerificationSummary, CommandError> {
    let installation_id = parse_id(&installation_id)?;
    verify_installation_with_progress(&state, installation_id, |event| {
        send_progress(&progress, event)
    })
    .await
}

pub async fn verify_installation_with_progress(
    state: &LauncherState,
    installation_id: Uuid,
    mut emit: impl FnMut(ProgressEvent) -> Result<(), CommandError>,
) -> Result<VerificationSummary, CommandError> {
    let lease = state.begin_operation(OperationKind::Verify)?;
    let sequencer = ProgressSequencer::new();
    emit(sequencer.next(ProgressStage::Preparing, 0, 1))?;
    let result = async {
        let installation = state.installation_path(installation_id)?;
        let (manifest_bytes, signature_bytes) = load_manifest_payload(state).await?;
        let manifest =
            verify_and_parse_manifest(&manifest_bytes, &signature_bytes, &state.trust, Utc::now())
                .map_err(|_| {
                    CommandError::safe(
                        CommandErrorCode::ManifestRejected,
                        "The signed launcher manifest was rejected.",
                    )
                })?;
        emit(sequencer.next(ProgressStage::Hashing, 0, 1))?;
        let report = verify_managed_assets(&installation, &manifest.assets).map_err(|_| {
            CommandError::safe(
                CommandErrorCode::VerificationFailed,
                "The launcher could not verify the selected installation.",
            )
        })?;
        let readiness =
            evaluate_readiness(state, installation_id, &installation, &manifest, &report)?;
        let created_at = Utc::now();
        let lifetime = Duration::from_secs(30 * 60);
        let verification_id = store_verification(
            state,
            installation_id,
            Some(manifest),
            report.clone(),
            created_at,
            lifetime,
        )?;
        Ok(VerificationSummary {
            operation_id: lease.operation_id().to_string(),
            verification_id: verification_id.to_string(),
            valid_until: created_at
                + chrono::Duration::from_std(lifetime).map_err(|_| state_unavailable())?,
            report,
            readiness,
        })
    }
    .await;

    match result {
        Ok(summary) => {
            emit(sequencer.next(ProgressStage::Complete, 1, 1))?;
            Ok(summary)
        }
        Err(error) => {
            let _ = emit(sequencer.next(ProgressStage::Failed, 1, 1));
            Err(error)
        }
    }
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
        allow_loopback_http: state.trust.allow_loopback_http,
    };
    let client = if state.local_runtime.is_none() {
        Some(build_download_client(&download_policy).map_err(|_| repair_failed())?)
    } else {
        None
    };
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
        if let Some(runtime) = state.local_runtime.as_ref() {
            runtime
                .bundled_release
                .install_asset(&installation, asset)
                .await
                .map_err(|_| repair_failed())?;
        } else {
            repair_asset(
                client.as_ref().ok_or_else(repair_failed)?,
                &download_policy,
                request,
                &asset.download_url,
            )
            .await
            .map_err(|_| repair_failed())?;
        }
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
    let readiness = evaluate_readiness(&state, installation_id, &installation, &manifest, &report)?;
    let created_at = Utc::now();
    let lifetime = Duration::from_secs(30 * 60);
    let new_verification_id = store_verification(
        &state,
        installation_id,
        Some(manifest),
        report.clone(),
        created_at,
        lifetime,
    )?;
    send_progress(
        &progress,
        sequencer.next(ProgressStage::Complete, total, total),
    )?;
    Ok(VerificationSummary {
        operation_id: lease.operation_id().to_string(),
        verification_id: new_verification_id.to_string(),
        valid_until: created_at
            + chrono::Duration::from_std(lifetime).map_err(|_| state_unavailable())?,
        report,
        readiness,
    })
}

#[tauri::command]
pub async fn install_signed_prerequisite(
    installation_id: String,
    component_id: String,
    progress: Channel<ProgressEvent>,
    state: State<'_, LauncherState>,
) -> Result<PrerequisiteSummary, CommandError> {
    let installation_id = parse_id(&installation_id)?;
    if component_id != "skymp-client" {
        return Err(prerequisite_install_failed());
    }
    let lease = state.begin_operation(OperationKind::InstallPrerequisite)?;
    let sequencer = ProgressSequencer::new();
    send_progress(&progress, sequencer.next(ProgressStage::Preparing, 0, 1))?;

    let result = async {
        let installation = state.installation_path(installation_id)?;
        let (manifest_bytes, signature_bytes) = load_manifest_payload(&state).await?;
        let manifest =
            verify_and_parse_manifest(&manifest_bytes, &signature_bytes, &state.trust, Utc::now())
                .map_err(|_| manifest_rejected())?;
        let bundle = bundle_for_component(&manifest.prerequisite_bundles, &component_id)
            .map_err(|_| prerequisite_install_failed())?;
        let policy = DownloadPolicy {
            allowed_hosts: state.trust.allowed_download_hosts.clone(),
            allowed_ports: state.trust.allowed_download_ports.clone(),
            allow_loopback_http: state.trust.allow_loopback_http,
        };
        let client = build_download_client(&policy).map_err(|_| prerequisite_install_failed())?;
        let url = crate::repair::validate_download_url(&bundle.download_url, &policy)
            .map_err(|_| prerequisite_install_failed())?;
        send_progress(
            &progress,
            sequencer.next(ProgressStage::Downloading, 0, bundle.archive_size),
        )?;
        let response = client
            .get(url)
            .send()
            .await
            .map_err(|_| prerequisite_install_failed())?;
        if !response.status().is_success() {
            return Err(prerequisite_install_failed());
        }
        let stream = response.bytes_stream().map(|chunk| {
            chunk
                .map(|bytes| bytes.to_vec())
                .map_err(std::io::Error::other)
        });
        install_package_from_stream(&installation, bundle, stream)
            .await
            .map_err(|_| prerequisite_install_failed())?;
        send_progress(
            &progress,
            sequencer.next(
                ProgressStage::Promoting,
                bundle.archive_size,
                bundle.archive_size,
            ),
        )?;
        inspect_and_store_prerequisites(&state, installation_id)
    }
    .await;

    match result {
        Ok(summary) => {
            send_progress(&progress, sequencer.next(ProgressStage::Complete, 1, 1))?;
            drop(lease);
            Ok(summary)
        }
        Err(error) => {
            let _ = send_progress(&progress, sequencer.next(ProgressStage::Failed, 1, 1));
            Err(error)
        }
    }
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

    let mut local_gate = None;
    if state.local_runtime.is_some() {
        inspect_and_store_prerequisites(&state, installation_id)?;
        let (manifest_bytes, signature_bytes) = load_manifest_payload(&state).await?;
        let current_manifest =
            verify_and_parse_manifest(&manifest_bytes, &signature_bytes, &state.trust, now)
                .map_err(|_| launch_not_allowed())?;
        let release_matches = state
            .current_release_id
            .lock()
            .map_err(|_| state_unavailable())?
            .as_deref()
            == Some(current_manifest.release_id.as_str());
        let snapshot =
            state.launch_gate_snapshot(session_id, installation_id, verification_id, now)?;
        if !release_matches || !snapshot.all_ready() {
            return Err(launch_not_allowed());
        }
        local_gate = Some(snapshot);
    }

    let installation = state.installation_path(installation_id)?;
    let stored = stored_verification(&state, installation_id, verification_id, now)?;
    let manifest = stored.manifest.ok_or_else(launch_not_allowed)?;
    let invalid_component = stored
        .report
        .components
        .iter()
        .any(|component| component.status != IntegrityStatus::Valid);
    let production_not_ready = state.local_runtime.is_none() && {
        let readiness =
            evaluate_production_client_readiness(&installation, &manifest.assets, &stored.report);
        !readiness.skse_ready || !readiness.skymp_ready
    };
    if invalid_component || production_not_ready {
        return Err(launch_not_allowed());
    }

    remove_legacy_handoff(&installation).map_err(|_| launch_failed())?;
    if let Some(gate) = local_gate.as_ref() {
        launch_after_gate(gate, &installation, &DirectGameProcessLauncher)
            .map_err(|_| launch_failed())?;
    } else {
        launch_verified_skse(&installation, &DirectGameProcessLauncher)
            .map_err(|_| launch_failed())?;
    }
    state.awaiting_game_link.store(true, Ordering::SeqCst);
    Ok(LaunchReceipt {
        launched: true,
        awaiting_game_link: true,
    })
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

async fn load_manifest_payload(state: &LauncherState) -> Result<(Vec<u8>, Vec<u8>), CommandError> {
    let Some(runtime) = state.local_runtime.as_ref() else {
        return Ok((
            include_bytes!("../../public/manifest-v2.json").to_vec(),
            include_bytes!("../../public/manifest-v2.sig").to_vec(),
        ));
    };
    let manifest = runtime
        .bundled_release
        .read_manifest()
        .map_err(|_| manifest_rejected())?;
    let signature = runtime
        .bundled_release
        .read_signature()
        .map_err(|_| manifest_rejected())?;
    Ok((manifest, signature))
}

fn evaluate_readiness(
    state: &LauncherState,
    installation_id: Uuid,
    installation: &std::path::Path,
    manifest: &VerifiedManifest,
    report: &VerificationReport,
) -> Result<ClientReadiness, CommandError> {
    if state.local_runtime.is_some() {
        let prerequisite = state
            .prerequisites
            .lock()
            .map_err(|_| state_unavailable())?
            .get(&installation_id)
            .cloned()
            .ok_or_else(launch_not_allowed)?;
        Ok(evaluate_client_readiness(
            &manifest.assets,
            report,
            &prerequisite,
        ))
    } else {
        Ok(evaluate_production_client_readiness(
            installation,
            &manifest.assets,
            report,
        ))
    }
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
    if let Some(release_id) = manifest.as_ref().map(|value| value.release_id.clone()) {
        *state
            .current_release_id
            .lock()
            .map_err(|_| state_unavailable())? = Some(release_id);
    }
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

fn prerequisite_install_failed() -> CommandError {
    CommandError::safe(
        CommandErrorCode::PrerequisiteInstallFailed,
        "The signed prerequisite package could not be installed safely.",
    )
}

fn manifest_rejected() -> CommandError {
    CommandError::safe(
        CommandErrorCode::ManifestRejected,
        "The signed launcher manifest was rejected.",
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
    map_auth_error_code(error.code())
}

fn map_auth_error_code(code: AuthErrorCode) -> CommandError {
    match code {
        AuthErrorCode::Forbidden => CommandError::safe(
            CommandErrorCode::AuthenticationFailed,
            "This account cannot enter the realm yet.",
        ),
        AuthErrorCode::Unauthorized => authentication_failed(),
        AuthErrorCode::ServiceUnavailable => CommandError::safe(
            CommandErrorCode::AuthenticationUnavailable,
            "Local account database is offline. Start the local server stack and try again.",
        ),
        AuthErrorCode::InvalidOrigin
        | AuthErrorCode::InvalidResponse
        | AuthErrorCode::RequestFailed => CommandError::safe(
            CommandErrorCode::AuthenticationFailed,
            "The account service could not complete sign-in.",
        ),
    }
}

#[cfg(test)]
mod authentication_error_tests {
    use super::{map_auth_error_code, CommandErrorCode};
    use crate::auth::AuthErrorCode;

    #[test]
    fn local_database_unavailability_has_a_distinct_safe_message() {
        let error = map_auth_error_code(AuthErrorCode::ServiceUnavailable);

        assert_eq!(error.code, CommandErrorCode::AuthenticationUnavailable);
        assert_eq!(
            error.message,
            "Local account database is offline. Start the local server stack and try again."
        );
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
