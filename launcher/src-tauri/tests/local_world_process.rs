#![cfg(feature = "local-staff-test")]

#[cfg(windows)]
#[test]
fn resolves_the_exact_process_that_owns_a_loopback_listener() {
    use std::net::TcpListener;
    use std::time::{Duration, Instant};
    use veloria_launcher_lib::local_world::process::loopback_tcp_listener_pid;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let deadline = Instant::now() + Duration::from_secs(2);
    let observed = loop {
        if let Some(pid) = loopback_tcp_listener_pid(port) {
            break pid;
        }
        assert!(Instant::now() < deadline, "listener owner was not observed");
        std::thread::sleep(Duration::from_millis(20));
    };

    assert_eq!(observed, std::process::id());
}
