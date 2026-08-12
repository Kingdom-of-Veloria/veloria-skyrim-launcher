use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::control::{decode_control_request, LocalWorldControlError};
use super::artifacts::{resources_from_routes, ArtifactServerAdapter};
use super::contracts::{LocalComponentId, LocalWorldIntent, LocalWorldSnapshot};
use super::docker::{DirectDockerCommandRunner, DockerComponentAdapter, DockerStack};
use super::runtime::{RuntimeLayout, RuntimeSecretsStore};
use super::supervisor::{FastifyLocalAdapter, InstalledSkyMpAdapter, LocalComponentAdapter, LocalWorldSupervisor};
use super::xampp::{XamppLayout, XamppMariaDbAdapter};
use crate::local_profile::LocalTestProfile;

#[derive(Debug, Clone)]
pub struct PreparedSkyMpRuntime {
    working_directory: PathBuf,
    entrypoint: PathBuf,
    settings_path: PathBuf,
}

impl PreparedSkyMpRuntime {
    pub fn working_directory(&self) -> PathBuf { self.working_directory.clone() }
    pub fn entrypoint(&self) -> PathBuf { self.entrypoint.clone() }
    pub fn settings_path(&self) -> PathBuf { self.settings_path.clone() }
}

fn copy_runtime_tree(source: &Path, destination: &Path) -> Result<(), LocalWorldControlError> {
    std::fs::create_dir_all(destination).map_err(|_| LocalWorldControlError::Unavailable)?;
    for entry in std::fs::read_dir(source).map_err(|_| LocalWorldControlError::Unavailable)? {
        let entry = entry.map_err(|_| LocalWorldControlError::Unavailable)?;
        let kind = entry.file_type().map_err(|_| LocalWorldControlError::Unavailable)?;
        let target = destination.join(entry.file_name());
        if kind.is_symlink() {
            return Err(LocalWorldControlError::Invalid);
        }
        if kind.is_dir() {
            copy_runtime_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), target).map_err(|_| LocalWorldControlError::Unavailable)?;
        } else {
            return Err(LocalWorldControlError::Invalid);
        }
    }
    Ok(())
}

fn signed_runtime_tree_matches(source: &Path, destination: &Path, relative: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(source) else { return false; };
    for entry in entries {
        let Ok(entry) = entry else { return false; };
        let Ok(kind) = entry.file_type() else { return false; };
        if kind.is_symlink() { return false; }
        let child_relative = relative.join(entry.file_name());
        if child_relative == Path::new("server-settings.json") { continue; }
        let target = destination.join(entry.file_name());
        let Ok(target_metadata) = std::fs::symlink_metadata(&target) else { return false; };
        if target_metadata.file_type().is_symlink() { return false; }
        if kind.is_dir() {
            if !target_metadata.is_dir()
                || !signed_runtime_tree_matches(&entry.path(), &target, &child_relative)
            {
                return false;
            }
        } else if kind.is_file() {
            let files_match = match (std::fs::read(entry.path()), std::fs::read(target)) {
                (Ok(source_bytes), Ok(target_bytes)) => source_bytes == target_bytes,
                _ => false,
            };
            if !target_metadata.is_file() || !files_match {
                return false;
            }
        } else {
            return false;
        }
    }
    true
}

#[doc(hidden)]
pub fn prepare_skymp_runtime(
    signed_source: &Path,
    state_root: &Path,
    skyrim_data: &Path,
) -> Result<PreparedSkyMpRuntime, LocalWorldControlError> {
    let source = std::fs::canonicalize(signed_source).map_err(|_| LocalWorldControlError::Unavailable)?;
    let data = std::fs::canonicalize(skyrim_data).map_err(|_| LocalWorldControlError::Unavailable)?;
    if !source.is_dir() || !data.is_dir() {
        return Err(LocalWorldControlError::Invalid);
    }
    for master in ["Skyrim.esm", "Update.esm", "Dawnguard.esm", "HearthFires.esm", "Dragonborn.esm"] {
        if !data.join(master).is_file() {
            return Err(LocalWorldControlError::Invalid);
        }
    }

    let settings = serde_json::json!({
        "port": 7777,
        "maxPlayers": 8,
        "name": "Kingdoms of Veloria Local Staff Test",
        "gamemodePath": "./VeloriaBridgeServer.js",
        "loadOrder": [],
        "dataDir": data.to_string_lossy(),
        "offlineMode": true
    });
    std::fs::create_dir_all(state_root).map_err(|_| LocalWorldControlError::Unavailable)?;
    let destination = state_root.join("skymp-runtime");
    let entrypoint = destination.join("dist_back/skymp5-server.js");
    let settings_path = destination.join("server-settings.json");
    let existing_settings = std::fs::read(&settings_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    if destination.is_dir()
        && signed_runtime_tree_matches(&source, &destination, Path::new(""))
        && existing_settings.as_ref() == Some(&settings)
        && entrypoint.is_file()
        && destination.join("VeloriaBridgeServer.js").is_file()
    {
        return Ok(PreparedSkyMpRuntime { working_directory: destination, entrypoint, settings_path });
    }

    let temporary = state_root.join(format!(".skymp-runtime-{}.tmp", uuid::Uuid::new_v4()));
    copy_runtime_tree(&source, &temporary)?;
    std::fs::write(
        temporary.join("server-settings.json"),
        serde_json::to_vec(&settings).map_err(|_| LocalWorldControlError::Invalid)?,
    ).map_err(|_| LocalWorldControlError::Unavailable)?;
    if destination.exists() {
        std::fs::remove_dir_all(&destination).map_err(|_| LocalWorldControlError::Unavailable)?;
    }
    std::fs::rename(&temporary, &destination).map_err(|_| LocalWorldControlError::Unavailable)?;
    let entrypoint = destination.join("dist_back/skymp5-server.js");
    let settings_path = destination.join("server-settings.json");
    if !entrypoint.is_file() || !destination.join("VeloriaBridgeServer.js").is_file() {
        return Err(LocalWorldControlError::Invalid);
    }
    Ok(PreparedSkyMpRuntime { working_directory: destination, entrypoint, settings_path })
}

#[derive(Debug, Clone)]
pub struct InstalledHostLayout {
    runtime_root: PathBuf,
    release_root: PathBuf,
    app_data_root: PathBuf,
}

impl InstalledHostLayout {
    pub fn from_roots(install_root: &Path, app_data_root: &Path) -> Result<Self, LocalWorldControlError> {
        let runtime_root = install_root.join("local-world-runtime");
        let release_root = install_root.join("local-release");
        let required = [
            runtime_root.join("backend/dist/local-staff/server.js"),
            runtime_root.join("backend/scripts/run-migrations.mjs"),
            runtime_root.join("backend/scripts/seed-local-canary.mjs"),
            runtime_root.join("backend/scripts/provision-local-bridge.mjs"),
            runtime_root.join("backend/scripts/provision-local-staff.mjs"),
            runtime_root.join("backend/src/local-staff/local-canary.sql"),
            runtime_root.join("backend/src/db/migrations/001_unified_accounts.sql"),
            runtime_root.join("skymp/dist_back/skymp5-server.js"),
            runtime_root.join("skymp/VeloriaBridgeServer.js"),
            runtime_root.join("skymp/server-settings.json"),
            runtime_root.join("node-v22.23.2-win-x64/node.exe"),
            runtime_root.join("compose.yaml"),
            runtime_root.join("local-world-runtime-inventory.json"),
            release_root.join("manifest-v2.json"),
            release_root.join("manifest-v2.sig"),
        ];
        if required.iter().any(|path| !path.is_file()) {
            return Err(LocalWorldControlError::Unavailable);
        }
        Ok(Self { runtime_root, release_root, app_data_root: app_data_root.to_owned() })
    }

    pub fn runtime_root(&self) -> PathBuf { self.runtime_root.clone() }
    pub fn release_root(&self) -> PathBuf { self.release_root.clone() }
    pub fn app_data_root(&self) -> PathBuf { self.app_data_root.clone() }
    pub fn backend_entrypoint(&self) -> PathBuf { self.runtime_root.join("backend/dist/local-staff/server.js") }
    pub fn skymp_entrypoint(&self) -> PathBuf { self.runtime_root.join("skymp/dist_back/skymp5-server.js") }
}

#[cfg(windows)]
fn current_user_local_app_data() -> Result<PathBuf, LocalWorldControlError> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{SHGetKnownFolderPath, FOLDERID_LocalAppData, KF_FLAG_DEFAULT};
    let mut raw = ptr::null_mut();
    let status = unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_DEFAULT as u32, ptr::null_mut(), &mut raw) };
    if status != 0 || raw.is_null() { return Err(LocalWorldControlError::Unavailable); }
    let mut length = 0usize;
    unsafe { while *raw.add(length) != 0 { length += 1; } }
    let path = PathBuf::from(OsString::from_wide(unsafe { std::slice::from_raw_parts(raw, length) }));
    unsafe { CoTaskMemFree(raw.cast()); }
    Ok(path)
}

#[cfg(not(windows))]
fn current_user_local_app_data() -> Result<PathBuf, LocalWorldControlError> {
    Err(LocalWorldControlError::Unavailable)
}

pub async fn run_installed() -> Result<(), LocalWorldControlError> {
    let executable = std::env::current_exe().map_err(|_| LocalWorldControlError::Unavailable)?;
    let install_root = executable.parent().ok_or(LocalWorldControlError::Unavailable)?;
    let app_data = current_user_local_app_data()?;
    let saved: serde_json::Value = serde_json::from_slice(
        &std::fs::read(app_data.join("Kingdoms of Veloria Launcher/local-state.json"))
            .map_err(|_| LocalWorldControlError::Unavailable)?,
    )
    .map_err(|_| LocalWorldControlError::Invalid)?;
    let game_root = saved
        .get("gameRoot")
        .and_then(serde_json::Value::as_str)
        .ok_or(LocalWorldControlError::Invalid)?;
    let supervisor = build_installed_supervisor(
        install_root,
        &app_data,
        &Path::new(game_root).join("Data"),
    )?;
    let secrets = RuntimeSecretsStore::new(&app_data)
        .map_err(|_| LocalWorldControlError::Unavailable)?
        .load_or_create()
        .map_err(|_| LocalWorldControlError::Invalid)?;
    serve(supervisor, Arc::new(secrets.instance_nonce().to_owned())).await
}

pub fn build_installed_supervisor(
    install_root: &Path,
    app_data: &Path,
    skyrim_data: &Path,
) -> Result<Arc<LocalWorldSupervisor>, LocalWorldControlError> {
    let installed = InstalledHostLayout::from_roots(install_root, &app_data).map_err(|error| {
        eprintln!("local_world_installed_layout_unavailable");
        error
    })?;
    let runtime = RuntimeLayout::from_signed_inventory(&installed.runtime_root, &app_data)
        .map_err(|_| LocalWorldControlError::Invalid)?;
    let profile = LocalTestProfile::embedded(chrono::Utc::now())
        .map_err(|_| LocalWorldControlError::Invalid)?;
    let secrets_store = RuntimeSecretsStore::new(&app_data).map_err(|_| {
        eprintln!("local_world_secret_store_unavailable");
        LocalWorldControlError::Unavailable
    })?;
    let secrets = secrets_store.load_or_create().map_err(|_| LocalWorldControlError::Invalid)?;
    let environment_file = secrets_store.write_environment(&secrets).map_err(|_| LocalWorldControlError::Invalid)?;
    let state_root = runtime.state_root().to_owned();
    let secret_root = state_root.join("secrets");
    let log_root = state_root.join("logs");
    std::fs::create_dir_all(&secret_root).map_err(|_| LocalWorldControlError::Unavailable)?;
    std::fs::create_dir_all(&log_root).map_err(|_| LocalWorldControlError::Unavailable)?;

    let docker = Arc::new(DockerStack::new(
        PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\docker.exe"),
        runtime.compose_path().to_owned(), environment_file, secrets.instance_id(),
        Arc::new(DirectDockerCommandRunner),
    ).map_err(|_| {
        eprintln!("local_world_docker_contract_unavailable");
        LocalWorldControlError::Unavailable
    })?);

    let database_url = format!(
        "mysql://veloria_staff:{}@127.0.0.1:3306/veloria_staff_alpha",
        secrets.database_password(),
    );
    let server_keys = secret_root.join("server-keys.json");
    let channel_keys = secret_root.join("channel-keys.json");
    let operator_keys = secret_root.join("operator-keys.json");
    let backend_environment = BTreeMap::from([
        ("VELORIA_LOCAL_MODE".to_owned(), "local_staff_test".to_owned()),
        ("VELORIA_LOCAL_API_ORIGIN".to_owned(), "http://127.0.0.1:33080".to_owned()),
        ("VELORIA_LOCAL_DATABASE_URL".to_owned(), database_url),
        ("VELORIA_LOCAL_REDIS_URL".to_owned(), "redis://127.0.0.1:36379".to_owned()),
        ("VELORIA_LOCAL_STATE_ROOT".to_owned(), state_root.to_string_lossy().into_owned()),
        ("VELORIA_LOCAL_SERVER_ID".to_owned(), "018f0000-0000-7000-8000-000000000001".to_owned()),
        ("VELORIA_LOCAL_AUDIENCE".to_owned(), "skymp:development:veloria-one".to_owned()),
        ("VELORIA_LOCAL_SERVER_KEYS_FILE".to_owned(), server_keys.to_string_lossy().into_owned()),
        ("VELORIA_LOCAL_CHANNEL_KEYS_FILE".to_owned(), channel_keys.to_string_lossy().into_owned()),
        ("VELORIA_LOCAL_OPERATOR_KEYS_FILE".to_owned(), operator_keys.to_string_lossy().into_owned()),
        ("VELORIA_LOCAL_INSTANCE_ID".to_owned(), secrets.instance_id()),
        ("VELORIA_LOCAL_INSTANCE_NONCE".to_owned(), secrets.instance_nonce().to_owned()),
    ]);
    let node = installed.runtime_root.join("node-v22.23.2-win-x64/node.exe");
    let backend = installed.runtime_root.join("backend");
    let skymp = installed.runtime_root.join("skymp");
    let prepared_skymp = prepare_skymp_runtime(&skymp, &state_root, skyrim_data)?;
    let artifact_resources = resources_from_routes(&installed.release_root, profile.artifact_routes())
        .map_err(|_| LocalWorldControlError::Invalid)?;
    let adapters: Vec<Arc<dyn LocalComponentAdapter>> = vec![
        Arc::new(XamppMariaDbAdapter::new(
            XamppLayout::from_root(Path::new(r"C:\xampp")).map_err(|_| {
                eprintln!("local_world_xampp_unavailable");
                LocalWorldControlError::Unavailable
            })?,
            secrets.database_password().to_owned(),
        ).map_err(|_| LocalWorldControlError::Invalid)?),
        Arc::new(DockerComponentAdapter::new(docker, LocalComponentId::Redis)
            .map_err(|_| LocalWorldControlError::Invalid)?),
        Arc::new(FastifyLocalAdapter::new_installed(
            node.clone(), installed.backend_entrypoint(), backend.join("scripts/run-migrations.mjs"),
            backend.join("scripts/seed-local-canary.mjs"),
            backend.join("scripts/provision-local-bridge.mjs"), backend.clone(),
            secrets.instance_nonce().to_owned(), backend_environment, log_root.clone(),
        ).map_err(|_| LocalWorldControlError::Invalid)?),
        Arc::new(ArtifactServerAdapter::new(artifact_resources, secrets.instance_nonce().to_owned())
            .map_err(|_| LocalWorldControlError::Invalid)?),
        Arc::new(InstalledSkyMpAdapter::new(
            node, prepared_skymp.entrypoint(), prepared_skymp.settings_path(), prepared_skymp.working_directory(),
            server_keys, state_root.clone(), "018f0000-0000-7000-8000-000000000001".to_owned(),
            secrets.instance_nonce().to_owned(), log_root,
        ).map_err(|_| LocalWorldControlError::Invalid)?),
    ];
    Ok(Arc::new(LocalWorldSupervisor::new(adapters, Duration::from_secs(45))
        .map_err(|_| LocalWorldControlError::Invalid)?))
}

pub async fn dispatch_intent(
    supervisor: &LocalWorldSupervisor,
    intent: LocalWorldIntent,
) -> Result<LocalWorldSnapshot, LocalWorldControlError> {
    let snapshot = match intent {
        LocalWorldIntent::Snapshot => supervisor.snapshot().await,
        LocalWorldIntent::Start => supervisor.start().await,
        LocalWorldIntent::Retry => supervisor.retry().await,
        LocalWorldIntent::Stop => supervisor.stop().await,
    };
    snapshot.map_err(|_| LocalWorldControlError::Unavailable)
}

#[doc(hidden)]
pub fn should_retry_control_server(
    error: LocalWorldControlError,
    stop_requested: bool,
) -> bool {
    !stop_requested && error == LocalWorldControlError::Unavailable
}

#[cfg(windows)]
pub async fn serve(
    supervisor: Arc<LocalWorldSupervisor>,
    instance_nonce: Arc<String>,
) -> Result<(), LocalWorldControlError> {
    use super::control::windows_pipe;

    let stop_requested = Arc::new(AtomicBool::new(false));
    loop {
        let supervisor = supervisor.clone();
        let nonce = instance_nonce.clone();
        let stop = stop_requested.clone();
        let result = windows_pipe::serve_one(move |frame| async move {
            let request = decode_control_request(&frame, &nonce)?;
            let snapshot = dispatch_intent(&supervisor, request.intent).await?;
            if request.intent == LocalWorldIntent::Stop {
                stop.store(true, Ordering::SeqCst);
            }
            serde_json::to_vec(&snapshot).map_err(|_| LocalWorldControlError::Invalid)
        })
        .await;
        if let Err(error) = result {
            eprintln!("local_world_control_cycle_failed:{error}");
        }
        if stop_requested.load(Ordering::SeqCst) {
            return result.or(Ok(()));
        }
        if let Err(error) = result {
            if should_retry_control_server(error, false) {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
            return Err(error);
        }
    }
}
