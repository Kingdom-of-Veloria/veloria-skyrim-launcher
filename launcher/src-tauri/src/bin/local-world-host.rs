#[cfg(feature = "local-staff-test")]
#[tokio::main]
async fn main() {
    if let Err(error) = veloria_launcher_lib::local_world::host::run_installed().await {
        eprintln!("local_world_host_failed:{error}");
        std::process::exit(78)
    }
}

#[cfg(not(feature = "local-staff-test"))]
fn main() {
    std::process::exit(78)
}
