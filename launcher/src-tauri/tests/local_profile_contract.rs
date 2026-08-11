use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{DateTime, TimeZone, Utc};
use ed25519_dalek::SigningKey;
use serde_json::{json, Value};
use veloria_launcher_lib::local_profile::{LocalProfileErrorCode, LocalTestProfile};

fn now() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 8, 10, 12, 0, 0)
        .single()
        .expect("valid test timestamp")
}

fn valid_profile_value() -> Value {
    let signing_key = SigningKey::from_bytes(&[7_u8; 32]);

    json!({
        "schemaVersion": 1,
        "label": "LOCAL STAFF TEST",
        "apiOrigin": "http://127.0.0.1:33080/",
        "websocketOrigin": "ws://localhost:33080/",
        "manifestUrl": "http://[::1]:33081/manifest-v2.json",
        "skyMpHost": "127.0.0.1",
        "skyMpPort": 7777,
        "signingKeyId": "local-test-2026-08-10",
        "verifyingKey": STANDARD.encode(signing_key.verifying_key().as_bytes()),
        "expiresAt": "2026-08-11T12:00:00Z",
        "runtimeBundles": [
            {"componentId":"local-world-compose","sha256":"a".repeat(64),"size":12,"downloadUrl":"http://127.0.0.1:33081/packages/local-world-compose.yaml"},
            {"componentId":"skymp-server","entryPoint":"server/dist_back/skymp5-server.js","sha256":"b".repeat(64),"size":13,"downloadUrl":"http://127.0.0.1:33081/packages/skymp-server.zip"},
            {"componentId":"veloria-local-backend","entryPoint":"backend/dist/local-staff/server.js","sha256":"c".repeat(64),"size":14,"downloadUrl":"http://127.0.0.1:33081/packages/veloria-local-backend.zip"}
        ],
        "artifactRoutes": [
            "/manifest-v2.json", "/manifest-v2.sig",
            "/packages/local-world-compose.yaml", "/packages/skymp-server.zip",
            "/packages/veloria-local-backend.zip"
        ]
    })
}

fn profile_bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).expect("serialize test profile")
}

fn error_code(value: Value) -> LocalProfileErrorCode {
    LocalTestProfile::parse(&profile_bytes(&value), now())
        .expect_err("profile should be rejected")
        .code()
}

#[test]
fn accepts_an_unexpired_loopback_profile() {
    let profile = LocalTestProfile::parse(&profile_bytes(&valid_profile_value()), now())
        .expect("valid local test profile");

    assert_eq!(profile.api_origin().as_str(), "http://127.0.0.1:33080/");
    assert_eq!(profile.websocket_origin().as_str(), "ws://localhost:33080/");
    assert_eq!(
        profile.manifest_url().as_str(),
        "http://[::1]:33081/manifest-v2.json"
    );
    assert_eq!(profile.sky_mp_host(), "127.0.0.1");
    assert_eq!(profile.sky_mp_port(), 7777);
    assert_eq!(profile.signing_key_id(), "local-test-2026-08-10");
    assert_eq!(profile.verifying_key().as_bytes().len(), 32);
    assert_eq!(profile.runtime_bundles().len(), 3);
    assert_eq!(profile.runtime_bundles()[1].component_id(), "skymp-server");
    assert_eq!(profile.artifact_routes()[0], "/manifest-v2.json");
    assert_eq!(
        profile.expires_at(),
        Utc.with_ymd_and_hms(2026, 8, 11, 12, 0, 0)
            .single()
            .expect("valid expiry")
    );
}

#[test]
fn rejects_remote_or_malformed_runtime_bundle_contracts() {
    let mut remote = valid_profile_value();
    remote["runtimeBundles"][1]["downloadUrl"] = json!("https://example.invalid/server.zip");
    assert_eq!(
        error_code(remote),
        LocalProfileErrorCode::InvalidManifestUrl
    );

    let mut bad_digest = valid_profile_value();
    bad_digest["runtimeBundles"][0]["sha256"] = json!("ABC");
    assert_eq!(error_code(bad_digest), LocalProfileErrorCode::InvalidJson);

    let mut traversal = valid_profile_value();
    traversal["artifactRoutes"][2] = json!("/packages/../secret");
    assert_eq!(error_code(traversal), LocalProfileErrorCode::InvalidJson);
}

#[test]
fn rejects_unknown_fields_and_unsupported_schema() {
    let mut unknown = valid_profile_value();
    unknown["unexpected"] = json!(true);
    assert_eq!(error_code(unknown), LocalProfileErrorCode::InvalidJson);

    let mut unsupported = valid_profile_value();
    unsupported["schemaVersion"] = json!(2);
    assert_eq!(
        error_code(unsupported),
        LocalProfileErrorCode::UnsupportedSchema
    );
}

#[test]
fn rejects_missing_or_incorrect_local_staff_label() {
    let mut missing = valid_profile_value();
    missing.as_object_mut().expect("object").remove("label");
    assert_eq!(error_code(missing), LocalProfileErrorCode::InvalidJson);

    let mut incorrect = valid_profile_value();
    incorrect["label"] = json!("PRODUCTION");
    assert_eq!(error_code(incorrect), LocalProfileErrorCode::InvalidLabel);
}

#[test]
fn rejects_expired_profiles() {
    let mut expired = valid_profile_value();
    expired["expiresAt"] = json!("2026-08-10T12:00:00Z");
    assert_eq!(error_code(expired), LocalProfileErrorCode::Expired);
}

#[test]
fn rejects_credentials_queries_and_fragments_in_origins() {
    for api_origin in [
        "http://staff@127.0.0.1:33080/",
        "http://staff:secret@127.0.0.1:33080/",
        "http://127.0.0.1:33080/?token=secret",
        "http://127.0.0.1:33080/#fragment",
    ] {
        let mut value = valid_profile_value();
        value["apiOrigin"] = json!(api_origin);
        assert_eq!(error_code(value), LocalProfileErrorCode::InvalidOrigin);
    }
}

#[test]
fn rejects_remote_http_and_websocket_hosts() {
    for api_origin in [
        "http://192.0.2.10:33080/",
        "http://[2001:db8::1]:33080/",
        "http://veloria.example:33080/",
    ] {
        let mut value = valid_profile_value();
        value["apiOrigin"] = json!(api_origin);
        assert_eq!(error_code(value), LocalProfileErrorCode::InvalidOrigin);
    }

    let mut websocket = valid_profile_value();
    websocket["websocketOrigin"] = json!("ws://veloria.example:33080/");
    assert_eq!(error_code(websocket), LocalProfileErrorCode::InvalidOrigin);
}

#[test]
fn rejects_non_loopback_or_credentialed_manifest_urls() {
    for manifest_url in [
        "http://veloria.example:33081/manifest-v2.json",
        "http://staff@127.0.0.1:33081/manifest-v2.json",
        "http://127.0.0.1:33081/manifest-v2.json?token=secret",
        "http://127.0.0.1:33081/manifest-v2.json#fragment",
    ] {
        let mut value = valid_profile_value();
        value["manifestUrl"] = json!(manifest_url);
        assert_eq!(error_code(value), LocalProfileErrorCode::InvalidManifestUrl);
    }
}

#[test]
fn rejects_unsupported_schemes() {
    let mut api_scheme = valid_profile_value();
    api_scheme["apiOrigin"] = json!("ftp://127.0.0.1:33080/");
    assert_eq!(error_code(api_scheme), LocalProfileErrorCode::InvalidOrigin);

    let mut websocket_scheme = valid_profile_value();
    websocket_scheme["websocketOrigin"] = json!("http://127.0.0.1:33080/");
    assert_eq!(
        error_code(websocket_scheme),
        LocalProfileErrorCode::InvalidOrigin
    );

    let mut manifest_scheme = valid_profile_value();
    manifest_scheme["manifestUrl"] = json!("file:///manifest-v2.json");
    assert_eq!(
        error_code(manifest_scheme),
        LocalProfileErrorCode::InvalidManifestUrl
    );

    let mut api_path = valid_profile_value();
    api_path["apiOrigin"] = json!("http://127.0.0.1:33080/api");
    assert_eq!(error_code(api_path), LocalProfileErrorCode::InvalidOrigin);

    let mut websocket_path = valid_profile_value();
    websocket_path["websocketOrigin"] = json!("ws://127.0.0.1:33080/events");
    assert_eq!(
        error_code(websocket_path),
        LocalProfileErrorCode::InvalidOrigin
    );
}

#[test]
fn rejects_invalid_skymp_endpoints() {
    for host in ["192.0.2.10", "2001:db8::1", "veloria.example"] {
        let mut value = valid_profile_value();
        value["skyMpHost"] = json!(host);
        assert_eq!(
            error_code(value),
            LocalProfileErrorCode::InvalidSkyMpEndpoint
        );
    }

    let mut zero_port = valid_profile_value();
    zero_port["skyMpPort"] = json!(0);
    assert_eq!(
        error_code(zero_port),
        LocalProfileErrorCode::InvalidSkyMpEndpoint
    );

    let mut out_of_range_port = valid_profile_value();
    out_of_range_port["skyMpPort"] = json!(65_536);
    assert_eq!(
        error_code(out_of_range_port),
        LocalProfileErrorCode::InvalidSkyMpEndpoint
    );
}

#[test]
fn rejects_malformed_or_wrong_length_signing_keys() {
    let mut malformed = valid_profile_value();
    malformed["verifyingKey"] = json!("not base64!");
    assert_eq!(
        error_code(malformed),
        LocalProfileErrorCode::InvalidSigningKey
    );

    let mut wrong_length = valid_profile_value();
    wrong_length["verifyingKey"] = json!(STANDARD.encode([9_u8; 31]));
    assert_eq!(
        error_code(wrong_length),
        LocalProfileErrorCode::InvalidSigningKey
    );
}

#[cfg(not(feature = "local-staff-test"))]
#[test]
fn default_build_has_no_embedded_local_profile() {
    let error = LocalTestProfile::embedded(now()).expect_err("default build must fail closed");
    assert_eq!(error.code(), LocalProfileErrorCode::BuildProfileUnavailable);
}

#[cfg(feature = "local-staff-test")]
#[test]
fn feature_build_embeds_the_operator_supplied_profile() {
    let profile = LocalTestProfile::embedded(now()).expect("embedded profile must parse");
    assert_eq!(profile.api_origin().as_str(), "http://127.0.0.1:33080/");
    assert!(profile.signing_key_id().starts_with("veloria-local-"));
}
