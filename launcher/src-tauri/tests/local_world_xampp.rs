use std::path::Path;

use veloria_launcher_lib::local_world::xampp::{XamppErrorCode, XamppLayout};

#[test]
fn rejects_an_incomplete_xampp_root() {
    let temp = tempfile::TempDir::new().unwrap();
    assert_eq!(
        XamppLayout::from_root(temp.path()).unwrap_err().code(),
        XamppErrorCode::InstallationUnavailable
    );
}
#[cfg(windows)]
#[test]
fn detects_the_installed_xampp_mariadb_contract() {
    let layout = XamppLayout::from_root(Path::new(r"C:\xampp"))
        .expect("the approved local workstation has XAMPP installed");
    assert_eq!(layout.port(), 3306);
    assert_eq!(
        layout.mysqld().file_name().and_then(|value| value.to_str()),
        Some("mysqld.exe")
    );
    assert_eq!(
        layout.mysqladmin().file_name().and_then(|value| value.to_str()),
        Some("mysqladmin.exe")
    );
    assert_eq!(
        layout.config().file_name().and_then(|value| value.to_str()),
        Some("my.ini")
    );
}
