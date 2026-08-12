use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use veloria_launcher_lib::local_world::docker::{
    docker_process_creation_flags, is_supported_docker_product_version, DockerCommandOutput, DockerCommandRunner,
    DockerProbeState, DockerStack,
};

#[cfg(windows)]
#[test]
fn docker_health_checks_never_create_visible_console_windows() {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    assert_ne!(docker_process_creation_flags() & CREATE_NO_WINDOW, 0);
}

#[test]
fn accepts_the_verified_docker_29_7_maintenance_line_only() {
    assert!(is_supported_docker_product_version("29.7.2"));
    assert!(is_supported_docker_product_version("29.7.9"));
    assert!(!is_supported_docker_product_version("29.8.0"));
    assert!(!is_supported_docker_product_version("129.7.2"));
}

#[derive(Default)]
struct FakeRunner {
    calls: Mutex<Vec<Vec<String>>>,
    output: Mutex<DockerCommandOutput>,
}

#[async_trait]
impl DockerCommandRunner for FakeRunner {
    async fn run(&self, _executable: &std::path::Path, args: &[String]) -> DockerCommandOutput {
        self.calls.lock().unwrap().push(args.to_vec());
        self.output.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn uses_only_fixed_compose_project_start_and_non_destructive_stop_arguments() {
    let runner = Arc::new(FakeRunner::default());
    let stack = DockerStack::new_for_test(
        PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\docker.exe"),
        PathBuf::from(r"C:\Veloria\compose.yaml"),
        PathBuf::from(r"C:\Veloria\runtime.env"),
        "0123456789abcdef0123456789abcdef".into(),
        runner.clone(),
    )
    .unwrap();
    stack.start().await.unwrap();
    stack.stop().await.unwrap();
    let calls = runner.calls.lock().unwrap();
    assert_eq!(calls[0].last().unwrap(), "redis");
    assert!(calls[0].ends_with(&[
        "up".into(),
        "-d".into(),
        "--wait".into(),
        "mariadb".into(),
        "redis".into()
    ]));
    assert!(calls[1].ends_with(&["stop".into(), "redis".into(), "mariadb".into()]));
    assert!(!calls
        .iter()
        .flatten()
        .any(|arg| arg == "down" || arg == "-v"));
}

#[tokio::test]
async fn refuses_to_adopt_listeners_without_exact_project_and_health_identity() {
    let runner = Arc::new(FakeRunner::default());
    *runner.output.lock().unwrap() = DockerCommandOutput {
        success: true,
        stdout: r#"[{"Project":"someone-else","Service":"mariadb","Health":"healthy"}]"#.into(),
    };
    let stack = DockerStack::new_for_test(
        PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\docker.exe"),
        PathBuf::from(r"C:\Veloria\compose.yaml"),
        PathBuf::from(r"C:\Veloria\runtime.env"),
        "0123456789abcdef0123456789abcdef".into(),
        runner,
    )
    .unwrap();
    assert_eq!(stack.probe().await, DockerProbeState::NeedsAttention);
}

#[tokio::test]
async fn adopts_only_the_exact_healthy_labeled_pair() {
    let runner = Arc::new(FakeRunner::default());
    *runner.output.lock().unwrap() = DockerCommandOutput {
        success: true,
        stdout: r#"[{"Project":"veloria-staff-alpha","Service":"mariadb","Health":"healthy","Labels":"com.kingdomsofveloria.instance=0123456789abcdef0123456789abcdef"},{"Project":"veloria-staff-alpha","Service":"redis","Health":"healthy","Labels":"com.kingdomsofveloria.instance=0123456789abcdef0123456789abcdef"}]"#.into(),
    };
    let stack = DockerStack::new_for_test(
        PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\docker.exe"),
        PathBuf::from(r"C:\Veloria\compose.yaml"),
        PathBuf::from(r"C:\Veloria\runtime.env"),
        "0123456789abcdef0123456789abcdef".into(),
        runner,
    )
    .unwrap();
    assert_eq!(stack.probe().await, DockerProbeState::Ready);
}

#[test]
fn production_constructor_rejects_an_untrusted_or_missing_docker_binary() {
    let runner = Arc::new(FakeRunner::default());
    assert!(DockerStack::new(
        PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\missing.exe"),
        PathBuf::from(r"C:\Veloria\compose.yaml"),
        PathBuf::from(r"C:\Veloria\runtime.env"),
        "0123456789abcdef0123456789abcdef".into(),
        runner,
    )
    .is_err());
}
