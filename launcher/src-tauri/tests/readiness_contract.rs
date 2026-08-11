use std::{fs, path::Path};

use tempfile::tempdir;
use veloria_launcher_lib::manifest::ManagedAsset;
use veloria_launcher_lib::prerequisites::{
    inspect_prerequisites_with, PrerequisiteInput, PrerequisiteSummary, VersionMetadataReader,
};
use veloria_launcher_lib::readiness::evaluate_client_readiness;
use veloria_launcher_lib::verifier::{ComponentVerification, IntegrityStatus, VerificationReport};

struct ApprovedVersions;

impl VersionMetadataReader for ApprovedVersions {
    fn product_version(&self, executable: &Path) -> Option<String> {
        match executable.file_name().and_then(|name| name.to_str()) {
            Some("SkyrimSE.exe") => Some("1.6.1170".to_owned()),
            Some("skse64_loader.exe") => Some("2.2.6".to_owned()),
            Some("SkyrimPlatform.dll") => Some("2.9.0".to_owned()),
            _ => None,
        }
    }
}

fn asset(id: &str, path: &str, redistribution: &str, required: bool) -> ManagedAsset {
    ManagedAsset {
        id: id.to_owned(),
        name: id.to_owned(),
        version: "1.0.0".to_owned(),
        path: path.to_owned(),
        policy: "managed-strict".to_owned(),
        required,
        download_url: format!("https://cdn.kingdomsofveloria.com/{id}"),
        redistribution: redistribution.to_owned(),
        license_reference: "LICENSE".to_owned(),
        sha256: "00".repeat(32),
        size: 1,
        restart_required: false,
    }
}

fn verification(component_id: &str, status: IntegrityStatus) -> ComponentVerification {
    ComponentVerification {
        component_id: component_id.to_owned(),
        relative_path: format!("Data/Veloria/{component_id}"),
        expected_size: 1,
        observed_size: Some(1),
        status,
        repair_eligible: true,
    }
}

fn prerequisites(open_cities_enabled: bool) -> PrerequisiteSummary {
    let game = tempdir().unwrap();
    let plugins = game.path().join("plugins.txt");
    fs::create_dir_all(game.path().join("Data/Platform/Plugins")).unwrap();
    fs::create_dir_all(game.path().join("Data/Platform/Distribution")).unwrap();
    fs::create_dir_all(game.path().join("Data/Platform/Modules")).unwrap();
    fs::create_dir_all(game.path().join("Data/Platform/UI")).unwrap();
    fs::create_dir_all(game.path().join("Data/SKSE/Plugins")).unwrap();
    for (path, contents) in [
        ("SkyrimSE.exe", b"runtime".as_slice()),
        ("skse64_loader.exe", b"skse".as_slice()),
        (
            "Data/SKSE/Plugins/versionlib-1-6-1170-0.bin",
            b"address-library".as_slice(),
        ),
        (
            "Data/SKSE/Plugins/EngineFixes.dll",
            b"engine-fixes".as_slice(),
        ),
        (
            "Data/SKSE/Plugins/SkyrimPlatform.dll",
            b"skyrim-platform".as_slice(),
        ),
        (
            "Data/Platform/Plugins/skymp5-client.js",
            b"third-party-client".as_slice(),
        ),
        (
            "Data/Platform/Plugins/skymp5-client-settings.txt",
            b"third-party-settings".as_slice(),
        ),
        ("Data/Open Cities Skyrim.esp", b"third-party-mod".as_slice()),
    ] {
        fs::write(game.path().join(path), contents).unwrap();
    }
    fs::write(
        game.path().join("Data/Platform/Modules/skyrimPlatform.ts"),
        b"platform-module",
    )
    .unwrap();
    fs::write(
        game.path().join("Data/Platform/UI/index.html"),
        b"platform-ui",
    )
    .unwrap();
    fs::write(
        &plugins,
        if open_cities_enabled {
            "*Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n"
        } else {
            "Open Cities Skyrim.esp\n*KingdomsOfVeloria-OpenCities.esp\n"
        },
    )
    .unwrap();
    inspect_prerequisites_with(
        &PrerequisiteInput {
            game_root: game.path(),
            plugin_list: &plugins,
            expected_skyrim: "1.6.1170",
            expected_skse: "2.2.6",
        },
        &ApprovedVersions,
    )
}

#[test]
fn ready_prerequisites_and_valid_veloria_assets_unlock_client_readiness() {
    let assets = vec![asset(
        "veloria-bridge",
        "Data/Platform/Plugins/VeloriaBridge.js",
        "veloria-owned",
        true,
    )];
    let report = VerificationReport {
        components: vec![verification("veloria-bridge", IntegrityStatus::Valid)],
    };

    let readiness = evaluate_client_readiness(&assets, &report, &prerequisites(true));

    assert!(readiness.skse_ready);
    assert!(readiness.skymp_ready);
    assert!(readiness.blocking_reasons.is_empty());
}

#[test]
fn third_party_skymp_entries_are_not_veloria_managed_requirements() {
    let assets = vec![
        asset(
            "skymp-client",
            "Data/Platform/Plugins/skymp5-client.js",
            "third-party",
            true,
        ),
        asset(
            "veloria-bridge",
            "Data/Platform/Plugins/VeloriaBridge.js",
            "veloria-owned",
            true,
        ),
    ];
    let report = VerificationReport {
        components: vec![verification("veloria-bridge", IntegrityStatus::Valid)],
    };

    let readiness = evaluate_client_readiness(&assets, &report, &prerequisites(true));

    assert!(readiness.skymp_ready);
    assert!(!readiness
        .missing_components
        .iter()
        .any(|component| component.contains("skymp5-client")));
}

#[test]
fn every_required_veloria_asset_must_have_a_valid_signed_result() {
    let assets = vec![
        asset(
            "veloria-bridge",
            "Data/Platform/Plugins/VeloriaBridge.js",
            "veloria-owned",
            true,
        ),
        asset(
            "veloria-ui",
            "Data/Veloria/Interface.swf",
            "veloria-owned",
            true,
        ),
    ];
    let report = VerificationReport {
        components: vec![
            verification("veloria-bridge", IntegrityStatus::Valid),
            verification("veloria-ui", IntegrityStatus::HashMismatch),
        ],
    };

    let readiness = evaluate_client_readiness(&assets, &report, &prerequisites(true));

    assert!(!readiness.skymp_ready);
    assert!(readiness
        .missing_components
        .contains(&"veloria-ui".to_owned()));
    assert!(readiness
        .blocking_reasons
        .iter()
        .any(|reason| reason.contains("Veloria")));
}

#[test]
fn empty_veloria_contract_and_failed_prerequisites_fail_closed() {
    let no_assets = evaluate_client_readiness(
        &[],
        &VerificationReport { components: vec![] },
        &prerequisites(true),
    );
    assert!(!no_assets.skymp_ready);

    let assets = vec![asset(
        "veloria-bridge",
        "Data/Platform/Plugins/VeloriaBridge.js",
        "veloria-owned",
        true,
    )];
    let report = VerificationReport {
        components: vec![verification("veloria-bridge", IntegrityStatus::Valid)],
    };
    let failed_prerequisite = evaluate_client_readiness(&assets, &report, &prerequisites(false));
    assert!(!failed_prerequisite.skymp_ready);
    assert!(failed_prerequisite
        .missing_components
        .contains(&"open-cities-order".to_owned()));
}
