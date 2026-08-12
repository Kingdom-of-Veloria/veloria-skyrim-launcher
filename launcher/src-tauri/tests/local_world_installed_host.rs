use tempfile::tempdir;
use veloria_launcher_lib::local_world::control::LocalWorldControlError;
use veloria_launcher_lib::local_world::host::{
    prepare_skymp_runtime, should_retry_control_server, InstalledHostLayout,
};

#[test]
fn control_server_survives_a_disconnected_launcher_client() {
    assert!(should_retry_control_server(
        LocalWorldControlError::Unavailable,
        false,
    ));
    assert!(!should_retry_control_server(
        LocalWorldControlError::Unavailable,
        true,
    ));
    assert!(!should_retry_control_server(
        LocalWorldControlError::Invalid,
        false,
    ));
    assert!(!should_retry_control_server(
        LocalWorldControlError::Unauthorized,
        false,
    ));
}

#[test]
fn prepares_a_private_skymp_runtime_bound_to_the_selected_skyrim_data() {
    let install = tempdir().unwrap();
    let state = tempdir().unwrap();
    let game = tempdir().unwrap();
    let source = install.path().join("skymp");
    std::fs::create_dir_all(source.join("dist_back")).unwrap();
    std::fs::create_dir_all(game.path().join("Data")).unwrap();
    for (relative, bytes) in [
        ("dist_back/skymp5-server.js", b"server".as_slice()),
        ("VeloriaBridgeServer.js", b"bridge".as_slice()),
        ("scam_native.node", b"native".as_slice()),
    ] {
        let destination = source.join(relative);
        std::fs::create_dir_all(destination.parent().unwrap()).unwrap();
        std::fs::write(destination, bytes).unwrap();
    }
    for master in ["Skyrim.esm", "Update.esm", "Dawnguard.esm", "HearthFires.esm", "Dragonborn.esm"] {
        std::fs::write(game.path().join("Data").join(master), b"master").unwrap();
    }

    let prepared = prepare_skymp_runtime(&source, state.path(), &game.path().join("Data")).unwrap();
    assert!(prepared.entrypoint().is_file());
    assert_eq!(prepared.working_directory(), state.path().join("skymp-runtime"));
    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(prepared.settings_path()).unwrap(),
    ).unwrap();
    assert_eq!(
        settings["dataDir"],
        std::fs::canonicalize(game.path().join("Data")).unwrap().to_string_lossy().as_ref(),
    );
    assert_eq!(settings["port"], 7777);
    assert_eq!(settings["offlineMode"], true);

    let live_world = prepared.working_directory().join("world");
    std::fs::write(&live_world, b"live-world-state").unwrap();
    let prepared_again = prepare_skymp_runtime(
        &source,
        state.path(),
        &game.path().join("Data"),
    ).unwrap();
    assert_eq!(prepared_again.working_directory(), prepared.working_directory());
    assert_eq!(std::fs::read(live_world).unwrap(), b"live-world-state");

    std::fs::remove_file(game.path().join("Data/Skyrim.esm")).unwrap();
    assert!(prepare_skymp_runtime(&source, state.path(), &game.path().join("Data")).is_err());
}

#[test]
fn installed_host_resolves_only_fixed_packaged_runtime_paths() {
    let install = tempdir().unwrap();
    let app_data = tempdir().unwrap();
    let runtime = install.path().join("local-world-runtime");
    let release = install.path().join("local-release");
    std::fs::create_dir_all(runtime.join("backend/dist/local-staff")).unwrap();
    std::fs::create_dir_all(runtime.join("backend/scripts")).unwrap();
    std::fs::create_dir_all(runtime.join("backend/src/db/migrations")).unwrap();
    std::fs::create_dir_all(runtime.join("backend/src/local-staff")).unwrap();
    std::fs::create_dir_all(runtime.join("skymp/dist_back")).unwrap();
    std::fs::create_dir_all(runtime.join("node-v22.23.2-win-x64")).unwrap();
    std::fs::create_dir_all(&release).unwrap();
    for path in [
        runtime.join("backend/dist/local-staff/server.js"),
        runtime.join("backend/scripts/run-migrations.mjs"),
        runtime.join("backend/scripts/seed-local-canary.mjs"),
        runtime.join("backend/scripts/provision-local-bridge.mjs"),
        runtime.join("backend/scripts/provision-local-staff.mjs"),
        runtime.join("backend/src/local-staff/local-canary.sql"),
        runtime.join("backend/src/db/migrations/001_unified_accounts.sql"),
        runtime.join("skymp/dist_back/skymp5-server.js"),
        runtime.join("skymp/VeloriaBridgeServer.js"),
        runtime.join("skymp/server-settings.json"),
        runtime.join("node-v22.23.2-win-x64/node.exe"),
        runtime.join("compose.yaml"),
        runtime.join("local-world-runtime-inventory.json"),
        release.join("manifest-v2.json"),
        release.join("manifest-v2.sig"),
    ] {
        std::fs::write(path, b"fixture").unwrap();
    }

    let layout = InstalledHostLayout::from_roots(install.path(), app_data.path()).unwrap();
    assert_eq!(layout.runtime_root(), runtime);
    assert_eq!(layout.release_root(), release);
    assert_eq!(layout.backend_entrypoint(), runtime.join("backend/dist/local-staff/server.js"));
    assert_eq!(layout.skymp_entrypoint(), runtime.join("skymp/dist_back/skymp5-server.js"));

    std::fs::remove_file(runtime.join("backend/scripts/run-migrations.mjs")).unwrap();
    assert!(InstalledHostLayout::from_roots(install.path(), app_data.path()).is_err());
}
