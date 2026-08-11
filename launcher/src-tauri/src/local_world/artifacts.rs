use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use async_trait::async_trait;

use super::contracts::{LocalComponentId, LocalComponentState, LocalWorldRemediationCode};
use super::process::OwnedProcess;
use super::supervisor::{LocalComponentAdapter, LocalWorldError, ProbeResult};

const MAX_HEADER_BYTES: usize = 16 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum ArtifactServerError {
    #[error("artifact_server_contract_invalid")]
    ContractInvalid,
    #[error("artifact_server_io_failed")]
    Io,
}

#[derive(Debug, Clone)]
pub struct ArtifactResource {
    route: String,
    path: PathBuf,
    content_type: String,
}

impl ArtifactResource {
    pub fn new(
        route: impl Into<String>,
        path: PathBuf,
        content_type: impl Into<String>,
    ) -> Result<Self, ArtifactServerError> {
        let route = route.into();
        let valid_route = route == "/manifest-v2.json"
            || route == "/manifest-v2.sig"
            || route.starts_with("/files/")
            || route.starts_with("/packages/");
        if !valid_route
            || route.contains("..")
            || route.contains('%')
            || route.ends_with('/')
            || !path.is_absolute()
        {
            return Err(ArtifactServerError::ContractInvalid);
        }
        let content_type = content_type.into();
        if content_type.is_empty() || content_type.contains(['\r', '\n']) {
            return Err(ArtifactServerError::ContractInvalid);
        }
        Ok(Self {
            route,
            path,
            content_type,
        })
    }
}

#[derive(Debug)]
struct LoadedResource {
    bytes: Vec<u8>,
    content_type: String,
}

pub struct LocalArtifactServer {
    address: SocketAddr,
    shutdown: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<()>>,
}

pub fn resources_from_routes(
    release_root: &std::path::Path,
    routes: &[String],
) -> Result<Vec<ArtifactResource>, ArtifactServerError> {
    let root = std::fs::canonicalize(release_root).map_err(|_| ArtifactServerError::ContractInvalid)?;
    routes.iter().map(|route| {
        let relative = route.strip_prefix('/').ok_or(ArtifactServerError::ContractInvalid)?;
        let path = std::fs::canonicalize(root.join(relative)).map_err(|_| ArtifactServerError::ContractInvalid)?;
        if !path.starts_with(&root) || !path.is_file() {
            return Err(ArtifactServerError::ContractInvalid);
        }
        let content_type = if route.ends_with(".json") { "application/json" }
            else if route.ends_with(".sig") { "application/octet-stream" }
            else if route.ends_with(".zip") { "application/zip" }
            else if route.ends_with(".yaml") { "application/yaml" }
            else { "application/octet-stream" };
        ArtifactResource::new(route.clone(), path, content_type)
    }).collect()
}

pub struct ArtifactServerAdapter {
    resources: Vec<ArtifactResource>,
    instance_nonce: String,
    server: Mutex<Option<LocalArtifactServer>>,
    client: reqwest::Client,
}

impl ArtifactServerAdapter {
    pub fn new(resources: Vec<ArtifactResource>, instance_nonce: String) -> Result<Self, ArtifactServerError> {
        if resources.is_empty() || instance_nonce.len() < 43 {
            return Err(ArtifactServerError::ContractInvalid);
        }
        Ok(Self {
            resources,
            instance_nonce,
            server: Mutex::new(None),
            client: reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(1))
                .timeout(std::time::Duration::from_secs(2))
                .build().map_err(|_| ArtifactServerError::ContractInvalid)?,
        })
    }

    async fn ready(&self) -> bool {
        self.client.get("http://127.0.0.1:33081/healthz")
            .header("x-veloria-local-instance", &self.instance_nonce)
            .send().await.is_ok_and(|response| response.status() == reqwest::StatusCode::OK)
    }
}

#[async_trait]
impl LocalComponentAdapter for ArtifactServerAdapter {
    fn component_id(&self) -> LocalComponentId { LocalComponentId::ArtifactServer }

    async fn probe(&self) -> ProbeResult {
        if self.ready().await { ProbeResult::ready() }
        else if tokio::net::TcpStream::connect(("127.0.0.1", 33081)).await.is_ok() {
            ProbeResult { state: LocalComponentState::NeedsAttention, remediation_code: Some(LocalWorldRemediationCode::ArtifactServerUnavailable) }
        } else { ProbeResult::stopped() }
    }

    async fn adopt(&self) -> Result<OwnedProcess, LocalWorldError> {
        if self.server.lock().await.is_some() && self.ready().await {
            Ok(OwnedProcess::managed("veloria-local-artifacts"))
        } else { Err(LocalWorldError::StartFailed) }
    }

    async fn start(&self) -> Result<OwnedProcess, LocalWorldError> {
        let server = LocalArtifactServer::start_on(
            "127.0.0.1:33081".parse().map_err(|_| LocalWorldError::StartFailed)?,
            self.resources.clone(),
            self.instance_nonce.clone(),
        ).await.map_err(|_| LocalWorldError::StartFailed)?;
        *self.server.lock().await = Some(server);
        Ok(OwnedProcess::managed("veloria-local-artifacts"))
    }

    async fn stop(&self, _process: OwnedProcess) -> Result<(), LocalWorldError> {
        if let Some(mut server) = self.server.lock().await.take() {
            server.stop().await.map_err(|_| LocalWorldError::StopFailed)?;
        }
        Ok(())
    }
}

impl LocalArtifactServer {
    pub async fn start_on(
        address: SocketAddr,
        resources: Vec<ArtifactResource>,
        instance_nonce: String,
    ) -> Result<Self, ArtifactServerError> {
        if !address.ip().is_loopback()
            || instance_nonce.len() < 43
            || !instance_nonce
                .bytes()
                .all(|value| value.is_ascii_alphanumeric() || value == b'-' || value == b'_')
        {
            return Err(ArtifactServerError::ContractInvalid);
        }
        let mut loaded = BTreeMap::new();
        for resource in resources {
            if loaded.contains_key(&resource.route) {
                return Err(ArtifactServerError::ContractInvalid);
            }
            let bytes = tokio::fs::read(&resource.path)
                .await
                .map_err(|_| ArtifactServerError::ContractInvalid)?;
            loaded.insert(
                resource.route,
                LoadedResource {
                    bytes,
                    content_type: resource.content_type,
                },
            );
        }
        let listener = TcpListener::bind(address)
            .await
            .map_err(|_| ArtifactServerError::Io)?;
        let address = listener.local_addr().map_err(|_| ArtifactServerError::Io)?;
        let resources = Arc::new(loaded);
        let nonce = Arc::new(instance_nonce);
        let (shutdown, mut receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut receiver => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break; };
                        let resources = Arc::clone(&resources);
                        let nonce = Arc::clone(&nonce);
                        tokio::spawn(async move {
                            let _ = serve_connection(stream, resources, nonce).await;
                        });
                    }
                }
            }
        });
        Ok(Self {
            address,
            shutdown: Some(shutdown),
            task: Some(task),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.address
    }

    pub async fn stop(&mut self) -> Result<(), ArtifactServerError> {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        if let Some(task) = self.task.take() {
            task.await.map_err(|_| ArtifactServerError::Io)?;
        }
        Ok(())
    }
}

async fn serve_connection(
    mut stream: TcpStream,
    resources: Arc<BTreeMap<String, LoadedResource>>,
    nonce: Arc<String>,
) -> Result<(), ArtifactServerError> {
    let mut request = Vec::with_capacity(1024);
    let mut chunk = [0_u8; 1024];
    loop {
        let read = stream
            .read(&mut chunk)
            .await
            .map_err(|_| ArtifactServerError::Io)?;
        if read == 0 {
            return Ok(());
        }
        request.extend_from_slice(&chunk[..read]);
        if request.len() > MAX_HEADER_BYTES {
            write_response(&mut stream, 431, "text/plain", b"", false).await?;
            return Ok(());
        }
        if request.windows(4).any(|value| value == b"\r\n\r\n") {
            break;
        }
    }
    let text = std::str::from_utf8(&request).map_err(|_| ArtifactServerError::ContractInvalid)?;
    let mut lines = text.split("\r\n");
    let mut parts = lines.next().unwrap_or_default().split(' ');
    let method = parts.next().unwrap_or_default();
    let route = parts.next().unwrap_or_default();
    if parts.next() != Some("HTTP/1.1") || parts.next().is_some() {
        write_response(&mut stream, 400, "text/plain", b"", false).await?;
        return Ok(());
    }
    if method != "GET" && method != "HEAD" {
        write_response(&mut stream, 405, "text/plain", b"", false).await?;
        return Ok(());
    }
    if route.contains("..") || route.contains('%') || route.contains('?') || route.contains('#') {
        write_response(&mut stream, 404, "text/plain", b"", method == "HEAD").await?;
        return Ok(());
    }
    if route == "/healthz" {
        let authenticated = lines.any(|line| {
            line.split_once(':').is_some_and(|(name, value)| {
                name.eq_ignore_ascii_case("x-veloria-local-instance")
                    && value.trim() == nonce.as_str()
            })
        });
        if authenticated {
            write_response(
                &mut stream,
                200,
                "application/json",
                br#"{"status":"ready"}"#,
                method == "HEAD",
            )
            .await?;
        } else {
            write_response(&mut stream, 403, "text/plain", b"", method == "HEAD").await?;
        }
        return Ok(());
    }
    if let Some(resource) = resources.get(route) {
        write_response(
            &mut stream,
            200,
            &resource.content_type,
            &resource.bytes,
            method == "HEAD",
        )
        .await?;
    } else {
        write_response(&mut stream, 404, "text/plain", b"", method == "HEAD").await?;
    }
    Ok(())
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    head: bool,
) -> Result<(), ArtifactServerError> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n\r\n",
        body.len()
    );
    stream
        .write_all(header.as_bytes())
        .await
        .map_err(|_| ArtifactServerError::Io)?;
    if !head {
        stream
            .write_all(body)
            .await
            .map_err(|_| ArtifactServerError::Io)?;
    }
    stream.shutdown().await.map_err(|_| ArtifactServerError::Io)
}
