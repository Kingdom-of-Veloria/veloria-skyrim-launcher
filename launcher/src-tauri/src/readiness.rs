use std::path::Path;

use chrono::{DateTime, Utc};
use serde::Serialize;

use crate::manifest::ManagedAsset;
use crate::prerequisites::{GateState, PrerequisiteSummary};
use crate::verifier::{IntegrityStatus, VerificationReport};

const SKYMP_CLIENT: &str = "Data/Platform/Plugins/skymp5-client.js";
const SKYMP_SETTINGS: &str = "Data/Platform/Plugins/skymp5-client-settings.txt";

#[derive(Debug, Clone)]
pub struct LaunchGateInput {
    pub now: DateTime<Utc>,
    pub profile_expires_at: Option<DateTime<Utc>>,
    pub local_stack_ready: bool,
    pub local_stack_valid_until: Option<DateTime<Utc>>,
    pub account_ready: bool,
    pub installation_id: String,
    pub prerequisite_installation_id: Option<String>,
    pub prerequisites_ready: bool,
    pub release_id: String,
    pub verification_installation_id: Option<String>,
    pub verification_release_id: Option<String>,
    pub verification_valid_until: Option<DateTime<Utc>>,
    pub veloria_files_ready: bool,
    pub operation_in_progress: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchGateSnapshot {
    pub profile_ready: bool,
    pub local_stack_ready: bool,
    pub account_ready: bool,
    pub prerequisites_ready: bool,
    pub veloria_files_ready: bool,
    pub verification_fresh: bool,
    pub blocking_codes: Vec<&'static str>,
}

impl LaunchGateSnapshot {
    pub fn all_ready(&self) -> bool {
        self.profile_ready
            && self.local_stack_ready
            && self.account_ready
            && self.prerequisites_ready
            && self.veloria_files_ready
            && self.verification_fresh
            && self.blocking_codes.is_empty()
    }
}

pub fn evaluate_launch_gate(input: &LaunchGateInput) -> LaunchGateSnapshot {
    let profile_ready = input
        .profile_expires_at
        .is_some_and(|expiry| input.now < expiry);
    let local_stack_ready = input.local_stack_ready
        && input
            .local_stack_valid_until
            .is_some_and(|expiry| input.now < expiry);
    let account_ready = input.account_ready;
    let prerequisites_ready = input.prerequisites_ready
        && input.prerequisite_installation_id.as_deref() == Some(input.installation_id.as_str());
    let verification_fresh = input.verification_installation_id.as_deref()
        == Some(input.installation_id.as_str())
        && input.verification_release_id.as_deref() == Some(input.release_id.as_str())
        && input
            .verification_valid_until
            .is_some_and(|expiry| input.now < expiry);
    let veloria_files_ready = input.veloria_files_ready;
    let mut blocking_codes = Vec::new();
    if !profile_ready {
        blocking_codes.push("profile_unavailable");
    }
    if !local_stack_ready {
        blocking_codes.push("local_stack_not_ready");
    }
    if !account_ready {
        blocking_codes.push("account_not_ready");
    }
    if !prerequisites_ready {
        blocking_codes.push("prerequisites_not_ready");
    }
    if !veloria_files_ready {
        blocking_codes.push("veloria_files_not_ready");
    }
    if !verification_fresh {
        blocking_codes.push("verification_stale");
    }
    if input.operation_in_progress {
        blocking_codes.push("operation_in_progress");
    }
    LaunchGateSnapshot {
        profile_ready,
        local_stack_ready,
        account_ready,
        prerequisites_ready,
        veloria_files_ready,
        verification_fresh,
        blocking_codes,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientReadiness {
    pub skse_ready: bool,
    pub skymp_ready: bool,
    pub missing_components: Vec<String>,
    pub blocking_reasons: Vec<String>,
}

pub fn evaluate_client_readiness(
    assets: &[ManagedAsset],
    report: &VerificationReport,
    prerequisites: &PrerequisiteSummary,
) -> ClientReadiness {
    let mut missing_components: Vec<String> = prerequisites
        .gates()
        .iter()
        .filter(|gate| gate.state != GateState::Ready)
        .map(|gate| gate.component_id.clone())
        .collect();
    let skse_ready = [
        "skyrim-runtime",
        "skse",
        "address-library",
        "sse-engine-fixes",
        "skyrim-platform",
    ]
    .iter()
    .all(|component_id| prerequisites.gate(component_id).state == GateState::Ready);
    let prerequisites_ready = prerequisites.all_ready();

    let required_veloria: Vec<&ManagedAsset> = assets
        .iter()
        .filter(|asset| asset.required && asset.redistribution == "veloria-owned")
        .collect();
    let veloria_contract_present = !required_veloria.is_empty();
    let mut veloria_files_valid = true;
    for asset in required_veloria {
        let valid = report.components.iter().any(|component| {
            component.component_id == asset.id && component.status == IntegrityStatus::Valid
        });
        if !valid {
            veloria_files_valid = false;
            missing_components.push(asset.id.clone());
        }
    }

    missing_components.sort();
    missing_components.dedup();
    let skymp_ready = prerequisites_ready && veloria_contract_present && veloria_files_valid;
    let mut blocking_reasons = Vec::new();
    if !prerequisites_ready {
        blocking_reasons.push("Resolve the required Skyrim prerequisites manually.".to_owned());
    }
    if !veloria_contract_present {
        blocking_reasons.push("The signed Veloria release is incomplete.".to_owned());
    } else if !veloria_files_valid {
        blocking_reasons.push("Repair the signed Veloria files.".to_owned());
    }

    ClientReadiness {
        skse_ready,
        skymp_ready,
        missing_components,
        blocking_reasons,
    }
}

pub(crate) fn evaluate_production_client_readiness(
    game_root: &Path,
    assets: &[ManagedAsset],
    report: &VerificationReport,
) -> ClientReadiness {
    let skse_ready = std::fs::canonicalize(game_root)
        .ok()
        .and_then(|root| {
            std::fs::canonicalize(root.join("skse64_loader.exe"))
                .ok()
                .map(|target| (root, target))
        })
        .is_some_and(|(root, target)| target.starts_with(root) && target.is_file());
    let mut missing_components = Vec::new();
    if !skse_ready {
        missing_components.push("skse64_loader.exe".to_owned());
    }

    let mut signed_contract_complete = true;
    let mut signed_files_valid = true;
    for path in [SKYMP_CLIENT, SKYMP_SETTINGS] {
        let Some(asset) = assets.iter().find(|asset| {
            asset.required
                && asset.policy == "managed-strict"
                && asset.path.eq_ignore_ascii_case(path)
        }) else {
            signed_contract_complete = false;
            missing_components.push(path.to_owned());
            continue;
        };
        let valid = report.components.iter().any(|component| {
            component.component_id == asset.id && component.status == IntegrityStatus::Valid
        });
        if !valid {
            signed_files_valid = false;
            missing_components.push(path.to_owned());
        }
    }

    missing_components.sort();
    missing_components.dedup();
    let skymp_ready = signed_contract_complete && signed_files_valid;
    let mut blocking_reasons = Vec::new();
    if !skse_ready {
        blocking_reasons.push("Install SKSE at the Skyrim installation root.".to_owned());
    }
    if !signed_contract_complete {
        blocking_reasons
            .push("The signed manifest does not define the required SkyMP client.".to_owned());
    } else if !signed_files_valid {
        blocking_reasons.push("Repair the required signed SkyMP client files.".to_owned());
    }

    ClientReadiness {
        skse_ready,
        skymp_ready,
        missing_components,
        blocking_reasons,
    }
}
