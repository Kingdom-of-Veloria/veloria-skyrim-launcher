use std::fmt;
use std::sync::Mutex;

use zeroize::Zeroize;

const MAX_REFRESH_BYTES: usize = 2560;
const SERVICE_NAME: &str = "KingdomsOfVeloria/LauncherRefresh";
const ACCOUNT_NAME: &str = "current-player";

#[derive(Clone)]
pub struct RefreshCredential(String);

impl RefreshCredential {
    pub fn new(value: impl Into<String>) -> Result<Self, CredentialError> {
        let value = value.into();
        if value.is_empty() || value.len() > MAX_REFRESH_BYTES {
            return Err(CredentialError::InvalidSecret);
        }
        Ok(Self(value))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for RefreshCredential {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("RefreshCredential([REDACTED])")
    }
}

impl Drop for RefreshCredential {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Debug, thiserror::Error)]
pub enum CredentialError {
    #[error("the refresh credential is invalid")]
    InvalidSecret,
    #[error("secure credential storage is unavailable")]
    StorageUnavailable,
}

pub trait CredentialVault: Send + Sync {
    fn load_refresh(&self) -> Result<Option<RefreshCredential>, CredentialError>;
    fn store_refresh(&self, secret: &RefreshCredential) -> Result<(), CredentialError>;
    fn delete_refresh(&self) -> Result<(), CredentialError>;
}

#[derive(Default)]
pub struct MemoryCredentialVault {
    value: Mutex<Option<RefreshCredential>>,
}

impl CredentialVault for MemoryCredentialVault {
    fn load_refresh(&self) -> Result<Option<RefreshCredential>, CredentialError> {
        self.value
            .lock()
            .map(|value| value.clone())
            .map_err(|_| CredentialError::StorageUnavailable)
    }

    fn store_refresh(&self, secret: &RefreshCredential) -> Result<(), CredentialError> {
        *self
            .value
            .lock()
            .map_err(|_| CredentialError::StorageUnavailable)? = Some(secret.clone());
        Ok(())
    }

    fn delete_refresh(&self) -> Result<(), CredentialError> {
        self.value
            .lock()
            .map_err(|_| CredentialError::StorageUnavailable)?
            .take();
        Ok(())
    }
}

pub struct WindowsCredentialVault;

impl WindowsCredentialVault {
    fn entry() -> Result<keyring::Entry, CredentialError> {
        keyring::Entry::new(SERVICE_NAME, ACCOUNT_NAME)
            .map_err(|_| CredentialError::StorageUnavailable)
    }
}

impl CredentialVault for WindowsCredentialVault {
    fn load_refresh(&self) -> Result<Option<RefreshCredential>, CredentialError> {
        match Self::entry()?.get_password() {
            Ok(value) => RefreshCredential::new(value).map(Some),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(CredentialError::StorageUnavailable),
        }
    }

    fn store_refresh(&self, secret: &RefreshCredential) -> Result<(), CredentialError> {
        Self::entry()?
            .set_password(secret.expose())
            .map_err(|_| CredentialError::StorageUnavailable)
    }

    fn delete_refresh(&self) -> Result<(), CredentialError> {
        match Self::entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(CredentialError::StorageUnavailable),
        }
    }
}
