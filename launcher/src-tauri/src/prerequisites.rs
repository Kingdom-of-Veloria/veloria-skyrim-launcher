use std::{fs, path::Path};

use serde::Serialize;

use crate::paths::resolve_managed_path;

const SKYRIM_EXECUTABLE: &str = "SkyrimSE.exe";
const SKSE_LOADER: &str = "skse64_loader.exe";
const ADDRESS_LIBRARY: &str = "Data/SKSE/Plugins/versionlib-1-6-1170-0.bin";
const SSE_ENGINE_FIXES: &str = "Data/SKSE/Plugins/EngineFixes.dll";
const SKYRIM_PLATFORM: &str = "Data/SKSE/Plugins/SkyrimPlatform.dll";
const SKYRIM_PLATFORM_DISTRIBUTION: &str = "Data/Platform/Distribution";
const SKYRIM_PLATFORM_MODULE: &str = "Data/Platform/Modules/skyrimPlatform.ts";
const SKYRIM_PLATFORM_UI: &str = "Data/Platform/UI/index.html";
const SKYMP_CLIENT: &str = "Data/Platform/Plugins/skymp5-client.js";
const SKYMP_SETTINGS: &str = "Data/Platform/Plugins/skymp5-client-settings.txt";
const VELORIA_BRIDGE: &str = "Data/Platform/Plugins/VeloriaBridge.js";
const VELORIA_BRIDGE_SETTINGS: &str = "Data/Platform/Plugins/VeloriaBridge-settings.txt";
const OPEN_CITIES_PLUGIN: &str = "Open Cities Skyrim.esp";
const OPEN_CITIES_PATH: &str = "Data/Open Cities Skyrim.esp";
const VELORIA_OPEN_CITIES_PATCH: &str = "KingdomsOfVeloria-OpenCities.esp";
const MAX_PLUGIN_LIST_BYTES: u64 = 256 * 1024;
const MAX_PLUGIN_LINES: usize = 4096;
const MAX_PLUGIN_LINE_BYTES: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GateState {
    Ready,
    Missing,
    Incompatible,
    OrderInvalid,
    UnsupportedManager,
    DownloadAvailable,
    ManualInstallRequired,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PrerequisiteAction {
    None,
    InstallSkyrim,
    OpenOfficialPage,
    InstallSignedPackage,
    ScanAgain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrerequisiteGate {
    pub component_id: String,
    pub state: GateState,
    pub observed_version: Option<String>,
    pub expected_version: Option<&'static str>,
    pub summary: &'static str,
    pub remediation: &'static str,
    pub action: PrerequisiteAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrerequisiteSummary {
    gates: Vec<PrerequisiteGate>,
    managed_files_present: bool,
}

impl PrerequisiteSummary {
    pub fn gates(&self) -> &[PrerequisiteGate] {
        &self.gates
    }

    pub fn gate(&self, component_id: &str) -> &PrerequisiteGate {
        self.gates
            .iter()
            .find(|gate| gate.component_id == component_id)
            .expect("unknown prerequisite component identifier")
    }

    pub fn all_ready(&self) -> bool {
        self.gates.iter().all(|gate| gate.state == GateState::Ready)
    }

    pub fn managed_files_present(&self) -> bool {
        self.managed_files_present
    }
}

pub struct PrerequisiteInput<'a> {
    pub game_root: &'a Path,
    pub plugin_list: &'a Path,
    pub expected_skyrim: &'a str,
    pub expected_skse: &'a str,
}

pub trait VersionMetadataReader {
    fn product_version(&self, executable: &Path) -> Option<String>;
}

pub struct WindowsVersionMetadataReader;

pub fn inspect_prerequisites(input: &PrerequisiteInput<'_>) -> PrerequisiteSummary {
    inspect_prerequisites_with(input, &WindowsVersionMetadataReader)
}

pub fn inspect_prerequisites_with(
    input: &PrerequisiteInput<'_>,
    versions: &dyn VersionMetadataReader,
) -> PrerequisiteSummary {
    match inspect_prerequisites_incremental(input, versions, |_| {
        Ok::<(), std::convert::Infallible>(())
    }) {
        Ok(summary) => summary,
        Err(error) => match error {},
    }
}

pub fn inspect_prerequisites_incremental<E>(
    input: &PrerequisiteInput<'_>,
    versions: &dyn VersionMetadataReader,
    mut on_gate: impl FnMut(&PrerequisiteGate) -> Result<(), E>,
) -> Result<PrerequisiteSummary, E> {
    let Ok(root) = fs::canonicalize(input.game_root) else {
        return emit_summary(uniform_summary(GateState::Missing), &mut on_gate);
    };
    if !root.is_dir() {
        return emit_summary(uniform_summary(GateState::Missing), &mut on_gate);
    }
    if has_mo2_marker(&root) {
        return emit_summary(uniform_summary(GateState::UnsupportedManager), &mut on_gate);
    }

    let mut gates = Vec::with_capacity(8);
    let skyrim = safe_file(&root, SKYRIM_EXECUTABLE);
    let (skyrim_state, skyrim_observed) =
        versioned_state(skyrim.as_deref(), versions, input.expected_skyrim);
    push_gate(
        &mut gates,
        gate(
            "skyrim-runtime",
            skyrim_state,
            skyrim_observed,
            Some("1.6.1170"),
        ),
        &mut on_gate,
    )?;

    let skse = safe_file(&root, SKSE_LOADER);
    let (skse_state, skse_observed) =
        versioned_state(skse.as_deref(), versions, input.expected_skse);
    push_gate(
        &mut gates,
        gate("skse", skse_state, skse_observed, Some("2.2.6")),
        &mut on_gate,
    )?;

    for (component_id, relative_path, expected) in [
        ("address-library", ADDRESS_LIBRARY, "1.6.x"),
        ("sse-engine-fixes", SSE_ENGINE_FIXES, "approved"),
    ] {
        push_gate(
            &mut gates,
            presence_gate(&root, component_id, relative_path, expected),
            &mut on_gate,
        )?;
    }

    push_gate(
        &mut gates,
        skyrim_platform_gate(&root, versions),
        &mut on_gate,
    )?;

    for (component_id, relative_path, expected) in [
        ("skymp-client", SKYMP_CLIENT, "Veloria signed"),
        ("skymp-settings", SKYMP_SETTINGS, "Veloria signed"),
    ] {
        push_gate(
            &mut gates,
            presence_gate(&root, component_id, relative_path, expected),
            &mut on_gate,
        )?;
    }

    let open_cities_state = inspect_open_cities(&root, input.plugin_list);
    push_gate(
        &mut gates,
        gate(
            "open-cities-order",
            open_cities_state,
            None,
            Some("approved order"),
        ),
        &mut on_gate,
    )?;
    let managed_files_present = [VELORIA_BRIDGE, VELORIA_BRIDGE_SETTINGS]
        .iter()
        .all(|relative_path| safe_file(&root, relative_path).is_some());
    Ok(PrerequisiteSummary {
        gates,
        managed_files_present,
    })
}

fn push_gate<E>(
    gates: &mut Vec<PrerequisiteGate>,
    gate: PrerequisiteGate,
    on_gate: &mut impl FnMut(&PrerequisiteGate) -> Result<(), E>,
) -> Result<(), E> {
    on_gate(&gate)?;
    gates.push(gate);
    Ok(())
}

fn emit_summary<E>(
    summary: PrerequisiteSummary,
    on_gate: &mut impl FnMut(&PrerequisiteGate) -> Result<(), E>,
) -> Result<PrerequisiteSummary, E> {
    for gate in &summary.gates {
        on_gate(gate)?;
    }
    Ok(summary)
}

fn uniform_summary(state: GateState) -> PrerequisiteSummary {
    PrerequisiteSummary {
        gates: vec![
            gate("skyrim-runtime", state, None, Some("1.6.1170")),
            gate("skse", state, None, Some("2.2.6")),
            gate("address-library", state, None, Some("1.6.x")),
            gate("sse-engine-fixes", state, None, Some("approved")),
            gate("skyrim-platform", state, None, Some("2.9.0 AE")),
            gate("skymp-client", state, None, Some("Veloria signed")),
            gate("skymp-settings", state, None, Some("Veloria signed")),
            gate("open-cities-order", state, None, Some("approved order")),
        ],
        managed_files_present: false,
    }
}

fn presence_gate(
    root: &Path,
    component_id: &str,
    relative_path: &str,
    expected: &'static str,
) -> PrerequisiteGate {
    let present = safe_file(root, relative_path).is_some();
    gate(
        component_id,
        if present {
            GateState::Ready
        } else {
            GateState::Missing
        },
        present.then(|| "installed".to_owned()),
        Some(expected),
    )
}

fn skyrim_platform_gate(
    root: &Path,
    versions: &dyn VersionMetadataReader,
) -> PrerequisiteGate {
    let Some(dll) = safe_file(root, SKYRIM_PLATFORM) else {
        return gate(
            "skyrim-platform",
            GateState::Missing,
            None,
            Some("2.9.0 AE"),
        );
    };
    let complete_layout = safe_dir(root, SKYRIM_PLATFORM_DISTRIBUTION).is_some()
        && safe_file(root, SKYRIM_PLATFORM_MODULE).is_some()
        && safe_file(root, SKYRIM_PLATFORM_UI).is_some();
    let observed = versions.product_version(&dll);
    let state = if observed.as_deref() != Some("2.9.0") {
        GateState::Incompatible
    } else if !complete_layout {
        GateState::Missing
    } else {
        GateState::Ready
    };
    gate(
        "skyrim-platform",
        state,
        observed,
        Some("2.9.0 AE"),
    )
}

fn gate(
    component_id: &str,
    state: GateState,
    observed_version: Option<String>,
    expected_version: Option<&'static str>,
) -> PrerequisiteGate {
    let (summary, remediation) = match state {
        GateState::Ready => ("Prerequisite verified.", "No action required."),
        GateState::Missing => (
            "A required prerequisite is missing.",
            "Install the prerequisite manually, then scan again.",
        ),
        GateState::Incompatible => (
            "A prerequisite is incompatible or unreadable.",
            "Install the approved version manually, then scan again.",
        ),
        GateState::OrderInvalid => (
            "The required plugin order is invalid.",
            "Correct the plugin order in Vortex, then scan again.",
        ),
        GateState::UnsupportedManager => (
            "Mod Organizer 2 is not supported in Target 1.",
            "Use a direct or Vortex deployment.",
        ),
        GateState::DownloadAvailable => (
            "A signed prerequisite package is available.",
            "Install the approved package, then scan again.",
        ),
        GateState::ManualInstallRequired => (
            "An official prerequisite installation is required.",
            "Open the official page, install it, then scan again.",
        ),
        GateState::Failed => (
            "The prerequisite could not be inspected.",
            "Retry the scan.",
        ),
    };
    let action = match (component_id, state) {
        (_, GateState::Ready) => PrerequisiteAction::None,
        ("skyrim-runtime", _) => PrerequisiteAction::InstallSkyrim,
        ("skymp-client" | "skymp-settings", _) => PrerequisiteAction::InstallSignedPackage,
        ("open-cities-order", _) => PrerequisiteAction::ScanAgain,
        (_, GateState::UnsupportedManager) => PrerequisiteAction::None,
        _ => PrerequisiteAction::OpenOfficialPage,
    };
    PrerequisiteGate {
        component_id: component_id.to_owned(),
        state,
        observed_version,
        expected_version,
        summary,
        remediation,
        action,
    }
}

fn versioned_state(
    executable: Option<&Path>,
    versions: &dyn VersionMetadataReader,
    expected: &str,
) -> (GateState, Option<String>) {
    let Some(executable) = executable else {
        return (GateState::Missing, None);
    };
    let observed = versions.product_version(executable);
    let state = if observed.as_deref() == Some(expected) {
        GateState::Ready
    } else {
        GateState::Incompatible
    };
    (state, observed)
}

fn has_mo2_marker(root: &Path) -> bool {
    ["usvfs_x64.dll", "usvfs_x86.dll", "ModOrganizer.exe"]
        .iter()
        .any(|name| root.join(name).exists())
}

fn safe_file(root: &Path, relative_path: &str) -> Option<std::path::PathBuf> {
    let path = resolve_managed_path(root, relative_path).ok()?;
    let metadata = fs::metadata(&path).ok()?;
    metadata.is_file().then_some(path)
}

fn safe_dir(root: &Path, relative_path: &str) -> Option<std::path::PathBuf> {
    let path = resolve_managed_path(root, relative_path).ok()?;
    let metadata = fs::metadata(&path).ok()?;
    metadata.is_dir().then_some(path)
}

fn inspect_open_cities(root: &Path, plugin_list: &Path) -> GateState {
    if safe_file(root, OPEN_CITIES_PATH).is_none() {
        return GateState::Missing;
    }
    let Ok(plugins) = read_enabled_plugins(plugin_list) else {
        return GateState::Incompatible;
    };
    let Some(open_cities_index) = plugins
        .iter()
        .position(|name| name.eq_ignore_ascii_case(OPEN_CITIES_PLUGIN))
    else {
        return GateState::Missing;
    };
    if plugins
        .iter()
        .position(|name| name.eq_ignore_ascii_case(VELORIA_OPEN_CITIES_PATCH))
        .is_some_and(|patch_index| open_cities_index > patch_index)
    {
        return GateState::OrderInvalid;
    }
    GateState::Ready
}

fn read_enabled_plugins(path: &Path) -> Result<Vec<String>, ()> {
    let metadata = fs::symlink_metadata(path).map_err(|_| ())?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || is_reparse_point(&metadata)
        || metadata.len() > MAX_PLUGIN_LIST_BYTES
    {
        return Err(());
    }
    let bytes = fs::read(path).map_err(|_| ())?;
    let text = std::str::from_utf8(&bytes).map_err(|_| ())?;
    let mut enabled = Vec::new();
    for (index, raw_line) in text.lines().enumerate() {
        if index >= MAX_PLUGIN_LINES || raw_line.len() > MAX_PLUGIN_LINE_BYTES {
            return Err(());
        }
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(name) = line.strip_prefix('*') else {
            validate_plugin_name(line)?;
            continue;
        };
        validate_plugin_name(name)?;
        enabled.push(name.to_owned());
    }
    Ok(enabled)
}

fn validate_plugin_name(name: &str) -> Result<(), ()> {
    let lower = name.to_ascii_lowercase();
    let valid_extension =
        lower.ends_with(".esm") || lower.ends_with(".esp") || lower.ends_with(".esl");
    if name.is_empty()
        || name.trim() != name
        || name.contains(['/', '\\', '\0'])
        || name.chars().any(char::is_control)
        || !valid_extension
    {
        return Err(());
    }
    Ok(())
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
impl VersionMetadataReader for WindowsVersionMetadataReader {
    fn product_version(&self, executable: &Path) -> Option<String> {
        use std::{ffi::c_void, mem::size_of, os::windows::ffi::OsStrExt, ptr};
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
        };

        let wide_path: Vec<u16> = executable
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut ignored_handle = 0_u32;
        // SAFETY: `wide_path` is NUL-terminated and remains alive for the call.
        let size = unsafe { GetFileVersionInfoSizeW(wide_path.as_ptr(), &mut ignored_handle) };
        if size == 0 {
            return None;
        }
        let mut buffer = vec![0_u8; size as usize];
        // SAFETY: `buffer` is writable for exactly `size` bytes and both pointers remain valid.
        if unsafe {
            GetFileVersionInfoW(
                wide_path.as_ptr(),
                0,
                size,
                buffer.as_mut_ptr().cast::<c_void>(),
            )
        } == 0
        {
            return None;
        }

        let root_query = ['\\' as u16, 0];
        let mut value = ptr::null_mut::<c_void>();
        let mut value_len = 0_u32;
        // SAFETY: the version buffer was populated by Windows, the query is NUL-terminated, and
        // Windows writes only the returned pointer and length.
        if unsafe {
            VerQueryValueW(
                buffer.as_ptr().cast::<c_void>(),
                root_query.as_ptr(),
                &mut value,
                &mut value_len,
            )
        } == 0
            || value.is_null()
            || value_len < size_of::<VS_FIXEDFILEINFO>() as u32
        {
            return None;
        }

        // SAFETY: `VerQueryValueW` returned a buffer of at least `VS_FIXEDFILEINFO` bytes, owned by
        // `buffer`, which remains alive while the value is read.
        let info = unsafe { &*value.cast::<VS_FIXEDFILEINFO>() };
        if info.dwSignature != 0xFEEF_04BD {
            return None;
        }
        let (most, least) = if info.dwProductVersionMS == 0 && info.dwProductVersionLS == 0 {
            (info.dwFileVersionMS, info.dwFileVersionLS)
        } else {
            (info.dwProductVersionMS, info.dwProductVersionLS)
        };
        Some(format_version(most, least))
    }
}

#[cfg(not(windows))]
impl VersionMetadataReader for WindowsVersionMetadataReader {
    fn product_version(&self, _executable: &Path) -> Option<String> {
        None
    }
}

fn format_version(most: u32, least: u32) -> String {
    let mut parts = vec![most >> 16, most & 0xffff, least >> 16, least & 0xffff];
    while parts.len() > 3 && parts.last() == Some(&0) {
        parts.pop();
    }
    while parts.len() > 3 && parts.first() == Some(&0) {
        parts.remove(0);
    }
    parts
        .into_iter()
        .map(|part| part.to_string())
        .collect::<Vec<_>>()
        .join(".")
}

#[cfg(test)]
mod tests {
    use super::{format_version, VersionMetadataReader, WindowsVersionMetadataReader};

    #[test]
    fn normalizes_skyrim_and_skse_windows_version_shapes() {
        assert_eq!(format_version(0x0001_0006, 0x0492_0000), "1.6.1170");
        assert_eq!(format_version(0x0000_0002, 0x0002_0006), "2.2.6");
    }

    #[cfg(windows)]
    #[test]
    fn reads_product_version_from_a_real_windows_binary() {
        let system_root = std::env::var_os("SystemRoot").expect("Windows provides SystemRoot");
        let kernel = std::path::PathBuf::from(system_root).join("System32/kernel32.dll");

        let version = WindowsVersionMetadataReader
            .product_version(&kernel)
            .expect("kernel32 has version metadata");

        assert!(version.split('.').count() >= 3);
        assert!(version.split('.').all(|part| part.parse::<u16>().is_ok()));
    }
}
