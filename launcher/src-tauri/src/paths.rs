use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathErrorCode {
    UnsafeManifestPath,
    InstallationRootUnavailable,
    PathEscapesRoot,
    CaseCollision,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct PathError {
    code: PathErrorCode,
    message: &'static str,
}

impl PathError {
    fn safe(code: PathErrorCode, message: &'static str) -> Self {
        Self { code, message }
    }

    pub fn code(&self) -> PathErrorCode {
        self.code
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedManifestPath {
    normalized: String,
    segments: Vec<String>,
}

impl ValidatedManifestPath {
    pub fn as_str(&self) -> &str {
        &self.normalized
    }
}

pub fn validate_manifest_path(value: &str) -> Result<ValidatedManifestPath, PathError> {
    let invalid_prefix = value.starts_with('/')
        || value.starts_with("//")
        || value
            .as_bytes()
            .get(1)
            .is_some_and(|second| *second == b':');
    if value.is_empty()
        || value.contains('\0')
        || value.contains('\\')
        || value.contains(':')
        || value.ends_with('/')
        || invalid_prefix
    {
        return Err(unsafe_manifest_path());
    }

    let segments: Vec<String> = value.split('/').map(str::to_owned).collect();
    if segments
        .iter()
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(unsafe_manifest_path());
    }

    Ok(ValidatedManifestPath {
        normalized: value.to_owned(),
        segments,
    })
}

pub fn validate_no_case_collisions<I, S>(paths: I) -> Result<(), PathError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = BTreeSet::new();
    for path in paths {
        let validated = validate_manifest_path(path.as_ref())?;
        let key = validated.as_str().to_lowercase();
        if !seen.insert(key) {
            return Err(PathError::safe(
                PathErrorCode::CaseCollision,
                "Two managed destinations collide on Windows.",
            ));
        }
    }
    Ok(())
}

pub fn resolve_managed_path(game_root: &Path, manifest_path: &str) -> Result<PathBuf, PathError> {
    let relative = validate_manifest_path(manifest_path)?;
    let canonical_root = fs::canonicalize(game_root).map_err(|_| {
        PathError::safe(
            PathErrorCode::InstallationRootUnavailable,
            "The selected installation directory is unavailable.",
        )
    })?;

    if !canonical_root.is_dir() {
        return Err(PathError::safe(
            PathErrorCode::InstallationRootUnavailable,
            "The selected installation directory is unavailable.",
        ));
    }

    let mut resolved = canonical_root.clone();
    for (index, segment) in relative.segments.iter().enumerate() {
        let candidate = resolved.join(segment);
        if !candidate.exists() {
            for remaining in &relative.segments[index..] {
                resolved.push(remaining);
            }
            if !path_is_within(&canonical_root, &resolved) {
                return Err(path_escape());
            }
            return Ok(resolved);
        }

        let metadata = fs::symlink_metadata(&candidate).map_err(|_| path_escape())?;
        let canonical_candidate =
            if metadata.file_type().is_symlink() || is_reparse_point(&metadata) {
                fs::canonicalize(&candidate).map_err(|_| path_escape())?
            } else {
                fs::canonicalize(&candidate).map_err(|_| path_escape())?
            };

        if !path_is_within(&canonical_root, &canonical_candidate) {
            return Err(path_escape());
        }
        resolved = canonical_candidate;
    }

    Ok(resolved)
}

fn unsafe_manifest_path() -> PathError {
    PathError::safe(
        PathErrorCode::UnsafeManifestPath,
        "The manifest contains an unsafe relative path.",
    )
}

fn path_escape() -> PathError {
    PathError::safe(
        PathErrorCode::PathEscapesRoot,
        "A managed destination escapes the selected installation.",
    )
}

#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_metadata: &fs::Metadata) -> bool {
    false
}

#[cfg(windows)]
fn path_is_within(root: &Path, candidate: &Path) -> bool {
    let root_components: Vec<String> = root
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    let candidate_components: Vec<String> = candidate
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_lowercase())
        .collect();
    candidate_components.starts_with(&root_components)
}

#[cfg(not(windows))]
fn path_is_within(root: &Path, candidate: &Path) -> bool {
    candidate.starts_with(root)
}
