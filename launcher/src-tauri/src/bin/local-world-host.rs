#[cfg(feature = "local-staff-test")]
#[tokio::main]
async fn main() {
    if veloria_launcher_lib::local_world::host::run_installed().await.is_err() {
        std::process::exit(78)
    }
}

#[cfg(not(feature = "local-staff-test"))]
fn main() {
    std::process::exit(78)
}
