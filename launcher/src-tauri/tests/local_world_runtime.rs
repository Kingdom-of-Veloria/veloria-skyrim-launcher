use std::fs;

use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use veloria_launcher_lib::local_world::runtime::{RuntimeLayout, RuntimeSecretsStore};

fn write_inventory(resource: &std::path::Path, compose: &[u8]) {
    fs::write(resource.join("compose.yaml"), compose).unwrap();
    let inventory = json!({
        "schemaVersion": 1,
        "files": [{
            "path": "compose.yaml",
            "size": compose.len(),
            "sha256": format!("{:x}", Sha256::digest(compose)),
        }]
    });
    fs::write(
        resource.join("local-world-runtime-inventory.json"),
        serde_json::to_vec(&inventory).unwrap(),
    )
    .unwrap();
}

#[test]
fn signed_runtime_inventory_rejects_tampering_links_and_public_bindings() {
    let root = tempdir().unwrap();
    let app_data = tempdir().unwrap();
    let compose = b"ports:\n  - \"127.0.0.1:33306:3306\"\n";
    write_inventory(root.path(), compose);
    assert!(RuntimeLayout::from_signed_inventory(root.path(), app_data.path()).is_ok());

    fs::write(root.path().join("compose.yaml"), b"tampered").unwrap();
    assert!(RuntimeLayout::from_signed_inventory(root.path(), app_data.path()).is_err());

    write_inventory(root.path(), b"ports:\n  - \"0.0.0.0:33306:3306\"\n");
    assert!(RuntimeLayout::from_signed_inventory(root.path(), app_data.path()).is_err());
}

#[test]
fn runtime_secrets_are_current_user_only_reused_and_never_debugged() {
    let app_data = tempdir().unwrap();
    let store = RuntimeSecretsStore::new(app_data.path()).unwrap();
    let first = store.load_or_create().unwrap();
    let second = store.load_or_create().unwrap();
    assert_eq!(first.instance_nonce(), second.instance_nonce());
    assert!(first.instance_nonce().len() >= 32);
    let debug = format!("{first:?}");
    assert!(!debug.contains(first.instance_nonce()));
    assert!(store.has_current_user_only_acl().unwrap());
    let environment = store.write_environment(&first).unwrap();
    let contents = fs::read_to_string(&environment).unwrap();
    assert!(contents.contains("VELORIA_INSTANCE_ID="));
    assert!(!contents.contains(first.instance_nonce()));
    fs::write(&environment, b"tampered").unwrap();
    assert!(store.write_environment(&first).is_err());
}
