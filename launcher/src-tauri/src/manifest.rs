use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
use globset::GlobBuilder;
use semver::Version;
use serde::{Deserialize, Serialize};

use crate::paths::{validate_manifest_path, validate_no_case_collisions};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorCode {
    ManifestSignatureMalformed,
    ManifestSignatureInvalid,
    ManifestJsonInvalid,
    ManifestSchemaUnsupported,
    ManifestSigningKeyUntrusted,
    ManifestExpired,
    LauncherVersionUnsupported,
    RuntimeUnsupported,
    ModProfileUnapproved,
    ManifestDownloadUrlUnapproved,
    ManifestPathUnsafe,
    ManifestPathCollision,
    ManifestIgnoredPathOverlap,
    ManifestPrerequisiteBundleInvalid,
    ManifestRuntimeBundleInvalid,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct LauncherError {
    code: ErrorCode,
    message: &'static str,
}

impl LauncherError {
    fn safe(code: ErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub fn code(&self) -> ErrorCode {
        self.code
    }
}

#[derive(Debug, Clone)]
pub struct TrustPolicy {
    pub accepted_schema_versions: BTreeSet<String>,
    pub accepted_signing_key_id: String,
    pub launcher_version: Version,
    pub public_key: VerifyingKey,
    pub allowed_download_hosts: BTreeSet<String>,
    pub allowed_download_ports: BTreeSet<u16>,
    pub allow_loopback_http: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerifiedManifest {
    pub schema_version: String,
    pub release_id: String,
    pub generated_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub minimum_launcher_version: String,
    pub runtime: RuntimeContract,
    pub game_server: GameServer,
    #[serde(default = "base_mod_profile_id")]
    pub mod_profile_id: String,
    pub authentication: Authentication,
    pub signing_key_id: String,
    pub policy_defaults: BTreeMap<String, PolicyDefaults>,
    pub assets: Vec<ManagedAsset>,
    #[serde(default)]
    pub prerequisite_bundles: Vec<PrerequisiteBundle>,
    #[serde(default)]
    pub runtime_bundles: Vec<RuntimeBundle>,
    pub compatibility_rules: Vec<CompatibilityRule>,
    pub ignored_patterns: Vec<String>,
}

fn base_mod_profile_id() -> String {
    "veloria-staff-alpha-base-v1".to_owned()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeContract {
    pub skyrim: String,
    pub skse: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameServer {
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Authentication {
    pub ticket_endpoint: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyDefaults {
    pub enforce_integrity: bool,
    pub block_on_mismatch: bool,
    pub auto_repair: bool,
    #[serde(default)]
    pub log_telemetry: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedAsset {
    pub id: String,
    pub name: String,
    pub version: String,
    pub path: String,
    pub policy: String,
    pub required: bool,
    pub download_url: String,
    pub redistribution: String,
    pub license_reference: String,
    pub sha256: String,
    pub size: u64,
    #[serde(default)]
    pub restart_required: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrerequisiteBundle {
    pub component_id: String,
    pub version: String,
    pub download_url: String,
    pub redistribution: String,
    pub source_revision: String,
    pub source_url: String,
    pub archive_sha256: String,
    pub archive_size: u64,
    pub files: Vec<PrerequisiteBundleFile>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrerequisiteBundleFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RuntimeBundle {
    pub component_id: String,
    pub download_url: String,
    #[serde(default)]
    pub entry_point: Option<String>,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompatibilityRule {
    pub id: String,
    pub name: String,
    pub paths: Vec<String>,
    pub method: String,
    pub severity: String,
    pub message: String,
    pub help_url: Option<String>,
}

pub fn verify_and_parse_manifest(
    manifest_bytes: &[u8],
    signature_bytes: &[u8],
    trust: &TrustPolicy,
    _now: DateTime<Utc>,
) -> Result<VerifiedManifest, LauncherError> {
    let signature = Signature::from_slice(signature_bytes).map_err(|_| {
        LauncherError::safe(
            ErrorCode::ManifestSignatureMalformed,
            "The manifest signature has an invalid format.",
        )
    })?;

    trust
        .public_key
        .verify_strict(manifest_bytes, &signature)
        .map_err(|_| {
            LauncherError::safe(
                ErrorCode::ManifestSignatureInvalid,
                "The launcher manifest could not be authenticated.",
            )
        })?;

    let manifest: VerifiedManifest = serde_json::from_slice(manifest_bytes).map_err(|_| {
        LauncherError::safe(
            ErrorCode::ManifestJsonInvalid,
            "The launcher manifest is not valid JSON.",
        )
    })?;

    if !trust
        .accepted_schema_versions
        .contains(&manifest.schema_version)
    {
        return Err(LauncherError::safe(
            ErrorCode::ManifestSchemaUnsupported,
            "This launcher does not support the manifest schema.",
        ));
    }

    if manifest.signing_key_id != trust.accepted_signing_key_id {
        return Err(LauncherError::safe(
            ErrorCode::ManifestSigningKeyUntrusted,
            "The manifest signing key is not trusted by this launcher.",
        ));
    }

    if manifest.expires_at <= _now {
        return Err(LauncherError::safe(
            ErrorCode::ManifestExpired,
            "The launcher manifest has expired.",
        ));
    }

    let minimum_launcher = Version::parse(&manifest.minimum_launcher_version).map_err(|_| {
        LauncherError::safe(
            ErrorCode::LauncherVersionUnsupported,
            "The manifest contains an invalid minimum launcher version.",
        )
    })?;
    if minimum_launcher > trust.launcher_version {
        return Err(LauncherError::safe(
            ErrorCode::LauncherVersionUnsupported,
            "A newer launcher version is required.",
        ));
    }

    if manifest.runtime.skyrim != "1.6.1170.0" || manifest.runtime.skse != "2.2.6" {
        return Err(LauncherError::safe(
            ErrorCode::RuntimeUnsupported,
            "The manifest targets an unsupported Skyrim or SKSE runtime.",
        ));
    }

    if manifest.mod_profile_id != "veloria-staff-alpha-base-v1" {
        return Err(LauncherError::safe(
            ErrorCode::ModProfileUnapproved,
            "The signed manifest selects an unapproved mod profile.",
        ));
    }

    for asset in &manifest.assets {
        validate_manifest_path(&asset.path).map_err(|_| {
            LauncherError::safe(
                ErrorCode::ManifestPathUnsafe,
                "The manifest contains an unsafe managed destination.",
            )
        })?;
        let parsed = url::Url::parse(&asset.download_url).map_err(|_| {
            LauncherError::safe(
                ErrorCode::ManifestDownloadUrlUnapproved,
                "A managed asset download URL is not approved.",
            )
        })?;
        let approved_scheme = parsed.scheme() == "https"
            || (trust.allow_loopback_http
                && parsed.scheme() == "http"
                && parsed.host_str().is_some_and(|host| {
                    host == "localhost"
                        || host
                            .parse::<std::net::IpAddr>()
                            .is_ok_and(|ip| ip.is_loopback())
                }));
        let approved = approved_scheme
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.host_str().is_some_and(|host| {
                trust
                    .allowed_download_hosts
                    .contains(&host.to_ascii_lowercase())
            })
            && parsed
                .port_or_known_default()
                .is_some_and(|port| trust.allowed_download_ports.contains(&port));
        if !approved {
            return Err(LauncherError::safe(
                ErrorCode::ManifestDownloadUrlUnapproved,
                "A managed asset download URL is not approved.",
            ));
        }
    }

    validate_prerequisite_bundles(&manifest, trust)?;
    validate_runtime_bundles(&manifest, trust)?;

    validate_no_case_collisions(manifest.assets.iter().map(|asset| asset.path.as_str())).map_err(
        |_| {
            LauncherError::safe(
                ErrorCode::ManifestPathCollision,
                "The manifest contains colliding managed destinations.",
            )
        },
    )?;

    for rule in &manifest.compatibility_rules {
        for path in &rule.paths {
            validate_manifest_path(path).map_err(|_| {
                LauncherError::safe(
                    ErrorCode::ManifestPathUnsafe,
                    "The manifest contains an unsafe compatibility path.",
                )
            })?;
        }
    }

    for pattern in &manifest.ignored_patterns {
        validate_manifest_path(pattern).map_err(|_| {
            LauncherError::safe(
                ErrorCode::ManifestPathUnsafe,
                "The manifest contains an unsafe ignored pattern.",
            )
        })?;
        let matcher = GlobBuilder::new(pattern)
            .case_insensitive(true)
            .literal_separator(true)
            .build()
            .map_err(|_| {
                LauncherError::safe(
                    ErrorCode::ManifestPathUnsafe,
                    "The manifest contains an invalid ignored pattern.",
                )
            })?
            .compile_matcher();
        if manifest
            .assets
            .iter()
            .any(|asset| matcher.is_match(&asset.path))
        {
            return Err(LauncherError::safe(
                ErrorCode::ManifestIgnoredPathOverlap,
                "An ignored pattern overlaps a managed destination.",
            ));
        }
    }

    Ok(manifest)
}

fn validate_prerequisite_bundles(
    manifest: &VerifiedManifest,
    trust: &TrustPolicy,
) -> Result<(), LauncherError> {
    const PINNED_REVISION: &str = "d85f18d808f877401c4e20484d2c2f6f73cf9caa";
    const SOURCE_URL: &str = "https://github.com/skyrim-multiplayer/skymp";
    const MAX_ARCHIVE_SIZE: u64 = 64 * 1024 * 1024;
    const REQUIRED_PATHS: [&str; 3] = [
        "Data/Platform/Plugins/skymp5-client.js",
        "Data/Platform/Plugins/skymp5-client-settings.txt",
        "Data/Veloria/Licenses/SkyMP.txt",
    ];

    if manifest.prerequisite_bundles.len() > 1 {
        return Err(invalid_prerequisite_bundle());
    }
    for bundle in &manifest.prerequisite_bundles {
        if bundle.component_id != "skymp-client"
            || bundle.redistribution != "gpl-3.0"
            || bundle.source_revision != PINNED_REVISION
            || bundle.source_url != SOURCE_URL
            || bundle.version.is_empty()
            || bundle.version.len() > 64
            || !bundle
                .version
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
            || bundle.archive_size == 0
            || bundle.archive_size > MAX_ARCHIVE_SIZE
            || !is_sha256(&bundle.archive_sha256)
            || bundle.files.len() != REQUIRED_PATHS.len()
        {
            return Err(invalid_prerequisite_bundle());
        }

        validate_approved_url(&bundle.download_url, trust)?;
        validate_no_case_collisions(bundle.files.iter().map(|file| file.path.as_str()))
            .map_err(|_| invalid_prerequisite_bundle())?;
        let actual_paths: BTreeSet<&str> =
            bundle.files.iter().map(|file| file.path.as_str()).collect();
        if actual_paths != BTreeSet::from(REQUIRED_PATHS) {
            return Err(invalid_prerequisite_bundle());
        }
        let mut total_output_size = 0_u64;
        for file in &bundle.files {
            validate_manifest_path(&file.path).map_err(|_| invalid_prerequisite_bundle())?;
            if file.size == 0 || file.size > MAX_ARCHIVE_SIZE || !is_sha256(&file.sha256) {
                return Err(invalid_prerequisite_bundle());
            }
            total_output_size = total_output_size
                .checked_add(file.size)
                .ok_or_else(invalid_prerequisite_bundle)?;
        }
        if total_output_size > MAX_ARCHIVE_SIZE {
            return Err(invalid_prerequisite_bundle());
        }
    }
    Ok(())
}

fn validate_runtime_bundles(
    manifest: &VerifiedManifest,
    trust: &TrustPolicy,
) -> Result<(), LauncherError> {
    const MAX_BUNDLE_SIZE: u64 = 128 * 1024 * 1024;
    const EXPECTED: [(&str, Option<&str>, &str); 3] = [
        (
            "local-world-compose",
            None,
            "/packages/local-world-compose.yaml",
        ),
        (
            "skymp-server",
            Some("server/dist_back/skymp5-server.js"),
            "/packages/skymp-server.zip",
        ),
        (
            "veloria-local-backend",
            Some("backend/dist/local-staff/server.js"),
            "/packages/veloria-local-backend.zip",
        ),
    ];

    if manifest.runtime_bundles.is_empty() {
        return Ok(());
    }
    if manifest.runtime_bundles.len() != EXPECTED.len() {
        return Err(invalid_runtime_bundle());
    }
    for (bundle, (component_id, entry_point, route)) in
        manifest.runtime_bundles.iter().zip(EXPECTED)
    {
        if bundle.component_id != component_id
            || bundle.entry_point.as_deref() != entry_point
            || bundle.size == 0
            || bundle.size > MAX_BUNDLE_SIZE
            || !is_sha256(&bundle.sha256)
        {
            return Err(invalid_runtime_bundle());
        }
        validate_approved_url(&bundle.download_url, trust)?;
        let parsed = url::Url::parse(&bundle.download_url).map_err(|_| invalid_runtime_bundle())?;
        if parsed.path() != route {
            return Err(invalid_runtime_bundle());
        }
    }
    Ok(())
}

fn validate_approved_url(url: &str, trust: &TrustPolicy) -> Result<(), LauncherError> {
    let parsed = url::Url::parse(url).map_err(|_| unapproved_download_url())?;
    let approved_scheme = parsed.scheme() == "https"
        || (trust.allow_loopback_http
            && parsed.scheme() == "http"
            && parsed.host_str().is_some_and(|host| {
                host == "localhost"
                    || host
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback())
            }));
    let approved = approved_scheme
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed.host_str().is_some_and(|host| {
            trust
                .allowed_download_hosts
                .contains(&host.to_ascii_lowercase())
        })
        && parsed
            .port_or_known_default()
            .is_some_and(|port| trust.allowed_download_ports.contains(&port));
    if approved {
        Ok(())
    } else {
        Err(unapproved_download_url())
    }
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn invalid_prerequisite_bundle() -> LauncherError {
    LauncherError::safe(
        ErrorCode::ManifestPrerequisiteBundleInvalid,
        "The signed prerequisite package is invalid.",
    )
}

fn invalid_runtime_bundle() -> LauncherError {
    LauncherError::safe(
        ErrorCode::ManifestRuntimeBundleInvalid,
        "The signed local-world runtime package is invalid.",
    )
}

fn unapproved_download_url() -> LauncherError {
    LauncherError::safe(
        ErrorCode::ManifestDownloadUrlUnapproved,
        "A managed asset download URL is not approved.",
    )
}
