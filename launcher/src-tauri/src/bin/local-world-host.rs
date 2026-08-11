#[cfg(feature = "local-staff-test")]
fn main() {
    // The installed runtime composition is supplied by the signed runtime layer.
    // Until it has been provisioned, the sidecar must fail closed without accepting input.
    veloria_launcher_lib::local_world::host::fail_closed_until_runtime_is_provisioned()
}

#[cfg(not(feature = "local-staff-test"))]
fn main() {
    std::process::exit(78)
}
