use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;
use thiserror::Error;
use zeroize::Zeroizing;

use super::contracts::{LocalWorldIntent, LocalWorldRequest, LocalWorldSnapshot};

pub const MAX_CONTROL_FRAME_BYTES: usize = 16 * 1024;
pub const CONTROL_SCHEMA_VERSION: u32 = 1;
pub const CONTROL_PIPE_NAME: &str = r"\\.\pipe\KingdomsOfVeloria-LocalWorld-v1";

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum LocalWorldControlError {
    #[error("local_world_control_invalid")]
    Invalid,
    #[error("local_world_control_unauthorized")]
    Unauthorized,
    #[error("local_world_control_unavailable")]
    Unavailable,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AuthenticatedControlRequest {
    schema_version: u32,
    intent: LocalWorldIntent,
    instance_nonce: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OutboundControlRequest<'a> {
    schema_version: u32,
    intent: LocalWorldIntent,
    instance_nonce: &'a str,
}

pub fn decode_control_request(
    frame: &[u8],
    expected_nonce: &str,
) -> Result<LocalWorldRequest, LocalWorldControlError> {
    if frame.len() > MAX_CONTROL_FRAME_BYTES {
        return Err(LocalWorldControlError::Invalid);
    }
    let request: AuthenticatedControlRequest =
        serde_json::from_slice(frame).map_err(|_| LocalWorldControlError::Invalid)?;
    if request.schema_version != CONTROL_SCHEMA_VERSION {
        return Err(LocalWorldControlError::Invalid);
    }
    if !constant_time_equal(request.instance_nonce.as_bytes(), expected_nonce.as_bytes()) {
        return Err(LocalWorldControlError::Unauthorized);
    }
    Ok(LocalWorldRequest {
        schema_version: request.schema_version,
        intent: request.intent,
    })
}

pub fn encode_control_request(
    intent: LocalWorldIntent,
    instance_nonce: &str,
) -> Result<Vec<u8>, LocalWorldControlError> {
    let frame = serde_json::to_vec(&OutboundControlRequest {
        schema_version: CONTROL_SCHEMA_VERSION,
        intent,
        instance_nonce,
    })
    .map_err(|_| LocalWorldControlError::Invalid)?;
    if frame.len() > MAX_CONTROL_FRAME_BYTES {
        return Err(LocalWorldControlError::Invalid);
    }
    Ok(frame)
}

pub fn decode_control_response(frame: &[u8]) -> Result<LocalWorldSnapshot, LocalWorldControlError> {
    if frame.len() > MAX_CONTROL_FRAME_BYTES {
        return Err(LocalWorldControlError::Invalid);
    }
    let snapshot: LocalWorldSnapshot =
        serde_json::from_slice(frame).map_err(|_| LocalWorldControlError::Invalid)?;
    snapshot
        .validate()
        .map_err(|_| LocalWorldControlError::Invalid)?;
    Ok(snapshot)
}

fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        })
        == 0
}

#[derive(Clone)]
pub struct LocalWorldControlClient {
    instance_nonce: Arc<Zeroizing<String>>,
    sidecar_executable: Option<Arc<PathBuf>>,
}

impl std::fmt::Debug for LocalWorldControlClient {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("LocalWorldControlClient([REDACTED])")
    }
}

impl LocalWorldControlClient {
    pub fn new(instance_nonce: String) -> Result<Self, LocalWorldControlError> {
        if instance_nonce.len() < 32 || instance_nonce.len() > 256 {
            return Err(LocalWorldControlError::Invalid);
        }
        Ok(Self {
            instance_nonce: Arc::new(Zeroizing::new(instance_nonce)),
            sidecar_executable: None,
        })
    }

    pub fn with_sidecar(
        instance_nonce: String,
        sidecar_executable: PathBuf,
    ) -> Result<Self, LocalWorldControlError> {
        if sidecar_executable.file_name().and_then(|value| value.to_str()) != Some("local-world-host.exe") {
            return Err(LocalWorldControlError::Invalid);
        }
        let mut client = Self::new(instance_nonce)?;
        client.sidecar_executable = Some(Arc::new(sidecar_executable));
        Ok(client)
    }

    pub async fn request(
        &self,
        intent: LocalWorldIntent,
    ) -> Result<LocalWorldSnapshot, LocalWorldControlError> {
        let frame = encode_control_request(intent, self.instance_nonce.as_str())?;
        #[cfg(windows)]
        let response = match windows_pipe::exchange(&frame).await {
            Ok(response) => response,
            Err(LocalWorldControlError::Unavailable) if self.sidecar_executable.is_some() => {
                static START_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
                let _guard = START_LOCK.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
                if let Ok(response) = windows_pipe::exchange(&frame).await {
                    response
                } else {
                    let executable = self.sidecar_executable.as_ref().ok_or(LocalWorldControlError::Unavailable)?;
                    let process = super::process::spawn_detached(executable, &[], "veloria-local-world-host".to_owned())
                        .map_err(|_| LocalWorldControlError::Unavailable)?;
                    drop(process);
                    tokio::time::timeout(Duration::from_secs(10), async {
                        loop {
                            if let Ok(response) = windows_pipe::exchange(&frame).await { return response; }
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }).await.map_err(|_| LocalWorldControlError::Unavailable)?
                }
            }
            Err(error) => return Err(error),
        };
        #[cfg(not(windows))]
        let response = return Err(LocalWorldControlError::Unavailable);
        decode_control_response(&response)
    }
}

#[cfg(windows)]
pub mod windows_pipe {
    use std::ffi::c_void;
    use std::future::Future;
    use std::mem::size_of;
    use std::ptr;

    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    use super::{LocalWorldControlError, CONTROL_PIPE_NAME, MAX_CONTROL_FRAME_BYTES};

    pub async fn exchange(frame: &[u8]) -> Result<Vec<u8>, LocalWorldControlError> {
        if frame.len() > MAX_CONTROL_FRAME_BYTES {
            return Err(LocalWorldControlError::Invalid);
        }
        let mut client = ClientOptions::new()
            .open(CONTROL_PIPE_NAME)
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        client
            .write_u32_le(frame.len() as u32)
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        client
            .write_all(frame)
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        client
            .flush()
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        read_frame(&mut client).await
    }

    pub async fn serve_one<F, Fut>(handler: F) -> Result<(), LocalWorldControlError>
    where
        F: FnOnce(Vec<u8>) -> Fut,
        Fut: Future<Output = Result<Vec<u8>, LocalWorldControlError>>,
    {
        let server = create_current_user_server()?;
        server
            .connect()
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        let mut server = server;
        let request = read_frame(&mut server).await?;
        let response = handler(request).await?;
        if response.len() > MAX_CONTROL_FRAME_BYTES {
            return Err(LocalWorldControlError::Invalid);
        }
        server
            .write_u32_le(response.len() as u32)
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        server
            .write_all(&response)
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        server
            .flush()
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        Ok(())
    }

    async fn read_frame<R: AsyncRead + Unpin>(
        reader: &mut R,
    ) -> Result<Vec<u8>, LocalWorldControlError> {
        let length = reader
            .read_u32_le()
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)? as usize;
        if length > MAX_CONTROL_FRAME_BYTES {
            return Err(LocalWorldControlError::Invalid);
        }
        let mut frame = vec![0_u8; length];
        reader
            .read_exact(&mut frame)
            .await
            .map_err(|_| LocalWorldControlError::Unavailable)?;
        Ok(frame)
    }

    fn create_current_user_server() -> Result<NamedPipeServer, LocalWorldControlError> {
        let descriptor = current_user_security_descriptor()?;
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let result = unsafe {
            ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    CONTROL_PIPE_NAME,
                    (&mut attributes as *mut SECURITY_ATTRIBUTES).cast::<c_void>(),
                )
        };
        let _ = unsafe { LocalFree(descriptor) };
        result.map_err(|_| LocalWorldControlError::Unavailable)
    }

    pub(crate) fn current_user_security_descriptor() -> Result<*mut c_void, LocalWorldControlError> {
        unsafe {
            let sid = current_user_sid_string()?;
            let sddl = format!("D:P(A;;GA;;;{sid})");
            let wide = sddl.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
            let mut descriptor = ptr::null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            ) == 0
            {
                return Err(LocalWorldControlError::Unavailable);
            }
            Ok(descriptor)
        }
    }

    pub(crate) fn current_user_sid_string() -> Result<String, LocalWorldControlError> {
        unsafe {
            let mut token = ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return Err(LocalWorldControlError::Unavailable);
            }
            let mut required = 0_u32;
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut required);
            if required == 0 {
                CloseHandle(token);
                return Err(LocalWorldControlError::Unavailable);
            }
            let mut buffer = vec![0_u8; required as usize];
            if GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                required,
                &mut required,
            ) == 0
            {
                CloseHandle(token);
                return Err(LocalWorldControlError::Unavailable);
            }
            CloseHandle(token);
            let token_user = &*(buffer.as_ptr().cast::<TOKEN_USER>());
            let mut sid_string = ptr::null_mut();
            if ConvertSidToStringSidW(token_user.User.Sid, &mut sid_string) == 0 {
                return Err(LocalWorldControlError::Unavailable);
            }
            let length = (0..)
                .take_while(|index| *sid_string.add(*index) != 0)
                .count();
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(sid_string, length));
            let _ = LocalFree(sid_string.cast());
            Ok(sid)
        }
    }
}
