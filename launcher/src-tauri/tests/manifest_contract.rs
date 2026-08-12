use std::collections::BTreeSet;

use chrono::{DateTime, Utc};
use ed25519_dalek::{Signer, SigningKey};
use rand::rngs::OsRng;
use veloria_launcher_lib::commands::development_trust_policy;
use veloria_launcher_lib::manifest::{verify_and_parse_manifest, ErrorCode, TrustPolicy};

const VALID_MANIFEST: &str = r#"{
  "schema_version": "2.0.0",
  "release_id": "veloria-test-2026.08.03.1",
  "generated_at": "2026-08-03T12:00:00Z",
  "expires_at": "2026-08-10T12:00:00Z",
  "minimum_launcher_version": "0.1.0",
  "runtime": {"skyrim": "1.6.1170.0", "skse": "2.2.6"},
  "game_server": {"host": "play.kingdomsofveloria.com", "port": 7777},
  "mod_profile_id": "veloria-staff-alpha-base-v1",
  "authentication": {"ticket_endpoint": "https://api.kingdomsofveloria.com/auth/launcher/skymp-admission/approve"},
  "signing_key_id": "veloria-launcher-test-2026-01",
  "policy_defaults": {
    "managed-strict": {"enforce_integrity": true, "block_on_mismatch": true, "auto_repair": true},
    "detect-only": {"enforce_integrity": false, "block_on_mismatch": false, "auto_repair": false, "log_telemetry": true},
    "ignored": {"enforce_integrity": false, "block_on_mismatch": false, "auto_repair": false, "log_telemetry": false}
  },
  "assets": [{
    "id": "veloria.sample-core",
    "name": "Veloria Sample Core",
    "version": "1.0.0",
    "path": "Data/Veloria/sample-core.txt",
    "policy": "managed-strict",
    "required": true,
    "download_url": "https://cdn.kingdomsofveloria.com/samples/sample-core.txt",
    "redistribution": "veloria-owned",
    "license_reference": "samples/ASSET-NOTICE.md",
    "sha256": "b4f73aaadacb72979b20ec21f6f5c8d1d32ecf5b129c0cd24e17d6475ed345c5",
    "size": 41
  }],
  "compatibility_rules": [{
    "id": "compat.sample-warning",
    "name": "Sample warning",
    "paths": ["Data/SKSE/Plugins/SampleConflict.dll"],
    "method": "presence",
    "severity": "warning",
    "message": "A reviewed compatibility warning.",
    "help_url": "https://kingdomsofveloria.com/help/launcher"
  }],
  "ignored_patterns": ["Data/Visuals/**"]
}"#;

fn fixed_now() -> DateTime<Utc> {
    "2026-08-03T13:00:00Z".parse().unwrap()
}

fn trust_for(signing_key: &SigningKey) -> TrustPolicy {
    TrustPolicy {
        accepted_schema_versions: BTreeSet::from(["2.0.0".to_owned()]),
        accepted_signing_key_id: "veloria-launcher-test-2026-01".to_owned(),
        launcher_version: "0.1.0".parse().unwrap(),
        public_key: signing_key.verifying_key(),
        allowed_download_hosts: BTreeSet::from(["cdn.kingdomsofveloria.com".to_owned()]),
        allowed_download_ports: BTreeSet::from([443]),
        allow_loopback_http: false,
    }
}

fn manifest_with_prerequisite_bundle() -> serde_json::Value {
    let mut value: serde_json::Value = serde_json::from_str(VALID_MANIFEST).unwrap();
    value["prerequisite_bundles"] = serde_json::json!([{
        "component_id": "skymp-client",
        "version": "d85f18d",
        "download_url": "https://cdn.kingdomsofveloria.com/prerequisites/skymp-client.zip",
        "redistribution": "gpl-3.0",
        "source_revision": "d85f18d808f877401c4e20484d2c2f6f73cf9caa",
        "source_url": "https://github.com/skyrim-multiplayer/skymp",
        "archive_sha256": "11".repeat(32),
        "archive_size": 1024,
        "files": [
            {"path": "Data/Platform/Plugins/skymp5-client.js", "size": 10, "sha256": "22".repeat(32)},
            {"path": "Data/Platform/Plugins/skymp5-client-settings.txt", "size": 11, "sha256": "33".repeat(32)},
            {"path": "Data/Veloria/Licenses/SkyMP.txt", "size": 12, "sha256": "44".repeat(32)}
        ]
    }]);
    value
}

fn manifest_with_runtime_bundles() -> serde_json::Value {
    let mut value: serde_json::Value = serde_json::from_str(VALID_MANIFEST).unwrap();
    value["runtime_bundles"] = serde_json::json!([
        {
            "componentId": "local-world-compose",
            "downloadUrl": "https://cdn.kingdomsofveloria.com/packages/local-world-compose.yaml",
            "sha256": "55".repeat(32),
            "size": 1299
        },
        {
            "componentId": "skymp-server",
            "downloadUrl": "https://cdn.kingdomsofveloria.com/packages/skymp-server.zip",
            "entryPoint": "server/dist_back/skymp5-server.js",
            "sha256": "66".repeat(32),
            "size": 3_284_158
        },
        {
            "componentId": "veloria-local-backend",
            "downloadUrl": "https://cdn.kingdomsofveloria.com/packages/veloria-local-backend.zip",
            "entryPoint": "backend/dist/local-staff/server.js",
            "sha256": "77".repeat(32),
            "size": 4_862_892
        }
    ]);
    value
}

fn verify_value(
    value: &serde_json::Value,
    signing_key: &SigningKey,
) -> Result<
    veloria_launcher_lib::manifest::VerifiedManifest,
    veloria_launcher_lib::manifest::LauncherError,
> {
    let bytes = serde_json::to_vec(value).unwrap();
    let signature = signing_key.sign(&bytes).to_bytes();
    verify_and_parse_manifest(&bytes, &signature, &trust_for(signing_key), fixed_now())
}

#[test]
fn accepts_a_valid_signed_manifest_v2_payload() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let signature = signing_key.sign(VALID_MANIFEST.as_bytes()).to_bytes();

    let manifest = verify_and_parse_manifest(
        VALID_MANIFEST.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap();

    assert_eq!(manifest.schema_version, "2.0.0");
    assert_eq!(manifest.mod_profile_id, "veloria-staff-alpha-base-v1");
    assert_eq!(manifest.assets.len(), 1);
    assert_eq!(manifest.assets[0].id, "veloria.sample-core");
}

#[test]
fn accepts_only_the_closed_signed_skymp_prerequisite_bundle_contract() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let manifest = verify_value(&manifest_with_prerequisite_bundle(), &signing_key).unwrap();

    assert_eq!(manifest.prerequisite_bundles.len(), 1);
    assert_eq!(
        manifest.prerequisite_bundles[0].component_id,
        "skymp-client"
    );
    assert_eq!(manifest.prerequisite_bundles[0].files.len(), 3);
}

#[test]
fn accepts_the_signed_local_world_runtime_bundle_contract() {
    let signing_key = SigningKey::generate(&mut OsRng);
    verify_value(&manifest_with_runtime_bundles(), &signing_key).unwrap();
}

#[test]
fn rejects_runtime_bundles_outside_the_closed_local_world_contract() {
    let signing_key = SigningKey::generate(&mut OsRng);
    for mutation in ["component", "entry_point", "route", "digest", "size", "inventory"] {
        let mut value = manifest_with_runtime_bundles();
        match mutation {
            "component" => value["runtime_bundles"][0]["componentId"] = serde_json::json!("unknown"),
            "entry_point" => value["runtime_bundles"][1]["entryPoint"] = serde_json::json!("server/other.js"),
            "route" => value["runtime_bundles"][2]["downloadUrl"] = serde_json::json!("https://cdn.kingdomsofveloria.com/packages/other.zip"),
            "digest" => value["runtime_bundles"][0]["sha256"] = serde_json::json!("invalid"),
            "size" => value["runtime_bundles"][0]["size"] = serde_json::json!(0),
            "inventory" => { value["runtime_bundles"].as_array_mut().unwrap().pop(); }
            _ => unreachable!(),
        }
        assert!(verify_value(&value, &signing_key).is_err(), "{mutation}");
    }
}

#[test]
fn rejects_prerequisite_bundles_with_unapproved_source_license_revision_or_inventory() {
    let signing_key = SigningKey::generate(&mut OsRng);
    for mutation in [
        "component",
        "license",
        "source",
        "revision",
        "inventory",
        "digest",
        "total_size",
    ] {
        let mut value = manifest_with_prerequisite_bundle();
        let bundle = &mut value["prerequisite_bundles"][0];
        match mutation {
            "component" => bundle["component_id"] = serde_json::json!("foreign-client"),
            "license" => bundle["redistribution"] = serde_json::json!("unknown"),
            "source" => bundle["source_url"] = serde_json::json!("https://evil.example/skymp"),
            "revision" => bundle["source_revision"] = serde_json::json!("main"),
            "inventory" => {
                bundle["files"].as_array_mut().unwrap().pop();
            }
            "digest" => bundle["archive_sha256"] = serde_json::json!("not-a-digest"),
            "total_size" => {
                bundle["files"][0]["size"] = serde_json::json!(64_u64 * 1024 * 1024);
            }
            _ => unreachable!(),
        };
        assert_eq!(
            verify_value(&value, &signing_key).unwrap_err().code(),
            ErrorCode::ManifestPrerequisiteBundleInvalid,
            "{mutation}"
        );
    }
}

#[test]
fn current_launcher_accepts_a_manifest_requiring_its_packaged_version() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload = VALID_MANIFEST.replace(
        r#""minimum_launcher_version": "0.1.0""#,
        r#""minimum_launcher_version": "0.2.0""#,
    );
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();
    let mut trust = development_trust_policy();
    trust.accepted_signing_key_id = "veloria-launcher-test-2026-01".to_owned();
    trust.public_key = signing_key.verifying_key();

    verify_and_parse_manifest(payload.as_bytes(), &signature, &trust, fixed_now()).unwrap();
}

#[test]
fn rejects_signed_but_unapproved_mod_profiles() {
    let signing_key = SigningKey::generate(&mut OsRng);
    for profile in ["veloria-immersion-lab-v1", "unknown-profile"] {
        let payload = VALID_MANIFEST.replace("veloria-staff-alpha-base-v1", profile);
        let signature = signing_key.sign(payload.as_bytes()).to_bytes();
        let error = verify_and_parse_manifest(
            payload.as_bytes(),
            &signature,
            &trust_for(&signing_key),
            fixed_now(),
        )
        .unwrap_err();
        assert_eq!(error.code(), ErrorCode::ModProfileUnapproved);
    }
}

#[test]
fn rejects_payload_bytes_modified_after_signing() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let signature = signing_key.sign(VALID_MANIFEST.as_bytes()).to_bytes();
    let tampered = VALID_MANIFEST.replace("Veloria Sample Core", "Tampered Core");

    let error = verify_and_parse_manifest(
        tampered.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestSignatureInvalid);
}

#[test]
fn verifies_signature_before_reporting_invalid_json() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let signature = signing_key.sign(VALID_MANIFEST.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        br#"{"schema_version":"2.0.0""#,
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestSignatureInvalid);
}

#[test]
fn rejects_validly_signed_unsupported_schema() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let unsupported = VALID_MANIFEST.replace("\"2.0.0\"", "\"9.9.9\"");
    let signature = signing_key.sign(unsupported.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        unsupported.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestSchemaUnsupported);
}

#[test]
fn reports_invalid_json_only_after_a_valid_signature() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let invalid_json = br#"{"schema_version":"2.0.0""#;
    let signature = signing_key.sign(invalid_json).to_bytes();

    let error = verify_and_parse_manifest(
        invalid_json,
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestJsonInvalid);
}

#[test]
fn rejects_a_signature_from_an_untrusted_key() {
    let trusted_key = SigningKey::generate(&mut OsRng);
    let untrusted_key = SigningKey::generate(&mut OsRng);
    let signature = untrusted_key.sign(VALID_MANIFEST.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        VALID_MANIFEST.as_bytes(),
        &signature,
        &trust_for(&trusted_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestSignatureInvalid);
}

#[test]
fn rejects_an_untrusted_signing_key_identifier() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload = VALID_MANIFEST.replace(
        "veloria-launcher-test-2026-01",
        "veloria-launcher-unknown-2026-01",
    );
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        payload.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestSigningKeyUntrusted);
}

#[test]
fn rejects_an_expired_manifest() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let signature = signing_key.sign(VALID_MANIFEST.as_bytes()).to_bytes();
    let after_expiry = "2026-08-11T00:00:00Z".parse().unwrap();

    let error = verify_and_parse_manifest(
        VALID_MANIFEST.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        after_expiry,
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestExpired);
}

#[test]
fn rejects_a_manifest_requiring_a_newer_launcher() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload = VALID_MANIFEST.replace("\"0.1.0\"", "\"0.2.0\"");
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        payload.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::LauncherVersionUnsupported);
}

#[test]
fn rejects_an_unsupported_skyrim_runtime() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload = VALID_MANIFEST.replace("1.6.1170.0", "1.6.640.0");
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        payload.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::RuntimeUnsupported);
}

#[test]
fn rejects_an_unapproved_asset_download_hostname() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload = VALID_MANIFEST.replace(
        "cdn.kingdomsofveloria.com/samples",
        "downloads.evil.example/samples",
    );
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        payload.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestDownloadUrlUnapproved);
}

#[test]
fn loopback_http_assets_require_the_explicit_local_trust_capsule() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload = VALID_MANIFEST.replace(
        "https://cdn.kingdomsofveloria.com/samples/sample-core.txt",
        "http://127.0.0.1:33081/files/Data/Veloria/sample-core.txt",
    );
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();
    let mut trust = trust_for(&signing_key);
    assert_eq!(
        verify_and_parse_manifest(payload.as_bytes(), &signature, &trust, fixed_now())
            .unwrap_err()
            .code(),
        ErrorCode::ManifestDownloadUrlUnapproved
    );
    trust.allowed_download_hosts = BTreeSet::from(["127.0.0.1".to_owned()]);
    trust.allowed_download_ports = BTreeSet::from([33081]);
    trust.allow_loopback_http = true;
    verify_and_parse_manifest(payload.as_bytes(), &signature, &trust, fixed_now()).unwrap();

    let remote = payload.replace("127.0.0.1", "downloads.evil.example");
    let remote_signature = signing_key.sign(remote.as_bytes()).to_bytes();
    assert_eq!(
        verify_and_parse_manifest(remote.as_bytes(), &remote_signature, &trust, fixed_now())
            .unwrap_err()
            .code(),
        ErrorCode::ManifestDownloadUrlUnapproved
    );
}

#[test]
fn rejects_a_signed_manifest_with_path_traversal() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload =
        VALID_MANIFEST.replace("Data/Veloria/sample-core.txt", "Data/../outside-core.txt");
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        payload.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestPathUnsafe);
}

#[test]
fn rejects_case_insensitive_managed_destination_collisions() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let mut payload: serde_json::Value = serde_json::from_str(VALID_MANIFEST).unwrap();
    let mut duplicate = payload["assets"][0].clone();
    duplicate["id"] = serde_json::json!("veloria.sample-core-copy");
    duplicate["path"] = serde_json::json!("data/veloria/SAMPLE-CORE.TXT");
    payload["assets"].as_array_mut().unwrap().push(duplicate);
    let bytes = serde_json::to_vec(&payload).unwrap();
    let signature = signing_key.sign(&bytes).to_bytes();

    let error =
        verify_and_parse_manifest(&bytes, &signature, &trust_for(&signing_key), fixed_now())
            .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestPathCollision);
}

#[test]
fn rejects_an_ignored_pattern_that_shadows_a_managed_asset() {
    let signing_key = SigningKey::generate(&mut OsRng);
    let payload = VALID_MANIFEST.replace("Data/Visuals/**", "Data/Veloria/**");
    let signature = signing_key.sign(payload.as_bytes()).to_bytes();

    let error = verify_and_parse_manifest(
        payload.as_bytes(),
        &signature,
        &trust_for(&signing_key),
        fixed_now(),
    )
    .unwrap_err();

    assert_eq!(error.code(), ErrorCode::ManifestIgnoredPathOverlap);
}
