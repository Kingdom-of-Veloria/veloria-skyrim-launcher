use std::fs;

use tempfile::tempdir;
use veloria_launcher_lib::manifest::ManagedAsset;
use veloria_launcher_lib::readiness::evaluate_client_readiness;
use veloria_launcher_lib::verifier::{ComponentVerification, IntegrityStatus, VerificationReport};

fn asset(id: &str, path: &str) -> ManagedAsset {
    ManagedAsset {
        id: id.to_owned(),
        name: id.to_owned(),
        version: "1.0.0".to_owned(),
        path: path.to_owned(),
        policy: "managed-strict".to_owned(),
        required: true,
        download_url: format!("https://cdn.kingdomsofveloria.com/{id}"),
        redistribution: "veloria-owned".to_owned(),
        license_reference: "LICENSE".to_owned(),
        sha256: "00".repeat(32),
        size: 1,
        restart_required: false,
    }
}

fn valid(component_id: &str, path: &str) -> ComponentVerification {
    ComponentVerification {
        component_id: component_id.to_owned(),
        relative_path: path.to_owned(),
        expected_size: 1,
        observed_size: Some(1),
        status: IntegrityStatus::Valid,
        repair_eligible: true,
    }
}

#[test]
fn misplaced_skse_loader_inside_data_does_not_satisfy_readiness() {
    let game = tempdir().unwrap();
    fs::create_dir_all(game.path().join("Data")).unwrap();
    fs::write(game.path().join("Data/skse64_loader.exe"), b"x").unwrap();

    let readiness =
        evaluate_client_readiness(game.path(), &[], &VerificationReport { components: vec![] });

    assert!(!readiness.skse_ready);
    assert!(readiness
        .missing_components
        .contains(&"skse64_loader.exe".to_owned()));
}

#[test]
fn signed_valid_skymp_components_and_root_skse_are_ready() {
    let game = tempdir().unwrap();
    fs::write(game.path().join("skse64_loader.exe"), b"x").unwrap();
    let client_path = "Data/Platform/Plugins/skymp5-client.js";
    let settings_path = "Data/Platform/Plugins/skymp5-client-settings.txt";
    let assets = vec![
        asset("skymp-client", client_path),
        asset("skymp-settings", settings_path),
    ];
    let report = VerificationReport {
        components: vec![
            valid("skymp-client", client_path),
            valid("skymp-settings", settings_path),
        ],
    };

    let readiness = evaluate_client_readiness(game.path(), &assets, &report);

    assert!(readiness.skse_ready);
    assert!(readiness.skymp_ready);
    assert!(readiness.blocking_reasons.is_empty());
}

#[test]
fn empty_development_manifest_is_not_skymp_ready() {
    let game = tempdir().unwrap();
    fs::write(game.path().join("skse64_loader.exe"), b"x").unwrap();

    let readiness =
        evaluate_client_readiness(game.path(), &[], &VerificationReport { components: vec![] });

    assert!(!readiness.skymp_ready);
    assert!(readiness
        .blocking_reasons
        .iter()
        .any(|reason| reason.contains("signed manifest")));
}
