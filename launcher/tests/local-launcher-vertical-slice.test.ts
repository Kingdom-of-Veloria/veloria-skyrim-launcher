import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ Channel: class<T> { onmessage?: (message: T) => void; }, invoke: vi.fn() }));

import { renderLauncher, type LauncherBridge } from "../src/main";
import type { LaunchGateSnapshot, LocalStackReadiness, VerificationSummary } from "../src/types";

const session = { sessionId: "session-1", username: "Sarah", role: "staff", whitelisted: true, approvedCharacter: true, refreshExpiresAt: "2026-08-11T12:00:00Z" };
const readyGate: LaunchGateSnapshot = { profileReady: true, localStackReady: true, accountReady: true, prerequisitesReady: true, veloriaFilesReady: true, verificationFresh: true, blockingCodes: [] };
const online: LocalStackReadiness = { backend: "online", skymp: "online", observedAt: "2026-08-10T12:00:00Z", validUntil: "2026-08-10T12:00:15Z" };
const localWorld = { operationId: null, state: "ready" as const, components: [
  { componentId: "mariadb" as const, label: "MariaDB", state: "ready" as const, remediationCode: null },
  { componentId: "redis" as const, label: "Redis", state: "ready" as const, remediationCode: null },
  { componentId: "fastify" as const, label: "Fastify Backend", state: "ready" as const, remediationCode: null },
  { componentId: "artifact_server" as const, label: "Artifact Server", state: "ready" as const, remediationCode: null },
  { componentId: "skymp" as const, label: "SkyMP Server", state: "ready" as const, remediationCode: null },
], observedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 60_000).toISOString() };
const verified: VerificationSummary = { operationId: "op-1", verificationId: "verify-1", validUntil: "2099-08-11T16:30:00Z", report: { components: [{ component_id: "veloria", relative_path: "Data/Veloria/bridge.bin", expected_size: 2, observed_size: 2, status: "valid", repair_eligible: true }] }, readiness: { skseReady: true, skympReady: true, missingComponents: [], blockingReasons: [] }, warnings: [] };

beforeEach(() => { document.body.innerHTML = '<main id="app"></main>'; });

it("moves from locked through verification to launch, clears pairing, and relocks on stack loss", async () => {
  let stackChecks = 0;
  let gateChecks = 0;
  let worldChecks = 0;
  const bridge: LauncherBridge = {
    restoreSession: vi.fn(async () => session), login: vi.fn(), logout: vi.fn(),
    selectGameDirectory: vi.fn(async () => ({ installationId: "install-1", skyrimRuntime: null, skseRuntime: null })),
    scanPrerequisites: vi.fn(async () => ({ gates: [
      { componentId: "skyrim-runtime", state: "ready", summary: "Verified", remediation: "None" },
      { componentId: "skse", state: "ready", summary: "Verified", remediation: "None" },
      { componentId: "address-library", state: "ready", summary: "Verified", remediation: "None" },
      { componentId: "sse-engine-fixes", state: "ready", summary: "Verified", remediation: "None" },
      { componentId: "skyrim-platform", state: "ready", summary: "Verified", remediation: "None" },
      { componentId: "skymp-client", state: "ready", summary: "Verified", remediation: "None" },
      { componentId: "skymp-settings", state: "ready", summary: "Verified", remediation: "None" },
      { componentId: "open-cities-order", state: "ready", summary: "Verified", remediation: "None" },
    ] })),
    checkLocalStack: vi.fn(async () => ++stackChecks < 5 ? online : { ...online, backend: "unavailable" }),
    getLocalWorld: vi.fn(async () => ++worldChecks < 3 ? localWorld : {
      ...localWorld,
      state: "needs_attention" as const,
      components: localWorld.components.map((component) => component.componentId === "fastify"
        ? { ...component, state: "needs_attention" as const, remediationCode: "backend_unavailable" as const }
        : component),
    }), startLocalWorld: vi.fn(async () => localWorld),
    retryLocalWorld: vi.fn(async () => localWorld), stopLocalWorld: vi.fn(async () => ({ ...localWorld, state: "stopped" as const })),
    getLaunchGate: vi.fn(async () => ++gateChecks < 3 ? readyGate : { ...readyGate, localStackReady: false, blockingCodes: ["local_stack_not_ready"] }),
    verifyInstallation: vi.fn(async (_id, progress) => {
      progress({ sequence: 1, stage: "hashing", completed: 1, total: 2 });
      progress({ sequence: 2, stage: "complete", completed: 2, total: 2 });
      return verified;
    }),
    repairInstallation: vi.fn(), launchGame: vi.fn(async () => ({ launched: true, awaitingGameLink: true })),
    approveGameLink: vi.fn(async () => ({ accepted: true })),
    openPrerequisiteAction: vi.fn(async () => undefined),
    installSignedPrerequisite: vi.fn(async () => ({ gates: [] })),
  };
  renderLauncher(bridge, document.querySelector("#app")!);
  await vi.waitFor(() => expect(document.querySelector('[data-testid="account-card"]')?.textContent).toContain("Sarah"));
  expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(true);
  await click("Select Skyrim");
  await click("Install / Verify Veloria Files");
  await vi.waitFor(() => expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(false));
  (document.querySelector('[data-action="play"]') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(document.querySelector('[data-field="game-link-code"]')).toBeTruthy());
  const code = document.querySelector('[data-field="game-link-code"]') as HTMLInputElement;
  code.value = "KOV7-M2PX";
  (document.querySelector('[data-action="approve-game-link"]') as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(code.value).toBe("");
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toContain("Game linked"));

  // A fresh operation detects local-stack loss and relocks the existing verified selection.
  (document.querySelector('[data-action="play"]') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(document.querySelector('[data-testid="server-live-status"]')?.textContent).toContain("NOT READY"));
  expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(true);
});

async function click(label: string): Promise<void> {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label) as HTMLButtonElement;
  button.click();
  await vi.waitFor(() => {
    const current = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
    expect(current).not.toBe(button);
    expect(current?.getAttribute("aria-busy")).not.toBe("true");
  });
}
