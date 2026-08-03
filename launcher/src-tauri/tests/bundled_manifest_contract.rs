use std::fs;
use std::path::PathBuf;

use chrono::Utc;
use veloria_launcher_lib::commands::development_trust_policy;
use veloria_launcher_lib::manifest::verify_and_parse_manifest;

#[test]
fn bundled_offline_manifest_authenticates_with_zero_managed_assets() {
    let public = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../public");
    let manifest = fs::read(public.join("manifest-v2.json"))
        .expect("the bundled development manifest must exist");
    let signature = fs::read(public.join("manifest-v2.sig"))
        .expect("the bundled detached signature must exist");

    assert_eq!(
        signature.len(),
        64,
        "Ed25519 signatures are exactly 64 bytes"
    );
    let verified = verify_and_parse_manifest(
        &manifest,
        &signature,
        &development_trust_policy(),
        Utc::now(),
    )
    .expect("the bundled development manifest must authenticate");

    assert_eq!(verified.schema_version, "2.0.0");
    assert!(verified.assets.is_empty());
    assert!(verified.compatibility_rules.is_empty());
}
