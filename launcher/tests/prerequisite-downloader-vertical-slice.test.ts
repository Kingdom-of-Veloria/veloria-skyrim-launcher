import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> { onmessage?: (message: T) => void; },
  invoke: vi.fn(),
}));

import { renderLauncher, type LauncherBridge } from "../src/main";
import type { PrerequisiteSummary, VerificationSummary } from "../src/types";

const missing: PrerequisiteSummary = { gates: [
  { componentId: "skyrim-runtime", state: "ready", summary: "Runtime verified.", remediation: "" },
  { componentId: "skse", state: "ready", summary: "SKSE verified.", remediation: "", action: "none" },
  { componentId: "skymp-client", state: "missing", summary: "SkyMP is not installed.", remediation: "Install the signed package.", action: "install-signed-package" },
  { componentId: "skymp-settings", state: "missing", summary: "Settings are not installed.", remediation: "Install the signed package.", action: "install-signed-package" },
] };
const ready: PrerequisiteSummary = { gates: missing.gates.map((gate) => ({
  ...gate, state: "ready" as const, action: "none" as const,
})) };
const verified: VerificationSummary = {
  operationId: "operation-1",
  verificationId: "verification-1",
  validUntil: "2099-08-11T16:30:00Z",
  report: { components: [{
    component_id: "veloria-bridge",
    relative_path: "Data/Platform/Plugins/VeloriaBridge.js",
    expected_size: 10,
    observed_size: 10,
    status: "valid",
    repair_eligible: true,
  }] },
  readiness: { skseReady: true, skympReady: true, missingComponents: [], blockingReasons: [] },
  warnings: [],
};
const localWorld = { operationId: null, state: "stopped" as const, components: [
  { componentId: "mariadb" as const, label: "MariaDB", state: "stopped" as const, remediationCode: null },
  { componentId: "redis" as const, label: "Redis", state: "stopped" as const, remediationCode: null },
  { componentId: "fastify" as const, label: "Fastify Backend", state: "stopped" as const, remediationCode: null },
  { componentId: "artifact_server" as const, label: "Artifact Server", state: "stopped" as const, remediationCode: null },
  { componentId: "skymp" as const, label: "SkyMP Server", state: "stopped" as const, remediationCode: null },
], observedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 60_000).toISOString() };

beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; });

it("scans offline, installs signed SkyMP, preserves readiness across rejection, then verifies", async () => {
  let installed = false;
  let artifactOnline = false;
  const repairInstallation = vi.fn(async () => verified);
  const bridge: LauncherBridge = {
    restoreSession: vi.fn(async () => null),
    login: vi.fn(), logout: vi.fn(),
    selectGameDirectory: vi.fn(async () => ({ installationId: "installation-1", skyrimRuntime: null, skseRuntime: null })),
    scanPrerequisites: vi.fn(async (_id, progress) => {
      progress({ sequence: 1, stage: "scanning", completed: 0, total: 8 });
      progress({ sequence: 10, stage: "complete", completed: 8, total: 8 });
      return installed ? ready : missing;
    }),
    installSignedPrerequisite: vi.fn(async (_id, componentId, progress) => {
      expect(componentId).toBe("skymp-client");
      progress({ sequence: 1, stage: "downloading", completed: 1, total: 2 });
      installed = true;
      progress({ sequence: 2, stage: "complete", completed: 2, total: 2 });
      return ready;
    }),
    verifyInstallation: vi.fn(async (_id, progress) => {
      if (!artifactOnline) throw { code: "manifest_rejected", message: "The signed manifest was rejected." };
      progress({ sequence: 1, stage: "hashing", completed: 1, total: 1 });
      progress({ sequence: 2, stage: "complete", completed: 1, total: 1 });
      return verified;
    }),
    repairInstallation,
    openPrerequisiteAction: vi.fn(), launchGame: vi.fn(), approveGameLink: vi.fn(),
    checkLocalStack: vi.fn(async () => ({ backend: "unavailable", skymp: "unavailable", observedAt: "2026-08-10T00:00:00Z", validUntil: "2026-08-10T00:00:15Z" })),
    getLocalWorld: vi.fn(async () => localWorld), startLocalWorld: vi.fn(async () => localWorld),
    retryLocalWorld: vi.fn(async () => localWorld), stopLocalWorld: vi.fn(async () => localWorld),
    getLaunchGate: vi.fn(),
  };
  renderLauncher(bridge, document.querySelector("#app")!);

  await click("Select Skyrim");
  expect(document.body.textContent).toContain("SkyMP is not installed.");
  await click("Install Prerequisites");
  expect(document.querySelector('[data-gate-id="skymp-client"]')?.textContent).toContain("VERIFIED");

  await click("Install / Verify Veloria Files");
  expect(document.body.textContent).toContain("The signed manifest was rejected.");
  expect(document.querySelector('[data-gate-id="skymp-client"]')?.textContent).toContain("VERIFIED");

  artifactOnline = true;
  await click("Install / Verify Veloria Files");
  expect(document.querySelector('[data-testid="integrity-summary"]')?.textContent).toContain("Ready");
  expect(repairInstallation).not.toHaveBeenCalled();
});

async function click(label: string): Promise<void> {
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
  if (!button) throw new Error(`missing_button:${label}`);
  button.click();
  await vi.waitFor(() => {
    const current = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    expect(current?.getAttribute("aria-busy")).not.toBe("true");
  });
}
