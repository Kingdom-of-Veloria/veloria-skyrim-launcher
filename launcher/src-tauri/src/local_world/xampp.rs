use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;

use super::contracts::LocalComponentId;
use super::process::{run_direct_in, spawn_detached_in, OwnedProcess};
use super::supervisor::{LocalComponentAdapter, LocalWorldError, ProbeResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum XamppErrorCode {
    InstallationUnavailable,
    InstallationInvalid,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct XamppError {
    code: XamppErrorCode,
    message: &'static str,
}

impl XamppError {
    fn safe(code: XamppErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub fn code(&self) -> XamppErrorCode {
        self.code
    }
}

#[derive(Debug, Clone)]
pub struct XamppLayout {
    root: PathBuf,
    mysqld: PathBuf,
    mysql: PathBuf,
    mysqladmin: PathBuf,
    config: PathBuf,
}

impl XamppLayout {
    pub fn from_root(root: &Path) -> Result<Self, XamppError> {
        let root = std::fs::canonicalize(root).map_err(|_| unavailable())?;
        let mysqld = root.join("mysql/bin/mysqld.exe");
        let mysql = root.join("mysql/bin/mysql.exe");
        let mysqladmin = root.join("mysql/bin/mysqladmin.exe");
        let config = root.join("mysql/bin/my.ini");
        if [&mysqld, &mysql, &mysqladmin, &config]
            .iter()
            .any(|path| !path.is_file() || !path.starts_with(&root))
        {
            return Err(unavailable());
        }
        Ok(Self {
            root,
            mysqld,
            mysql,
            mysqladmin,
            config,
        })
    }

    pub const fn port(&self) -> u16 {
        3306
    }
    pub fn mysqld(&self) -> &Path {
        &self.mysqld
    }
    pub fn mysql(&self) -> &Path {
        &self.mysql
    }
    pub fn mysqladmin(&self) -> &Path {
        &self.mysqladmin
    }
    pub fn config(&self) -> &Path {
        &self.config
    }
    fn working_directory(&self) -> PathBuf {
        self.root.join("mysql/bin")
    }
}

pub struct XamppMariaDbAdapter {
    layout: Arc<XamppLayout>,
    database_password: String,
}

impl XamppMariaDbAdapter {
    pub fn new(layout: XamppLayout, database_password: String) -> Result<Self, XamppError> {
        if database_password.len() != 64
            || !database_password.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(XamppError::safe(
                XamppErrorCode::InstallationInvalid,
                "The local database identity is invalid.",
            ));
        }
        Ok(Self {
            layout: Arc::new(layout),
            database_password,
        })
    }

    async fn tcp_ready(&self) -> bool {
        tokio::time::timeout(
            Duration::from_secs(1),
            tokio::net::TcpStream::connect(("127.0.0.1", self.layout.port())),
        )
        .await
        .is_ok_and(|result| result.is_ok())
    }

    fn initialize_database(&self) -> Result<(), LocalWorldError> {
        let escaped_password = self.database_password.replace('\'', "''");
        let sql = format!(
            "CREATE DATABASE IF NOT EXISTS veloria_staff_alpha CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS 'veloria_staff'@'127.0.0.1' IDENTIFIED BY '{escaped_password}'; ALTER USER 'veloria_staff'@'127.0.0.1' IDENTIFIED BY '{escaped_password}'; GRANT ALL PRIVILEGES ON veloria_staff_alpha.* TO 'veloria_staff'@'127.0.0.1'; FLUSH PRIVILEGES;"
        );
        let mut child = Command::new(self.layout.mysql())
            .args([
                "--protocol=tcp",
                "--host=127.0.0.1",
                "--port=3306",
                "--user=root",
            ])
            .current_dir(self.layout.working_directory())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| LocalWorldError::StartFailed)?;
        child
            .stdin
            .take()
            .ok_or(LocalWorldError::StartFailed)?
            .write_all(sql.as_bytes())
            .map_err(|_| LocalWorldError::StartFailed)?;
        if child.wait().map_err(|_| LocalWorldError::StartFailed)?.success() {
            Ok(())
        } else {
            Err(LocalWorldError::StartFailed)
        }
    }
}

#[async_trait]
impl LocalComponentAdapter for XamppMariaDbAdapter {
    fn component_id(&self) -> LocalComponentId {
        LocalComponentId::MariaDb
    }

    async fn probe(&self) -> ProbeResult {
        if self.tcp_ready().await {
            ProbeResult::ready()
        } else {
            ProbeResult::stopped()
        }
    }

    async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
        self.initialize_database()?;
        Ok(OwnedProcess::managed("external-xampp-mariadb"))
    }

    async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
        let args = vec![
            format!("--defaults-file={}", self.layout.config.display()),
            "--standalone".to_owned(),
            "--console".to_owned(),
        ];
        let process = spawn_detached_in(
            self.layout.mysqld(),
            &args,
            "veloria-xampp-mariadb".to_owned(),
            Some(&self.layout.working_directory()),
        )
        .map_err(|_| LocalWorldError::StartFailed)?;
        let ready = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if self.tcp_ready().await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        if ready.is_err() {
            let _ = process.terminate();
            return Err(LocalWorldError::StartFailed);
        }
        self.initialize_database()?;
        Ok(process)
    }

    async fn stop(&self, process: OwnedProcess) -> Result<(), LocalWorldError> {
        if process.pid() == 0 {
            return Ok(());
        }
        run_direct_in(
            self.layout.mysqladmin(),
            &["--protocol=tcp".to_owned(), "--host=127.0.0.1".to_owned(), "--port=3306".to_owned(), "--user=root".to_owned(), "shutdown".to_owned()],
            &self.layout.working_directory(),
        )
        .map_err(|_| LocalWorldError::StopFailed)
    }
}

fn unavailable() -> XamppError {
    XamppError::safe(
        XamppErrorCode::InstallationUnavailable,
        "XAMPP MariaDB is not available.",
    )
}
