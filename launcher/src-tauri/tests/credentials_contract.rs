use veloria_launcher_lib::credentials::{
    CredentialVault, MemoryCredentialVault, RefreshCredential,
};

#[test]
fn refresh_credentials_are_redacted_and_replaceable() {
    let vault = MemoryCredentialVault::default();
    let first = RefreshCredential::new("first-refresh-token").unwrap();
    let second = RefreshCredential::new("rotated-refresh-token").unwrap();

    assert!(!format!("{first:?}").contains("first-refresh-token"));
    vault.store_refresh(&first).unwrap();
    assert_eq!(
        vault.load_refresh().unwrap().unwrap().expose(),
        "first-refresh-token"
    );

    vault.store_refresh(&second).unwrap();
    assert_eq!(
        vault.load_refresh().unwrap().unwrap().expose(),
        "rotated-refresh-token"
    );

    vault.delete_refresh().unwrap();
    assert!(vault.load_refresh().unwrap().is_none());
}

#[test]
fn empty_or_oversized_refresh_credentials_are_rejected() {
    assert!(RefreshCredential::new("").is_err());
    assert!(RefreshCredential::new("x".repeat(2561)).is_err());
}
