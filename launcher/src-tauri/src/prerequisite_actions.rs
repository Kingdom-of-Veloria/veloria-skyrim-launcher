use crate::commands::{CommandError, CommandErrorCode};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OfficialDestination {
    SteamApp(u32),
    Https(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrerequisiteActionErrorCode {
    UnknownComponent,
    LaunchUnavailable,
}

#[derive(Debug, thiserror::Error)]
#[error("prerequisite action rejected ({code:?})")]
pub struct PrerequisiteActionError {
    code: PrerequisiteActionErrorCode,
}

impl PrerequisiteActionError {
    fn new(code: PrerequisiteActionErrorCode) -> Self {
        Self { code }
    }

    pub fn code(&self) -> PrerequisiteActionErrorCode {
        self.code
    }
}

pub trait OfficialDestinationLauncher {
    fn open(&self, destination: OfficialDestination) -> Result<(), DestinationLaunchError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DestinationLaunchError;

pub fn destination_for(component_id: &str) -> Result<OfficialDestination, PrerequisiteActionError> {
    match component_id {
        "skyrim-runtime" => Ok(OfficialDestination::SteamApp(489_830)),
        "skse" => Ok(OfficialDestination::Https("https://skse.silverlock.org/")),
        "address-library" => Ok(OfficialDestination::Https(
            "https://www.nexusmods.com/skyrimspecialedition/mods/32444",
        )),
        "sse-engine-fixes" => Ok(OfficialDestination::Https(
            "https://www.nexusmods.com/skyrimspecialedition/mods/17230",
        )),
        "skyrim-platform" => Ok(OfficialDestination::Https(
            "https://www.nexusmods.com/skyrimspecialedition/mods/54909",
        )),
        "open-cities-order" => Ok(OfficialDestination::Https(
            "https://www.nexusmods.com/skyrimspecialedition/mods/87707",
        )),
        _ => Err(PrerequisiteActionError::new(
            PrerequisiteActionErrorCode::UnknownComponent,
        )),
    }
}

pub fn open_prerequisite_action_with(
    component_id: &str,
    launcher: &dyn OfficialDestinationLauncher,
) -> Result<(), PrerequisiteActionError> {
    launcher
        .open(destination_for(component_id)?)
        .map_err(|_| PrerequisiteActionError::new(PrerequisiteActionErrorCode::LaunchUnavailable))
}

#[tauri::command]
pub fn open_prerequisite_action(component_id: String) -> Result<(), CommandError> {
    open_prerequisite_action_with(&component_id, &WindowsOfficialDestinationLauncher).map_err(
        |error| match error.code() {
            PrerequisiteActionErrorCode::UnknownComponent => CommandError::safe(
                CommandErrorCode::InputInvalid,
                "The prerequisite action is not available.",
            ),
            PrerequisiteActionErrorCode::LaunchUnavailable => CommandError::safe(
                CommandErrorCode::OfficialInstallUnavailable,
                "The official prerequisite page could not be opened.",
            ),
        },
    )
}

struct WindowsOfficialDestinationLauncher;

impl OfficialDestinationLauncher for WindowsOfficialDestinationLauncher {
    fn open(&self, destination: OfficialDestination) -> Result<(), DestinationLaunchError> {
        let target = match destination {
            OfficialDestination::SteamApp(app_id) => format!("steam://store/{app_id}"),
            OfficialDestination::Https(url) => url.to_owned(),
        };
        open_target(&target)
    }
}

#[cfg(windows)]
fn open_target(target: &str) -> Result<(), DestinationLaunchError> {
    use std::{iter, ptr};

    use windows_sys::Win32::UI::Shell::ShellExecuteW;

    let target: Vec<u16> = target.encode_utf16().chain(iter::once(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            ptr::null(),
            target.as_ptr(),
            ptr::null(),
            ptr::null(),
            1,
        )
    };
    if result as isize <= 32 {
        Err(DestinationLaunchError)
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn open_target(_target: &str) -> Result<(), DestinationLaunchError> {
    Err(DestinationLaunchError)
}
