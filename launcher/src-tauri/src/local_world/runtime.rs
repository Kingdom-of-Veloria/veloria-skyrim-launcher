use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

const INVENTORY_NAME: &str = "local-world-runtime-inventory.json";
const SECRETS_NAME: &str = "runtime-secrets.json";

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeError {
    #[error("local_world_runtime_invalid")]
    Invalid,
    #[error("local_world_runtime_unavailable")]
    Unavailable,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeInventory {
    schema_version: u32,
    files: Vec<RuntimeInventoryFile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeInventoryFile {
    path: String,
    size: u64,
    sha256: String,
}

#[derive(Debug, Clone)]
pub struct RuntimeLayout {
    resource_root: PathBuf,
    state_root: PathBuf,
    compose_path: PathBuf,
}

impl RuntimeLayout {
    pub fn from_signed_inventory(
        resource_dir: &Path,
        app_data_dir: &Path,
    ) -> Result<Self, RuntimeError> {
        let resource_root =
            fs::canonicalize(resource_dir).map_err(|_| RuntimeError::Unavailable)?;
        let inventory_bytes =
            fs::read(resource_root.join(INVENTORY_NAME)).map_err(|_| RuntimeError::Invalid)?;
        let inventory: RuntimeInventory =
            serde_json::from_slice(&inventory_bytes).map_err(|_| RuntimeError::Invalid)?;
        if inventory.schema_version != 1 || inventory.files.is_empty() {
            return Err(RuntimeError::Invalid);
        }

        let mut compose_path = None;
        for entry in inventory.files {
            if entry.sha256.len() != 64
                || !entry.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                return Err(RuntimeError::Invalid);
            }
            let relative = Path::new(&entry.path);
            if relative.is_absolute()
                || relative
                    .components()
                    .any(|component| !matches!(component, Component::Normal(_)))
            {
                return Err(RuntimeError::Invalid);
            }
            let candidate = resource_root.join(relative);
            let metadata = fs::symlink_metadata(&candidate).map_err(|_| RuntimeError::Invalid)?;
            if metadata.file_type().is_symlink()
                || !metadata.is_file()
                || metadata.len() != entry.size
            {
                return Err(RuntimeError::Invalid);
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
                if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Err(RuntimeError::Invalid);
                }
            }
            let canonical = fs::canonicalize(&candidate).map_err(|_| RuntimeError::Invalid)?;
            if !canonical.starts_with(&resource_root) {
                return Err(RuntimeError::Invalid);
            }
            let bytes = fs::read(&canonical).map_err(|_| RuntimeError::Invalid)?;
            if format!("{:x}", Sha256::digest(&bytes)) != entry.sha256.to_ascii_lowercase() {
                return Err(RuntimeError::Invalid);
            }
            if entry.path.replace('\\', "/") == "compose.yaml" {
                validate_loopback_compose(&bytes)?;
                compose_path = Some(canonical);
            }
        }
        let compose_path = compose_path.ok_or(RuntimeError::Invalid)?;
        let state_root = app_data_dir.join("Kingdoms of Veloria").join("LocalWorld");
        Ok(Self {
            resource_root,
            state_root,
            compose_path,
        })
    }

    pub fn resource_root(&self) -> &Path {
        &self.resource_root
    }
    pub fn state_root(&self) -> &Path {
        &self.state_root
    }
    pub fn compose_path(&self) -> &Path {
        &self.compose_path
    }
}

fn validate_loopback_compose(bytes: &[u8]) -> Result<(), RuntimeError> {
    let text = std::str::from_utf8(bytes).map_err(|_| RuntimeError::Invalid)?;
    for line in text
        .lines()
        .filter(|line| line.contains(':') && line.contains('"'))
    {
        if (line.contains(":3306")
            || line.contains(":6379")
            || line.contains(":33080")
            || line.contains(":33081"))
            && !line.contains("127.0.0.1:")
        {
            return Err(RuntimeError::Invalid);
        }
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeSecrets {
    database_root_password: String,
    database_password: String,
    instance_nonce: String,
}

impl std::fmt::Debug for RuntimeSecrets {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("RuntimeSecrets([REDACTED])")
    }
}

impl Zeroize for RuntimeSecrets {
    fn zeroize(&mut self) {
        self.database_root_password.zeroize();
        self.database_password.zeroize();
        self.instance_nonce.zeroize();
    }
}

impl RuntimeSecrets {
    pub fn instance_nonce(&self) -> &str {
        &self.instance_nonce
    }
    pub fn database_root_password(&self) -> &str {
        &self.database_root_password
    }
    pub fn database_password(&self) -> &str {
        &self.database_password
    }
    pub fn instance_id(&self) -> String {
        format!("{:x}", Sha256::digest(self.instance_nonce.as_bytes()))[..32].to_owned()
    }
}

pub struct RuntimeSecretsStore {
    path: PathBuf,
}

impl RuntimeSecretsStore {
    pub fn new(app_data_dir: &Path) -> Result<Self, RuntimeError> {
        let root = app_data_dir.join("Kingdoms of Veloria").join("LocalWorld");
        fs::create_dir_all(&root).map_err(|_| RuntimeError::Unavailable)?;
        Ok(Self {
            path: root.join(SECRETS_NAME),
        })
    }

    pub fn load_or_create(&self) -> Result<Zeroizing<RuntimeSecrets>, RuntimeError> {
        if self.path.exists() {
            if !self.has_current_user_only_acl()? {
                return Err(RuntimeError::Invalid);
            }
            let bytes =
                Zeroizing::new(fs::read(&self.path).map_err(|_| RuntimeError::Unavailable)?);
            return serde_json::from_slice(&bytes)
                .map(Zeroizing::new)
                .map_err(|_| RuntimeError::Invalid);
        }
        let secret = RuntimeSecrets {
            database_root_password: random_secret(),
            database_password: random_secret(),
            instance_nonce: random_secret(),
        };
        let bytes = Zeroizing::new(serde_json::to_vec(&secret).map_err(|_| RuntimeError::Invalid)?);
        write_current_user_only(&self.path, &bytes)?;
        Ok(Zeroizing::new(secret))
    }

    pub fn has_current_user_only_acl(&self) -> Result<bool, RuntimeError> {
        #[cfg(windows)]
        {
            verify_current_user_only_acl(&self.path)
        }
        #[cfg(not(windows))]
        {
            Ok(false)
        }
    }

    pub fn write_environment(&self, secrets: &RuntimeSecrets) -> Result<PathBuf, RuntimeError> {
        let environment_path = self.path.with_file_name("runtime.env");
        let contents = Zeroizing::new(
            format!(
                "VELORIA_DB_ROOT_PASSWORD={}\nVELORIA_DB_NAME=veloria_staff_alpha\nVELORIA_DB_USER=veloria_staff\nVELORIA_DB_PASSWORD={}\nVELORIA_INSTANCE_ID={}\nVELORIA_MARIADB_PORT=33306\nVELORIA_REDIS_PORT=36379\n",
                secrets.database_root_password(),
                secrets.database_password(),
                secrets.instance_id(),
            )
            .into_bytes(),
        );
        if environment_path.exists() {
            if !verify_current_user_only_acl(&environment_path)? {
                return Err(RuntimeError::Invalid);
            }
            let existing =
                Zeroizing::new(fs::read(&environment_path).map_err(|_| RuntimeError::Unavailable)?);
            if existing.as_slice() != contents.as_slice() {
                return Err(RuntimeError::Invalid);
            }
            return Ok(environment_path);
        }
        write_current_user_only(&environment_path, &contents)?;
        Ok(environment_path)
    }
}

fn random_secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

#[cfg(windows)]
fn write_current_user_only(path: &Path, bytes: &[u8]) -> Result<(), RuntimeError> {
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, GENERIC_WRITE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FlushFileBuffers, WriteFile, CREATE_NEW, FILE_ATTRIBUTE_NORMAL,
    };

    let descriptor = super::control::windows_pipe::current_user_security_descriptor()
        .map_err(|_| RuntimeError::Unavailable)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let wide = path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    unsafe {
        let handle = CreateFileW(
            wide.as_ptr(),
            GENERIC_WRITE,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            ptr::null_mut(),
        );
        let _ = LocalFree(descriptor);
        if handle == INVALID_HANDLE_VALUE {
            return Err(RuntimeError::Unavailable);
        }
        let mut written = 0_u32;
        let ok = WriteFile(
            handle,
            bytes.as_ptr(),
            bytes.len() as u32,
            &mut written,
            ptr::null_mut(),
        ) != 0
            && written as usize == bytes.len()
            && FlushFileBuffers(handle) != 0;
        CloseHandle(handle);
        if !ok {
            return Err(RuntimeError::Unavailable);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn verify_current_user_only_acl(path: &Path) -> Result<bool, RuntimeError> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
    };

    let wide = path
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut descriptor = ptr::null_mut();
    let status = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 {
        return Err(RuntimeError::Unavailable);
    }
    let mut sddl = ptr::null_mut();
    let mut length = 0_u32;
    let converted = unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor,
            1,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            &mut sddl,
            &mut length,
        )
    };
    if converted == 0 {
        unsafe { LocalFree(descriptor) };
        return Err(RuntimeError::Unavailable);
    }
    let text =
        unsafe { String::from_utf16_lossy(std::slice::from_raw_parts(sddl, length as usize)) };
    unsafe {
        LocalFree(sddl.cast());
        LocalFree(descriptor);
    }
    let sid = super::control::windows_pipe::current_user_sid_string()
        .map_err(|_| RuntimeError::Unavailable)?;
    Ok(text.starts_with("D:P") && text.matches("(A;").count() == 1 && text.contains(&sid))
}
