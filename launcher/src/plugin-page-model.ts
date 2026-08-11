import type { ReadinessGateView } from "./local-view-model";
import type { PrerequisiteAction, PrerequisiteGate, PrerequisiteSummary } from "./types";

export type PluginStatus = "Verified" | "Missing" | "Needs Review" | "Checking" | "Locked";
export type PluginActionKind = PrerequisiteAction | "verify-managed" | "repair-managed";

export interface PluginRowView {
  readonly id: ReadinessGateView["id"];
  readonly componentId: string;
  readonly label: string;
  readonly summary: string;
  readonly remediation: string;
  readonly status: PluginStatus;
  readonly observedVersion: string | null;
  readonly expectedVersion: string | null;
  readonly action: { readonly kind: PluginActionKind; readonly label: string } | null;
}

export interface PluginPageView {
  readonly groups: readonly {
    readonly id: "needs-attention" | "required" | "optional";
    readonly label: "Needs Attention" | "Required" | "Optional";
    readonly rows: readonly PluginRowView[];
  }[];
}

export interface PluginPageInput {
  readonly gates: readonly ReadinessGateView[];
  readonly prerequisites: PrerequisiteSummary | null;
  readonly hasRepairableManagedFiles: boolean;
}

const dependencies: readonly ReadinessGateView["id"][] = [
  "skyrim-runtime",
  "skse",
  "address-library",
  "sse-engine-fixes",
  "skyrim-platform",
  "skymp-client",
  "skymp-settings",
  "open-cities",
  "veloria-bridge",
];

const signedPackageComponentIds = new Set(["skymp-client", "skymp-settings"]);
const displayVersionPattern = /^(?:\d+\.)+(?:\d+|x)(?:\s+(?:AE|SE|VR))?$/;
const reviewedCatalogActions = new Map<string, PrerequisiteAction>([
  ["skyrim-runtime", "install-skyrim"],
  ["skse", "open-official-page"],
  ["address-library", "open-official-page"],
  ["sse-engine-fixes", "open-official-page"],
  ["skyrim-platform", "open-official-page"],
  ["skymp-client", "install-signed-package"],
  ["skymp-settings", "install-signed-package"],
  ["open-cities-order", "open-official-page"],
]);

export function derivePluginPageView(input: PluginPageInput): PluginPageView {
  const gates = new Map(input.gates.map((gate) => [gate.id, gate]));
  const prerequisites = new Map(input.prerequisites?.gates.map((gate) => [gate.componentId, gate]));
  const rows = dependencies.flatMap((id) => {
    const gate = gates.get(id);
    if (!gate) return [];
    const prerequisite = prerequisites.get(gate.componentId);
    return [toRow(gate, prerequisite, input.hasRepairableManagedFiles)];
  });
  const needsAttention = rows.filter((row) => row.status !== "Verified");
  const required = rows.filter((row) => row.status === "Verified");

  return {
    groups: [
      ...(needsAttention.length > 0
        ? [{ id: "needs-attention" as const, label: "Needs Attention" as const, rows: needsAttention }]
        : []),
      ...(required.length > 0
        ? [{ id: "required" as const, label: "Required" as const, rows: required }]
        : []),
    ],
  };
}

function toRow(
  gate: ReadinessGateView,
  prerequisite: PrerequisiteGate | undefined,
  hasRepairableManagedFiles: boolean,
): PluginRowView {
  const isManaged = gate.id === "veloria-bridge";
  return {
    id: gate.id,
    componentId: gate.componentId,
    label: gate.label,
    summary: prerequisite?.summary ?? gate.summary,
    remediation: prerequisite?.remediation ?? gate.remediation,
    status: prerequisite ? statusForState(prerequisite.state) : statusForGate(gate),
    observedVersion: displayVersion(prerequisite?.observedVersion),
    expectedVersion: displayVersion(prerequisite?.expectedVersion),
    action: isManaged
      ? managedAction(hasRepairableManagedFiles)
      : actionForPrerequisite(gate.componentId, prerequisite?.action ?? gate.action),
  };
}

function displayVersion(value: string | null | undefined): string | null {
  const version = value?.trim();
  return version && displayVersionPattern.test(version) ? version : null;
}

function statusForState(state: PrerequisiteGate["state"]): PluginStatus {
  if (state === "ready") return "Verified";
  if (state === "missing" || state === "download_available" || state === "manual_install_required") return "Missing";
  if (state === "order_invalid" || state === "incompatible" || state === "unsupported_manager") return "Needs Review";
  if (state === "checking") return "Checking";
  return "Locked";
}

function statusForGate(gate: ReadinessGateView): PluginStatus {
  if (gate.tone === "ready") return "Verified";
  if (gate.tone === "checking") return "Checking";
  if (gate.tone === "attention") return "Needs Review";
  return "Locked";
}

function managedAction(hasRepairableManagedFiles: boolean): PluginRowView["action"] {
  return hasRepairableManagedFiles
    ? { kind: "repair-managed", label: "Repair Veloria Files" }
    : { kind: "verify-managed", label: "Verify Veloria Files" };
}

function actionForPrerequisite(
  componentId: string,
  action: PrerequisiteAction,
): PluginRowView["action"] {
  if (action === "none") {
    const reviewedAction = reviewedCatalogActions.get(componentId);
    return reviewedAction ? actionForPrerequisite(componentId, reviewedAction) : null;
  }
  if (action === "open-official-page" || action === "install-skyrim") {
    return { kind: action, label: "Open Official Page" };
  }
  if (action === "install-signed-package") {
    return signedPackageComponentIds.has(componentId)
      ? { kind: action, label: "Install Signed Package" }
      : null;
  }
  return { kind: action, label: "Scan Again" };
}
