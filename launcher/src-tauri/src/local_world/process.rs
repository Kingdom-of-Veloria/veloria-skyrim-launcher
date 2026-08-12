use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread::JoinHandle;

use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DirectProcessError {
    #[error("local_world_executable_invalid")]
    InvalidExecutable,
    #[error("local_world_process_start_failed")]
    StartFailed,
}

pub struct OwnedProcess {
    child: Option<Child>,
    adopted_process: Option<isize>,
    log_threads: Vec<JoinHandle<()>>,
    pid: u32,
    creation_fingerprint: String,
    ownership_marker: String,
}

impl std::fmt::Debug for OwnedProcess {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("OwnedProcess([REDACTED])")
    }
}

impl OwnedProcess {
    pub fn for_test(marker: &str) -> Self {
        Self::managed(marker)
    }

    pub fn managed(marker: &str) -> Self {
        Self {
            child: None,
            adopted_process: None,
            log_threads: Vec::new(),
            pid: 0,
            creation_fingerprint: Uuid::new_v4().to_string(),
            ownership_marker: marker.to_owned(),
        }
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn terminate(mut self) -> Result<(), DirectProcessError> {
        if let Some(mut child) = self.child.take() {
            if child.try_wait().map_err(|_| DirectProcessError::StartFailed)?.is_none() {
                child.kill().map_err(|_| DirectProcessError::StartFailed)?;
            }
            child.wait().map_err(|_| DirectProcessError::StartFailed)?;
        }
        #[cfg(windows)]
        if let Some(raw) = self.adopted_process.take() {
            use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
            use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject, INFINITE};
            let handle = raw as windows_sys::Win32::Foundation::HANDLE;
            let already_exited = unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0;
            let terminated = already_exited || unsafe { TerminateProcess(handle, 0) } != 0;
            if terminated && !already_exited { unsafe { WaitForSingleObject(handle, INFINITE) }; }
            unsafe { CloseHandle(handle) };
            if !terminated { return Err(DirectProcessError::StartFailed); }
        }
        for thread in self.log_threads.drain(..) {
            let _ = thread.join();
        }
        Ok(())
    }


    #[cfg(windows)]
    pub fn adopt(pid: u32, ownership_marker: String) -> Result<Self, DirectProcessError> {
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_TERMINATE};
        const SYNCHRONIZE_ACCESS: u32 = 0x0010_0000;
        if pid == 0 { return Err(DirectProcessError::StartFailed); }
        let handle = unsafe { OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE_ACCESS, 0, pid) };
        if handle.is_null() { return Err(DirectProcessError::StartFailed); }
        Ok(Self {
            child: None,
            adopted_process: Some(handle as isize),
            log_threads: Vec::new(),
            pid,
            creation_fingerprint: Uuid::new_v4().to_string(),
            ownership_marker,
        })
    }

    #[cfg(not(windows))]
    pub fn adopt(_pid: u32, _ownership_marker: String) -> Result<Self, DirectProcessError> {
        Err(DirectProcessError::StartFailed)
    }
}

pub fn validate_direct_executable(executable: impl AsRef<Path>) -> Result<(), DirectProcessError> {
    let path = executable.as_ref();
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if matches!(
        extension.to_ascii_lowercase().as_str(),
        "cmd" | "bat" | "ps1"
    ) {
        return Err(DirectProcessError::InvalidExecutable);
    }
    Ok(())
}

#[cfg(windows)]
pub fn expected_process_is_running(pid: u32, expected_executable: &Path) -> bool {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const SYNCHRONIZE_ACCESS: u32 = 0x0010_0000;
    if pid == 0 { return false; }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE_ACCESS, 0, pid) };
    if handle.is_null() { return false; }
    let running = unsafe { WaitForSingleObject(handle, 0) } != WAIT_OBJECT_0;
    let mut buffer = vec![0_u16; 32_768];
    let mut length = buffer.len() as u32;
    let queried = running && unsafe {
        QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length)
    } != 0;
    unsafe { CloseHandle(handle) };
    if !queried { return false; }
    let actual = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length as usize]));
    let Ok(actual) = std::fs::canonicalize(actual) else { return false; };
    let Ok(expected) = std::fs::canonicalize(expected_executable) else { return false; };
    actual == expected
}

#[cfg(not(windows))]
pub fn expected_process_is_running(_pid: u32, _expected_executable: &Path) -> bool { false }

#[cfg(windows)]
pub fn loopback_tcp_listener_pid(port: u16) -> Option<u32> {
    use std::mem::size_of;
    use std::net::Ipv4Addr;
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;

    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    let mut size = 0_u32;
    let sizing = unsafe {
        GetExtendedTcpTable(
            std::ptr::null_mut(), &mut size, 0, u32::from(AF_INET),
            TCP_TABLE_OWNER_PID_LISTENER, 0,
        )
    };
    if size == 0 || !matches!(sizing, 0 | ERROR_INSUFFICIENT_BUFFER) {
        return None;
    }
    let word_size = size_of::<usize>();
    let mut buffer = vec![0_usize; (size as usize + word_size - 1) / word_size];
    if unsafe {
        GetExtendedTcpTable(
            buffer.as_mut_ptr().cast(), &mut size, 0, u32::from(AF_INET),
            TCP_TABLE_OWNER_PID_LISTENER, 0,
        )
    } != 0
    {
        return None;
    }
    let table = unsafe { &*(buffer.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>()) };
    let rows = unsafe { std::slice::from_raw_parts(table.table.as_ptr(), table.dwNumEntries as usize) };
    rows.iter()
        .find(|row| {
            u16::from_be(row.dwLocalPort as u16) == port
                && Ipv4Addr::from(u32::from_be(row.dwLocalAddr)).is_loopback()
        })
        .map(|row| row.dwOwningPid)
}

#[cfg(not(windows))]
pub fn loopback_tcp_listener_pid(_port: u16) -> Option<u32> { None }

pub fn spawn_detached(
    executable: &Path,
    fixed_args: &[String],
    ownership_marker: String,
) -> Result<OwnedProcess, DirectProcessError> {
    spawn_detached_in(executable, fixed_args, ownership_marker, None)
}

pub fn spawn_detached_in(
    executable: &Path,
    fixed_args: &[String],
    ownership_marker: String,
    working_directory: Option<&Path>,
) -> Result<OwnedProcess, DirectProcessError> {
    validate_direct_executable(executable)?;
    let mut command = Command::new(executable);
    command
        .args(fixed_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(directory) = working_directory {
        command.current_dir(directory);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    let child = command
        .spawn()
        .map_err(|_| DirectProcessError::StartFailed)?;
    Ok(OwnedProcess {
        pid: child.id(),
        child: Some(child),
        adopted_process: None,
        log_threads: Vec::new(),
        creation_fingerprint: Uuid::new_v4().to_string(),
        ownership_marker,
    })
}

pub fn spawn_detached_in_with_environment_and_logs(
    executable: &Path,
    fixed_args: &[String],
    ownership_marker: String,
    working_directory: &Path,
    environment: &BTreeMap<String, String>,
    log_directory: &Path,
) -> Result<OwnedProcess, DirectProcessError> {
    spawn_detached_in_with_environment_and_named_logs(
        executable, fixed_args, ownership_marker, working_directory, environment, log_directory, "skymp",
    )
}

pub fn spawn_detached_in_with_environment_and_named_logs(
    executable: &Path,
    fixed_args: &[String],
    ownership_marker: String,
    working_directory: &Path,
    environment: &BTreeMap<String, String>,
    log_directory: &Path,
    log_stem: &str,
) -> Result<OwnedProcess, DirectProcessError> {
    validate_direct_executable(executable)?;
    if log_stem.is_empty() || !log_stem.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'-') {
        return Err(DirectProcessError::InvalidExecutable);
    }
    if environment.iter().any(|(name, value)| {
        !name.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
            || value.contains(['\r', '\n', '\0'])
    }) {
        return Err(DirectProcessError::InvalidExecutable);
    }
    fs::create_dir_all(log_directory).map_err(|_| DirectProcessError::StartFailed)?;
    let mut command = Command::new(executable);
    command
        .args(fixed_args)
        .current_dir(working_directory)
        .env_clear()
        .envs(environment)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for inherited in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(inherited) {
            command.env(inherited, value);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|_| DirectProcessError::StartFailed)?;
    let stdout = child.stdout.take().ok_or(DirectProcessError::StartFailed)?;
    let stderr = child.stderr.take().ok_or(DirectProcessError::StartFailed)?;
    let stdout_path = log_directory.join(format!("{log_stem}.stdout.log"));
    let stderr_path = log_directory.join(format!("{log_stem}.stderr.log"));
    let log_threads = vec![
        std::thread::spawn(move || copy_sanitized_log(stdout, &stdout_path)),
        std::thread::spawn(move || copy_sanitized_log(stderr, &stderr_path)),
    ];
    Ok(OwnedProcess {
        pid: child.id(), child: Some(child), log_threads,
        adopted_process: None,
        creation_fingerprint: Uuid::new_v4().to_string(), ownership_marker,
    })
}

fn copy_sanitized_log(reader: impl std::io::Read, path: &Path) {
    for line in BufReader::new(reader).lines().map_while(Result::ok) {
        let sanitized = sanitize_log_line(&line);
        if let Ok(mut file) = open_rotating_log(path, sanitized.len() as u64 + 1) {
            let _ = writeln!(file, "{sanitized}");
        }
    }
}

fn sanitize_log_line(line: &str) -> String {
    let lowered = line.to_ascii_lowercase();
    if ["secret", "password", "credential", "authorization", "token"]
        .iter().any(|needle| lowered.contains(needle))
        || line.as_bytes().windows(3).any(|window| window[1] == b':' && (window[2] == b'\\' || window[2] == b'/'))
    {
        "[REDACTED]".to_owned()
    } else {
        line.chars().take(2_048).collect()
    }
}

fn open_rotating_log(path: &Path, incoming: u64) -> Result<File, std::io::Error> {
    const MAX_BYTES: u64 = 1_048_576;
    if fs::metadata(path).map(|value| value.len() + incoming > MAX_BYTES).unwrap_or(false) {
        let rotated = path.with_extension("log.1");
        let _ = fs::remove_file(&rotated);
        fs::rename(path, rotated)?;
    }
    OpenOptions::new().create(true).append(true).open(path)
}

pub fn run_direct_in(
    executable: &Path,
    fixed_args: &[String],
    working_directory: &Path,
) -> Result<(), DirectProcessError> {
    validate_direct_executable(executable)?;
    let status = Command::new(executable)
        .args(fixed_args)
        .current_dir(working_directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| DirectProcessError::StartFailed)?;
    if !status.success() {
        return Err(DirectProcessError::StartFailed);
    }
    Ok(())
}

pub fn run_direct_in_with_environment(
    executable: &Path,
    fixed_args: &[String],
    working_directory: &Path,
    environment: &BTreeMap<String, String>,
) -> Result<(), DirectProcessError> {
    validate_direct_executable(executable)?;
    if environment.iter().any(|(name, value)| {
        !name.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
            || value.contains(['\r', '\n', '\0'])
    }) {
        return Err(DirectProcessError::InvalidExecutable);
    }
    let mut command = Command::new(executable);
    command.args(fixed_args).current_dir(working_directory).env_clear().envs(environment)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    for inherited in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(inherited) { command.env(inherited, value); }
    }
    let status = command.status().map_err(|_| DirectProcessError::StartFailed)?;
    if !status.success() { return Err(DirectProcessError::StartFailed); }
    Ok(())
}

impl Drop for OwnedProcess {
    fn drop(&mut self) {
        let _ = (&self.creation_fingerprint, &self.ownership_marker);
    }
}
