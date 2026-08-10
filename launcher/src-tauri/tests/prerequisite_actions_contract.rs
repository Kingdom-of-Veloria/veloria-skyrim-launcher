use std::sync::Mutex;

use veloria_launcher_lib::prerequisite_actions::{
    destination_for, open_prerequisite_action_with, DestinationLaunchError, OfficialDestination,
    OfficialDestinationLauncher, PrerequisiteActionErrorCode,
};

#[derive(Default)]
struct RecordingLauncher {
    opened: Mutex<Vec<OfficialDestination>>,
}

impl OfficialDestinationLauncher for RecordingLauncher {
    fn open(&self, destination: OfficialDestination) -> Result<(), DestinationLaunchError> {
        self.opened.lock().unwrap().push(destination);
        Ok(())
    }
}

#[test]
fn closed_catalog_maps_only_reviewed_components_to_official_destinations() {
    assert_eq!(
        destination_for("skyrim-runtime").unwrap(),
        OfficialDestination::SteamApp(489_830)
    );
    assert_eq!(
        destination_for("skse").unwrap(),
        OfficialDestination::Https("https://skse.silverlock.org/")
    );
    assert_eq!(
        destination_for("address-library").unwrap(),
        OfficialDestination::Https("https://www.nexusmods.com/skyrimspecialedition/mods/32444")
    );
    assert_eq!(
        destination_for("sse-engine-fixes").unwrap(),
        OfficialDestination::Https("https://www.nexusmods.com/skyrimspecialedition/mods/17230")
    );
    assert_eq!(
        destination_for("skyrim-platform").unwrap(),
        OfficialDestination::Https("https://www.nexusmods.com/skyrimspecialedition/mods/54909")
    );
    assert_eq!(
        destination_for("open-cities-order").unwrap(),
        OfficialDestination::Https("https://www.nexusmods.com/skyrimspecialedition/mods/87707")
    );
}

#[test]
fn unknown_or_injected_component_identifiers_fail_closed() {
    for component in [
        "",
        "foreign-mod",
        "skse?next=https://evil.example",
        "skse#fragment",
        "https://evil.example/",
        "staff:secret@skse",
        "skse\0open-cities-order",
        "../skse",
    ] {
        assert_eq!(
            destination_for(component).unwrap_err().code(),
            PrerequisiteActionErrorCode::UnknownComponent
        );
    }
}

#[test]
fn catalog_https_destinations_have_no_credentials_query_or_fragment() {
    for component in [
        "skse",
        "address-library",
        "sse-engine-fixes",
        "skyrim-platform",
        "open-cities-order",
    ] {
        let OfficialDestination::Https(destination) = destination_for(component).unwrap() else {
            panic!("expected HTTPS destination");
        };
        let parsed = url::Url::parse(destination).unwrap();
        assert_eq!(parsed.scheme(), "https");
        assert!(parsed.username().is_empty());
        assert!(parsed.password().is_none());
        assert!(parsed.query().is_none());
        assert!(parsed.fragment().is_none());
    }
}

#[test]
fn open_action_passes_only_the_catalog_destination_to_the_native_adapter() {
    let launcher = RecordingLauncher::default();

    open_prerequisite_action_with("skse", &launcher).unwrap();

    assert_eq!(
        launcher.opened.lock().unwrap().as_slice(),
        &[OfficialDestination::Https("https://skse.silverlock.org/")]
    );
}

#[test]
fn skymp_signed_package_components_cannot_escape_through_the_official_page_command() {
    for component in ["skymp-client", "skymp-settings"] {
        assert_eq!(
            destination_for(component).unwrap_err().code(),
            PrerequisiteActionErrorCode::UnknownComponent
        );
    }
}

#[test]
fn public_command_shape_accepts_no_url_executable_arguments_or_path() {
    let source = include_str!("../src/prerequisite_actions.rs");
    assert!(source.contains("open_prerequisite_action(component_id: String"));
    assert!(!source.contains("cmd.exe"));
    assert!(!source.contains("powershell.exe"));
    assert!(!source.contains("Command::new"));
    assert!(!source.contains("caller_url"));
}
