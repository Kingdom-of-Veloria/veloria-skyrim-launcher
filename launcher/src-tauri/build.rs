use sha2::{Digest, Sha256};
use std::{env, fs, path::PathBuf};

const LOCAL_WORLD_HOST_NAME: &str = "local-world-host-x86_64-pc-windows-msvc.exe";

fn verify_local_world_host() {
    println!("cargo:rerun-if-env-changed=VELORIA_LOCAL_WORLD_HOST_SHA256");
    let expected = env::var("VELORIA_LOCAL_WORLD_HOST_SHA256")
        .expect("local-staff-test requires VELORIA_LOCAL_WORLD_HOST_SHA256");
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        panic!("VELORIA_LOCAL_WORLD_HOST_SHA256 must be a SHA-256 digest");
    }
    let path = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("Cargo manifest dir"))
        .join("binaries")
        .join(LOCAL_WORLD_HOST_NAME);
    let bytes = fs::read(&path).expect("the Local World host sidecar must be staged before packaging");
    let observed = format!("{:x}", Sha256::digest(bytes));
    if observed != expected.to_ascii_lowercase() {
        panic!("the staged Local World host digest does not match the signed runtime inventory");
    }
    println!("cargo:rerun-if-changed={}", path.display());
}

fn embed_local_test_profile() {
    println!("cargo:rerun-if-env-changed=VELORIA_LOCAL_TEST_PROFILE_PATH");

    let source = env::var_os("VELORIA_LOCAL_TEST_PROFILE_PATH")
        .map(PathBuf::from)
        .expect("local-staff-test requires VELORIA_LOCAL_TEST_PROFILE_PATH");
    let source = source
        .canonicalize()
        .expect("VELORIA_LOCAL_TEST_PROFILE_PATH must identify a readable file");
    if !source.is_file() {
        panic!("VELORIA_LOCAL_TEST_PROFILE_PATH must identify a regular file");
    }

    let output = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo must provide OUT_DIR"))
        .join("local-test-profile.json");
    fs::copy(&source, &output).expect("failed to copy the Local Staff Test profile");

    println!("cargo:rerun-if-changed={}", source.display());
    println!(
        "cargo:rustc-env=VELORIA_LOCAL_TEST_PROFILE_EMBED={}",
        output.display()
    );
}

fn main() {
    if env::var_os("CARGO_FEATURE_LOCAL_STAFF_TEST").is_some() {
        embed_local_test_profile();
        if env::var_os("VELORIA_PACKAGE_LOCAL_WORLD").is_some() {
            verify_local_world_host();
        }
    }
    tauri_build::build()
}
