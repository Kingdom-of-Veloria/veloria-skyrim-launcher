import type {
  AccountSession,
  LaunchGateSnapshot,
  LocalStackReadiness,
  PrerequisiteAction,
  PrerequisiteSummary,
  ProgressEvent,
} from "./types";

export type ReadinessTone = "ready" | "attention" | "blocked" | "checking";

export interface ReadinessGateView {
  readonly id:
    | "skyrim-runtime"
    | "skse"
    | "address-library"
    | "sse-engine-fixes"
    | "skyrim-platform"
    | "skymp-client"
    | "skymp-settings"
    | "open-cities"
    | "veloria-bridge";
  readonly label: string;
  readonly summary: string;
  readonly remediation: string;
  readonly tone: ReadinessTone;
  readonly statusText: string;
  readonly progressPercent?: number;
  readonly progressIndeterminate?: boolean;
  readonly componentId: string;
  readonly action: PrerequisiteAction;
}

export interface LocalLauncherView {
  readonly playEnabled: boolean;
  readonly playLabel: "PLAY LOCKED" | "PLAY LOCAL TEST";
  readonly gates: readonly ReadinessGateView[];
  readonly serverLabel:
    | "LOCAL SERVER ONLINE"
    | "LOCAL SERVER NOT READY"
    | "LOCAL SERVER OFFLINE";
  readonly showGameLink: boolean;
}

export interface LocalLauncherState {
  readonly launchGate: LaunchGateSnapshot | null;
  readonly prerequisites: PrerequisiteSummary | null;
  readonly localStack: Pick<LocalStackReadiness, "backend" | "skymp"> | null;
  readonly account: Pick<AccountSession, "username" | "role"> | null;
  readonly progress: ProgressEvent | null;
  readonly gameLaunched: boolean;
  readonly verificationValid: boolean;
  readonly verificationFresh: boolean;
}

const missingGate = (id: ReadinessGateView["id"], label: string): ReadinessGateView => ({
  id,
  label,
  summary: "Waiting for verification.",
  remediation: "Complete the required launcher checks.",
  tone: "blocked",
  statusText: "LOCKED",
  componentId: id === "open-cities" ? "open-cities-order" : id,
  action: "none",
});

export function deriveLocalLauncherView(input: LocalLauncherState): LocalLauncherView {
  const native = new Map(input.prerequisites?.gates.map((gate) => [gate.componentId, gate]));
  const gateView = (
    id: ReadinessGateView["id"],
    label: string,
    nativeId: string,
  ): ReadinessGateView => {
    const gate = native.get(nativeId);
    if (!gate) return missingGate(id, label);
    const tone: ReadinessTone = gate.state === "ready"
      ? "ready"
      : gate.state === "order_invalid" || gate.state === "unsupported_manager"
        ? "attention"
        : "blocked";
    return {
      id,
      label,
      summary: gate.summary,
      remediation: gate.remediation,
      tone,
      statusText: tone === "ready" ? "VERIFIED" : tone === "attention" ? "REVIEW" : "BLOCKED",
      componentId: nativeId,
      action: gate.action ?? "none",
    };
  };

  const skyrim = gateView("skyrim-runtime", "Skyrim 1.6.1170", "skyrim-runtime");
  const skse = gateView("skse", "SKSE 2.2.6", "skse");
  const addressLibrary = gateView("address-library", "Address Library 1.6.x", "address-library");
  const engineFixes = gateView("sse-engine-fixes", "SSE Engine Fixes", "sse-engine-fixes");
  const skyrimPlatform = gateView("skyrim-platform", "Skyrim Platform 2.9.0", "skyrim-platform");
  const skympClient = gateView("skymp-client", "Veloria SkyMP client", "skymp-client");
  const skympSettings = gateView("skymp-settings", "SkyMP settings", "skymp-settings");
  let openCities = gateView("open-cities", "Open Cities plugin order", "open-cities-order");
  const unsupported = input.prerequisites?.gates.find(
    (gate) => gate.state === "unsupported_manager",
  );
  if (unsupported) {
    openCities = {
      ...openCities,
      summary: unsupported.summary,
      remediation: unsupported.remediation.includes("Not supported in Target 1")
        ? unsupported.remediation
        : "Not supported in Target 1 — Please use direct or Vortex deployment.",
      tone: "attention",
      statusText: "REVIEW",
    };
  }

  const activeProgress = input.progress
    && !["complete", "failed", "cancelled"].includes(input.progress.stage)
    ? input.progress
    : null;
  const percent = activeProgress && activeProgress.stage !== "preparing" && activeProgress.total > 0
    ? Math.min(100, Math.round((activeProgress.completed / activeProgress.total) * 100))
    : undefined;
  const veloria: ReadinessGateView = activeProgress
    ? {
        id: "veloria-bridge",
        label: "Veloria bridge files",
        summary: percent === undefined
          ? stageLabel(activeProgress.stage)
          : `${stageLabel(activeProgress.stage)} ${percent}%`,
        remediation: "Keep the launcher open until verification finishes.",
        tone: "checking",
        statusText: "CHECKING",
        progressPercent: percent,
        progressIndeterminate: percent === undefined,
        componentId: "veloria-bridge",
        action: "none",
      }
    : input.verificationValid && input.verificationFresh
      ? {
        id: "veloria-bridge",
        label: "Veloria bridge files",
        summary: "Signed Veloria files verified.",
        remediation: "No action required.",
        tone: "ready",
        statusText: "VERIFIED",
        componentId: "veloria-bridge",
        action: "none",
      }
      : input.prerequisites?.managedFilesPresent
        ? {
            id: "veloria-bridge",
            label: "Veloria bridge files",
            summary: "Installed — verification required.",
            remediation: "Run Install / Verify Veloria Files.",
            tone: "attention",
            statusText: "VERIFY",
            componentId: "veloria-bridge",
            action: "none",
          }
        : {
            id: "veloria-bridge",
            label: "Veloria bridge files",
            summary: "Veloria files require installation or verification.",
            remediation: "Run Install / Verify Veloria Files.",
            tone: "blocked",
            statusText: "LOCKED",
            componentId: "veloria-bridge",
            action: "none",
          };

  const stack = input.localStack;
  const serverLabel = stack?.backend === "online" && stack.skymp === "online"
    ? "LOCAL SERVER ONLINE"
    : stack?.backend === "not_ready" || stack?.skymp === "not_ready"
      ? "LOCAL SERVER NOT READY"
      : "LOCAL SERVER OFFLINE";
  const playEnabled = Boolean(
    input.launchGate
      && input.launchGate.profileReady
      && input.launchGate.localStackReady
      && input.launchGate.accountReady
      && input.launchGate.prerequisitesReady
      && input.launchGate.veloriaFilesReady
      && input.launchGate.verificationFresh
      && input.launchGate.blockingCodes.length === 0
      && !activeProgress,
  );

  return {
    playEnabled,
    playLabel: playEnabled ? "PLAY LOCAL TEST" : "PLAY LOCKED",
    gates: [
      skyrim,
      skse,
      addressLibrary,
      engineFixes,
      skyrimPlatform,
      skympClient,
      skympSettings,
      openCities,
      veloria,
    ],
    serverLabel,
    showGameLink: input.gameLaunched,
  };
}

function stageLabel(stage: ProgressEvent["stage"]): string {
  return {
    preparing: "Preparing",
    scanning: "Scanning",
    hashing: "Hashing",
    downloading: "Downloading",
    staging: "Staging",
    promoting: "Installing",
    complete: "Complete",
    failed: "Failed",
    cancelled: "Cancelled",
  }[stage];
}
