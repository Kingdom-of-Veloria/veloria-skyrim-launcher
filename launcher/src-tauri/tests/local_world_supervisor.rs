use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use veloria_launcher_lib::local_world::contracts::{
    LocalComponentId, LocalComponentState, LocalWorldState,
};
use veloria_launcher_lib::local_world::process::OwnedProcess;
use veloria_launcher_lib::local_world::supervisor::{
    FastifyLocalAdapter, LocalComponentAdapter, LocalWorldError, LocalWorldSupervisor, ProbeResult,
};

struct FakeAdapter {
    id: LocalComponentId,
    events: Arc<Mutex<Vec<String>>>,
    fail_start: bool,
}

#[async_trait]
impl LocalComponentAdapter for FakeAdapter {
    fn component_id(&self) -> LocalComponentId {
        self.id
    }

    async fn probe(&self) -> ProbeResult {
        ProbeResult::stopped()
    }

    async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
        self.events
            .lock()
            .unwrap()
            .push(format!("start:{}", self.id.public_label()));
        if self.fail_start {
            return Err(LocalWorldError::StartFailed);
        }
        Ok(OwnedProcess::for_test(self.id.public_label()))
    }

    async fn stop(&self, _process: OwnedProcess) -> Result<(), LocalWorldError> {
        self.events
            .lock()
            .unwrap()
            .push(format!("stop:{}", self.id.public_label()));
        Ok(())
    }
}

fn supervisor(
    events: Arc<Mutex<Vec<String>>>,
    failing: Option<LocalComponentId>,
) -> LocalWorldSupervisor {
    let adapters = LocalComponentId::ORDER
        .map(|id| {
            Arc::new(FakeAdapter {
                id,
                events: events.clone(),
                fail_start: failing == Some(id),
            }) as Arc<dyn LocalComponentAdapter>
        })
        .to_vec();
    LocalWorldSupervisor::new(adapters, Duration::from_secs(1)).unwrap()
}

#[tokio::test]
async fn starts_in_dependency_order_coalesces_duplicates_and_stops_in_reverse() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let world = Arc::new(supervisor(events.clone(), None));
    let (first, second) = tokio::join!(world.start(), world.start());
    assert_eq!(first.unwrap().state, LocalWorldState::Ready);
    assert_eq!(second.unwrap().state, LocalWorldState::Ready);
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.starts_with("start:"))
            .count(),
        5
    );

    assert_eq!(world.stop().await.unwrap().state, LocalWorldState::Stopped);
    assert_eq!(
        &events.lock().unwrap()[5..],
        &[
            "stop:SkyMP Server",
            "stop:Artifact Server",
            "stop:Fastify Backend",
            "stop:Redis",
            "stop:MariaDB",
        ]
    );
}

#[tokio::test]
async fn failed_boundary_is_absolute_and_retryable_without_starting_dependents() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let world = supervisor(events.clone(), Some(LocalComponentId::Fastify));
    let snapshot = world.start().await.unwrap();
    assert_eq!(snapshot.state, LocalWorldState::NeedsAttention);
    assert_eq!(
        snapshot.components[2].state,
        LocalComponentState::NeedsAttention
    );
    assert_eq!(snapshot.components[3].state, LocalComponentState::Stopped);
    assert_eq!(snapshot.components[4].state, LocalComponentState::Stopped);
    assert_eq!(
        world.retry().await.unwrap().state,
        LocalWorldState::NeedsAttention
    );
}

#[tokio::test]
async fn timeout_fails_closed_instead_of_hanging_the_supervisor() {
    struct Slow;
    #[async_trait]
    impl LocalComponentAdapter for Slow {
        fn component_id(&self) -> LocalComponentId {
            LocalComponentId::MariaDb
        }
        async fn probe(&self) -> ProbeResult {
            ProbeResult::stopped()
        }
        async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Ok(OwnedProcess::for_test("slow"))
        }
        async fn stop(&self, _: OwnedProcess) -> Result<(), LocalWorldError> {
            Ok(())
        }
    }
    let events = Arc::new(Mutex::new(Vec::new()));
    let mut adapters: Vec<Arc<dyn LocalComponentAdapter>> = vec![Arc::new(Slow)];
    adapters.extend(LocalComponentId::ORDER[1..].iter().copied().map(|id| {
        Arc::new(FakeAdapter {
            id,
            events: events.clone(),
            fail_start: false,
        }) as Arc<dyn LocalComponentAdapter>
    }));
    let world = LocalWorldSupervisor::new(adapters, Duration::from_millis(10)).unwrap();
    let snapshot = world.start().await.unwrap();
    assert_eq!(snapshot.state, LocalWorldState::NeedsAttention);
}

#[test]
fn process_ownership_is_private_and_shell_launchers_are_rejected() {
    for unsafe_name in ["run.cmd", "run.bat", "run.ps1"] {
        assert!(
            veloria_launcher_lib::local_world::process::validate_direct_executable(unsafe_name)
                .is_err()
        );
    }
    let debug = format!("{:?}", OwnedProcess::for_test("sensitive-marker"));
    assert!(!debug.contains("sensitive-marker"));
}

#[cfg(windows)]
#[test]
fn detached_child_survives_the_parent_handle_being_closed() {
    use std::path::Path;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE: u32 = 259;

    let process = veloria_launcher_lib::local_world::process::spawn_detached(
        Path::new(r"C:\Windows\System32\ping.exe"),
        &["127.0.0.1".to_owned(), "-n".to_owned(), "3".to_owned()],
        "launcher-close-test".to_owned(),
    )
    .unwrap();
    let pid = process.pid();
    drop(process);
    std::thread::sleep(Duration::from_millis(50));
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        assert!(!handle.is_null());
        let mut exit_code = 0_u32;
        assert_ne!(GetExitCodeProcess(handle, &mut exit_code), 0);
        assert_eq!(exit_code, STILL_ACTIVE);
        CloseHandle(handle);
    }
}

#[test]
fn detached_host_entrypoint_accepts_no_cli_or_environment_configuration() {
    let source = include_str!("../src/bin/local-world-host.rs");
    assert!(!source.contains("std::env::args"));
    assert!(!source.contains("std::env::var"));
    assert!(!source.contains("powershell"));
    assert!(!source.contains("cmd.exe"));
    assert!(source.contains("run_installed"));
    assert!(!source.contains("fail_closed_until_runtime_is_provisioned"));
}

#[test]
fn fastify_adapter_accepts_only_the_pinned_node_and_fixed_packaged_entrypoint() {
    let nonce = "abcdefghijklmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUV0123456789_-".to_owned();
    let root = std::path::PathBuf::from(r"C:\Veloria\backend");
    assert!(FastifyLocalAdapter::new(
        std::path::PathBuf::from(r"C:\Veloria\node-v22.23.2-win-x64\node.exe"),
        root.join(r"dist\local-staff\server.js"),
        root.join(r"scripts\provision-local-bridge.mjs"),
        root.clone(),
        nonce.clone(),
    )
    .is_ok());
    assert!(FastifyLocalAdapter::new(
        std::path::PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
        root.join(r"dist\local-staff\server.js"),
        root.join(r"scripts\provision-local-bridge.mjs"),
        root.clone(),
        nonce.clone(),
    )
    .is_err());
    assert!(FastifyLocalAdapter::new(
        std::path::PathBuf::from(r"C:\Veloria\node-v22.23.2-win-x64\node.exe"),
        std::path::PathBuf::from(r"C:\Temp\server.js"),
        root.join(r"scripts\provision-local-bridge.mjs"),
        root,
        nonce,
    )
    .is_err());
}

#[tokio::test]
async fn adopts_matching_ready_components_and_detects_an_unexpected_exit() {
    struct Adoptable {
        id: LocalComponentId,
        alive: Arc<AtomicBool>,
    }
    #[async_trait]
    impl LocalComponentAdapter for Adoptable {
        fn component_id(&self) -> LocalComponentId {
            self.id
        }
        async fn probe(&self) -> ProbeResult {
            if self.alive.load(Ordering::SeqCst) {
                ProbeResult::ready()
            } else {
                ProbeResult::stopped()
            }
        }
        async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
            Ok(OwnedProcess::for_test(self.id.public_label()))
        }
        async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
            panic!("an already-ready component must be adopted")
        }
        async fn stop(&self, _: OwnedProcess) -> Result<(), LocalWorldError> {
            Ok(())
        }
    }
    let alive = Arc::new(AtomicBool::new(true));
    let adapters = LocalComponentId::ORDER
        .map(|id| {
            Arc::new(Adoptable {
                id,
                alive: alive.clone(),
            }) as Arc<dyn LocalComponentAdapter>
        })
        .to_vec();
    let world = LocalWorldSupervisor::new(adapters, Duration::from_secs(1)).unwrap();
    assert_eq!(world.start().await.unwrap().state, LocalWorldState::Ready);

    alive.store(false, Ordering::SeqCst);
    assert_eq!(
        world.snapshot().await.unwrap().state,
        LocalWorldState::NeedsAttention
    );
}
