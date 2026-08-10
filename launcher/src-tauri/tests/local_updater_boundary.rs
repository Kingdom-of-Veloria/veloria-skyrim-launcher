#[cfg(feature = "local-staff-test")]
#[test]
fn local_staff_test_does_not_initialize_the_tauri_self_updater() {
    assert!(!veloria_launcher_lib::self_updater_enabled());
}

#[cfg(not(feature = "local-staff-test"))]
#[test]
fn normal_build_keeps_the_tauri_self_updater_available() {
    assert!(veloria_launcher_lib::self_updater_enabled());
}
