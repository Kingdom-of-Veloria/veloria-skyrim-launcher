use std::{env, fs, path::PathBuf};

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
    }
    tauri_build::build()
}
