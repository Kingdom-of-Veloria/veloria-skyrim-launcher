use tempfile::tempdir;
use veloria_launcher_lib::local_world::host::InstalledHostLayout;

#[test]
fn installed_host_resolves_only_fixed_packaged_runtime_paths() {
    let install = tempdir().unwrap();
    let app_data = tempdir().unwrap();
    let runtime = install.path().join("local-world-runtime");
    let release = install.path().join("local-release");
    std::fs::create_dir_all(runtime.join("backend/dist/local-staff")).unwrap();
    std::fs::create_dir_all(runtime.join("backend/scripts")).unwrap();
    std::fs::create_dir_all(runtime.join("backend/src/db/migrations")).unwrap();
    std::fs::create_dir_all(runtime.join("skymp/dist_back")).unwrap();
    std::fs::create_dir_all(runtime.join("node-v22.23.2-win-x64")).unwrap();
    std::fs::create_dir_all(&release).unwrap();
    for path in [
        runtime.join("backend/dist/local-staff/server.js"),
        runtime.join("backend/scripts/run-migrations.mjs"),
        runtime.join("backend/scripts/provision-local-bridge.mjs"),
        runtime.join("backend/src/db/migrations/001_accounts.sql"),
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
