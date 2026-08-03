use std::fs;

use tempfile::tempdir;
use veloria_launcher_lib::paths::{
    resolve_managed_path, validate_manifest_path, validate_no_case_collisions, PathErrorCode,
};

#[test]
fn accepts_a_normal_existing_child_file() {
    let installation = tempdir().unwrap();
    let data = installation.path().join("Data").join("Veloria");
    fs::create_dir_all(&data).unwrap();
    let file = data.join("core.pack");
    fs::write(&file, b"veloria-test-data").unwrap();

    let resolved = resolve_managed_path(installation.path(), "Data/Veloria/core.pack").unwrap();

    assert_eq!(resolved, fs::canonicalize(file).unwrap());
}

#[test]
fn resolves_a_missing_repair_target_beneath_an_existing_parent() {
    let installation = tempdir().unwrap();
    let data = installation.path().join("Data").join("Veloria");
    fs::create_dir_all(&data).unwrap();

    let resolved = resolve_managed_path(installation.path(), "Data/Veloria/missing.pack").unwrap();

    assert_eq!(
        resolved,
        fs::canonicalize(data).unwrap().join("missing.pack")
    );
}

#[test]
fn rejects_every_forbidden_manifest_path_form() {
    let cases = [
        "",
        "/Data/file.esp",
        "//server/share/file.esp",
        "C:/Data/file.esp",
        "C:\\Data\\file.esp",
        "Data\\file.esp",
        "Data//file.esp",
        "Data/./file.esp",
        "Data/../file.esp",
        "Data/file.esp/",
        "Data/file.esp:alternate-stream",
        "Data/\0file.esp",
    ];

    for value in cases {
        let error = validate_manifest_path(value).unwrap_err();
        assert_eq!(
            error.code(),
            PathErrorCode::UnsafeManifestPath,
            "accepted {value:?}"
        );
    }
}

#[test]
fn rejects_case_insensitive_destination_collisions() {
    let error = validate_no_case_collisions(["Data/Veloria/Core.esp", "data/veloria/core.ESP"])
        .unwrap_err();

    assert_eq!(error.code(), PathErrorCode::CaseCollision);
}

#[test]
fn allows_distinct_case_insensitive_destinations() {
    validate_no_case_collisions(["Data/Veloria/Core.esp", "Data/Veloria/Interface.swf"]).unwrap();
}

#[cfg(windows)]
#[test]
fn rejects_a_directory_link_that_escapes_the_installation_root() {
    use std::io::ErrorKind;
    use std::os::windows::fs::symlink_dir;

    let installation = tempdir().unwrap();
    let outside = tempdir().unwrap();
    fs::write(outside.path().join("outside.pack"), b"do-not-touch").unwrap();
    fs::create_dir_all(installation.path().join("Data")).unwrap();

    let link = installation.path().join("Data").join("EscapingLink");
    if let Err(error) = symlink_dir(outside.path(), &link) {
        if matches!(
            error.kind(),
            ErrorKind::PermissionDenied | ErrorKind::Unsupported
        ) {
            eprintln!("skipping reparse escape assertion: {error}");
            return;
        }
        panic!("failed to create test directory link: {error}");
    }

    let error =
        resolve_managed_path(installation.path(), "Data/EscapingLink/outside.pack").unwrap_err();

    assert_eq!(error.code(), PathErrorCode::PathEscapesRoot);
}
