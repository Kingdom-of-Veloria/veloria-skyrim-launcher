import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class<T> {
    onmessage?: (message: T) => void;
  },
  invoke: invokeMock,
}));

import { createTauriBridge, renderLauncher, type LauncherBridge } from "./main";
import type { LocalWorldSnapshot, PrerequisiteSummary, ProgressEvent, VerificationSummary } from "./types";

const validSummary: VerificationSummary = {
  operationId: "operation-1",
  verificationId: "verification-1",
  validUntil: "2099-08-10T12:30:00Z",
  report: {
    components: [
      {
        component_id: "veloria-core",
        relative_path: "Data/Veloria/core.bin",
        expected_size: 4,
        observed_size: 4,
        status: "valid",
        repair_eligible: true,
      },
    ],
  },
  readiness: {
    skseReady: true,
    skympReady: true,
    missingComponents: [],
    blockingReasons: [],
  },
  warnings: [],
};

function fakeBridge(overrides: Partial<LauncherBridge> = {}): LauncherBridge {
  const defaultSession = {
    sessionId: "session-1",
    username: "Dagmar",
    role: "owner",
    whitelisted: true,
    approvedCharacter: true,
    refreshExpiresAt: "2026-09-02T12:00:00Z",
  };
  return {
    restoreSession: vi.fn(async () => defaultSession),
    login: vi.fn(async () => defaultSession),
    logout: vi.fn(async () => undefined),
    selectGameDirectory: vi.fn(async () => ({
      installationId: "installation-1",
      skyrimRuntime: null,
      skseRuntime: null,
    })),
    verifyInstallation: vi.fn(async () => validSummary),
    repairInstallation: vi.fn(async () => validSummary),
    launchGame: vi.fn(async () => ({ launched: true })),
    approveGameLink: vi.fn(async () => ({ accepted: true })),
    openPrerequisiteAction: vi.fn(async () => undefined),
    installSignedPrerequisite: vi.fn(async () => ({ gates: [] })),
    scanPrerequisites: vi.fn(async () => ({
      gates: [
        { componentId: "skyrim-runtime", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required." },
        { componentId: "skse", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required.", action: "none" as const },
        { componentId: "address-library", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required." },
        { componentId: "sse-engine-fixes", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required." },
        { componentId: "skyrim-platform", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required." },
        { componentId: "skymp-client", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required." },
        { componentId: "skymp-settings", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required." },
        { componentId: "open-cities-order", state: "ready" as const, summary: "Prerequisite verified.", remediation: "No action required." },
      ],
    })),
    checkLocalStack: vi.fn(async () => ({
      backend: "online" as const,
      skymp: "online" as const,
      observedAt: "2026-08-10T12:00:00Z",
      validUntil: "2026-08-10T12:00:15Z",
    })),
    getLaunchGate: vi.fn(async () => ({
      profileReady: true,
      localStackReady: true,
      accountReady: true,
      prerequisitesReady: true,
      veloriaFilesReady: true,
      verificationFresh: true,
      blockingCodes: [],
    })),
    getLocalWorld: vi.fn(async () => readyLocalWorld()),
    startLocalWorld: vi.fn(async () => readyLocalWorld()),
    retryLocalWorld: vi.fn(async () => readyLocalWorld()),
    stopLocalWorld: vi.fn(async () => stoppedLocalWorld()),
    provisionLocalStaff: vi.fn(async () => ({ accounts: ["StaffAlice", "StaffBob"] as [string, string] })),
    ...overrides,
  };
}

function readyLocalWorld() {
  return {
    operationId: null, state: "ready" as const,
    components: [
      { componentId: "mariadb" as const, label: "MariaDB", state: "ready" as const, remediationCode: null },
      { componentId: "redis" as const, label: "Redis", state: "ready" as const, remediationCode: null },
      { componentId: "fastify" as const, label: "Fastify Backend", state: "ready" as const, remediationCode: null },
      { componentId: "artifact_server" as const, label: "Artifact Server", state: "ready" as const, remediationCode: null },
      { componentId: "skymp" as const, label: "SkyMP Server", state: "ready" as const, remediationCode: null },
    ],
    observedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 15_000).toISOString(),
  };
}

function stoppedLocalWorld() {
  return {
    ...readyLocalWorld(), state: "stopped" as const,
    components: readyLocalWorld().components.map((component) => ({ ...component, state: "stopped" as const })),
  };
}

async function click(label: string): Promise<void> {
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label
      || candidate.querySelector(".plugin-row-label")?.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  button.click();
  await vi.waitFor(() => {
    const current = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === label
        || candidate.querySelector(".plugin-row-label")?.textContent?.trim() === label,
    );
    expect(current?.getAttribute("aria-busy")).not.toBe("true");
  });
}

async function openPlugin(label: string): Promise<void> {
  if (tab("Plugins").getAttribute("aria-selected") !== "true") await click("Plugins");
  await click(label);
}

async function selectAndScan(): Promise<void> {
  await click("Select Skyrim");
  await click("Scan Installed Files");
}

function tab(label: "Readiness" | "Patches Needed *" | "Plugins"): HTMLButtonElement {
  const result = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find((candidate) => candidate.textContent?.trim() === label);
  if (!result) throw new Error(`Missing tab: ${label}`);
  return result;
}

function root(): HTMLElement {
  return document.querySelector("#app")!;
}

function integritySummary(): string {
  return document.querySelector('[data-testid="integrity-summary"]')?.textContent ?? "";
}

function integrityStatus(): string {
  return document.querySelector('[data-testid="integrity-summary"] .status-title')?.textContent?.trim() ?? "";
}

describe("launcher interface", () => {
  beforeEach(() => {
    document.body.innerHTML = '<main id="app"></main>';
    invokeMock.mockReset();
  });

  it("signs in without retaining or rendering the password", async () => {
    renderLauncher(
      fakeBridge({ restoreSession: vi.fn(async () => null) }),
      document.querySelector("#app")!,
    );
    const identity = document.querySelector('[data-field="identity"]') as HTMLInputElement;
    const password = document.querySelector('[data-field="password"]') as HTMLInputElement;
    identity.value = "Dagmar";
    password.value = "a-secret-password";

    await click("Sign in");

    expect(document.body.textContent).toContain("Dagmar");
    expect(document.body.textContent).toContain("Owner");
    expect(document.body.textContent).not.toContain("a-secret-password");
    expect(document.querySelector('[data-field="password"]')).toBeNull();
  });

  it("keeps Play locked when the account is not whitelisted or approved", async () => {
    const login = vi.fn(async () => ({
      sessionId: "session-1",
      username: "PendingPlayer",
      role: "player",
      whitelisted: false,
      approvedCharacter: false,
      refreshExpiresAt: "2026-09-02T12:00:00Z",
    }));
    renderLauncher(
      fakeBridge({ login, restoreSession: vi.fn(async () => null) }),
      document.querySelector("#app")!,
    );

    (document.querySelector('[data-field="identity"]') as HTMLInputElement).value = "PendingPlayer";
    (document.querySelector('[data-field="password"]') as HTMLInputElement).value = "safe-password";
    await click("Sign in");
    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(document.body.textContent).toContain("Whitelist required");
    expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("asks the native backend to verify the bundled signed manifest without fetching", async () => {
    invokeMock.mockResolvedValue(validSummary);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await createTauriBridge().verifyInstallation("installation-1", () => undefined);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith(
      "verify_installation",
      expect.objectContaining({ installationId: "installation-1" }),
    );
    fetchSpy.mockRestore();
  });

  it("keeps Verify and Play disabled until an installation is selected", () => {
    renderLauncher(fakeBridge(), document.querySelector("#app")!);

    expect((document.querySelector('[data-action="verify"]') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("keeps Play locked when installation cannot repair a blocking integrity failure", async () => {
    const summary: VerificationSummary = {
      ...validSummary,
      report: {
        components: [
          {
            ...validSummary.report.components[0],
            status: "hash-mismatch",
          },
        ],
      },
    };
    const repairInstallation = vi.fn(async () => summary);
    renderLauncher(
      fakeBridge({ verifyInstallation: vi.fn(async () => summary), repairInstallation }),
      document.querySelector("#app")!,
    );

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(integrityStatus()).toBe("Required Repair");
    expect(repairInstallation).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-action="repair"]')).toBeNull();
    expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("shows compatibility warnings separately without blocking a valid installation", async () => {
    const summary: VerificationSummary = {
      ...validSummary,
      warnings: ["Known animation conflict"],
    };
    renderLauncher(
      fakeBridge({ verifyInstallation: vi.fn(async () => summary) }),
      document.querySelector("#app")!,
    );

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(document.querySelector('[data-testid="integrity-summary"]')?.textContent).toContain(
      "Ready",
    );
    expect(document.querySelector('[data-testid="compatibility-warnings"]')?.textContent).toContain(
      "Known animation conflict",
    );
    expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("identifies a successful zero-asset report as an authenticated offline test", async () => {
    const zeroAssetSummary: VerificationSummary = {
      ...validSummary,
      report: { components: [] },
    };
    renderLauncher(
      fakeBridge({ verifyInstallation: vi.fn(async () => zeroAssetSummary) }),
      document.querySelector("#app")!,
    );

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(document.querySelector('[data-testid="integrity-summary"]')?.textContent).toContain(
      "Ready",
    );
    expect(document.querySelector('[data-testid="integrity-summary"]')?.textContent).toContain(
      "Signed development manifest verified; required SkyMP assets are not published.",
    );
  });

  it("uses Awaiting Verification when a non-repairable integrity failure blocks readiness", async () => {
    const summary: VerificationSummary = {
      ...validSummary,
      report: {
        components: [
          {
            ...validSummary.report.components[0],
            status: "hash-mismatch",
            repair_eligible: false,
          },
        ],
      },
    };
    renderLauncher(
      fakeBridge({ verifyInstallation: vi.fn(async () => summary) }),
      root(),
    );

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(integrityStatus()).toBe("Awaiting Verification");
  });

  it("labels a valid empty manifest as Client Not Ready", async () => {
    const summary: VerificationSummary = {
      ...validSummary,
      report: { components: [] },
      readiness: {
        skseReady: true,
        skympReady: false,
        missingComponents: ["Data/Platform/Plugins/skymp5-client.js"],
        blockingReasons: ["The signed manifest does not define the required SkyMP client."],
      },
    };
    renderLauncher(fakeBridge({ verifyInstallation: vi.fn(async () => summary) }), root());
    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");
    expect(integritySummary()).toContain("Client Not Ready");
    expect(integritySummary().trim()).not.toBe("Ready");
  });

  it("labels a fully verified SKSE and SkyMP client as Ready", async () => {
    renderLauncher(fakeBridge(), root());
    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");
    expect(integritySummary()).toContain("Ready");
  });

  it("keeps Play locked when the signed manifest lacks SkyMP prerequisites", async () => {
    const incomplete: VerificationSummary = {
      ...validSummary,
      readiness: {
        skseReady: false,
        skympReady: false,
        missingComponents: ["skse64_loader.exe"],
        blockingReasons: ["Install SKSE at the Skyrim installation root."],
      },
    };
    renderLauncher(
      fakeBridge({ verifyInstallation: vi.fn(async () => incomplete) }),
      document.querySelector("#app")!,
    );

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(document.body.textContent).toContain("Install SKSE at the Skyrim installation root.");
    expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("uses closed no-argument native Local World commands", async () => {
    invokeMock.mockResolvedValue(stoppedLocalWorld());
    const bridge = createTauriBridge();
    await bridge.getLocalWorld();
    await bridge.startLocalWorld();
    await bridge.retryLocalWorld();
    await bridge.stopLocalWorld();
    expect(invokeMock.mock.calls).toEqual([
      ["get_local_world"], ["start_local_world"], ["retry_local_world"], ["stop_local_world"],
    ]);
  });

  it("starts, retries, and explicitly confirms Stop without stopping on dispose", async () => {
    const startLocalWorld = vi.fn(async () => readyLocalWorld());
    const stopLocalWorld = vi.fn(async () => stoppedLocalWorld());
    const view = renderLauncher(fakeBridge({
      getLocalWorld: vi.fn(async () => stoppedLocalWorld()), startLocalWorld, stopLocalWorld,
    }), root());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Stopped"));
    await click("Start");
    expect(startLocalWorld).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(document.querySelector('[data-testid="local-world-components"]')?.textContent)
      .toContain("SkyMP ServerReady"));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click("Stop");
    expect(stopLocalWorld).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await click("Stop");
    expect(stopLocalWorld).toHaveBeenCalledOnce();
    view.dispose();
    expect(stopLocalWorld).toHaveBeenCalledOnce();
    confirm.mockRestore();
  });

  it("continues refreshing Local World snapshots after Start returns", async () => {
    const getLocalWorld = vi.fn()
      .mockResolvedValueOnce(stoppedLocalWorld())
      .mockImplementation(async () => readyLocalWorld());
    const view = renderLauncher(fakeBridge({
      getLocalWorld,
      startLocalWorld: vi.fn(async () => readyLocalWorld()),
      restoreSession: vi.fn(async () => null),
    }), root());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Stopped"));

    await click("Start");
    const callsAfterStart = getLocalWorld.mock.calls.length;
    await vi.waitFor(
      () => expect(getLocalWorld.mock.calls.length).toBeGreaterThan(callsAfterStart),
      { timeout: 1_200 },
    );
    const alicePassword = root().querySelector('[data-field="alice-password"]') as HTMLInputElement;
    alicePassword.value = "Temporary local password";
    const callsBeforeSecondRefresh = getLocalWorld.mock.calls.length;
    await vi.waitFor(
      () => expect(getLocalWorld.mock.calls.length).toBeGreaterThan(callsBeforeSecondRefresh),
      { timeout: 1_200 },
    );
    expect((root().querySelector('[data-field="alice-password"]') as HTMLInputElement).value)
      .toBe("Temporary local password");
    view.dispose();
  });

  it("continues refreshing Local World snapshots after Start reports an error", async () => {
    const getLocalWorld = vi.fn()
      .mockResolvedValueOnce(stoppedLocalWorld())
      .mockImplementation(async () => readyLocalWorld());
    const view = renderLauncher(fakeBridge({
      getLocalWorld,
      startLocalWorld: vi.fn(async () => {
        throw { code: "state_unavailable", message: "The Local World start result was unavailable." };
      }),
      restoreSession: vi.fn(async () => null),
    }), root());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Stopped"));

    await click("Start");
    const callsAfterFailure = getLocalWorld.mock.calls.length;

    await vi.waitFor(
      () => expect(getLocalWorld.mock.calls.length).toBeGreaterThan(callsAfterFailure),
      { timeout: 1_200 },
    );
    await vi.waitFor(() => expect(document.querySelector('[data-testid="local-world-components"]')?.textContent)
      .toContain("SkyMP ServerReady"));
    view.dispose();
  });

  it("continues refreshing Local World snapshots when already ready at startup", async () => {
    const getLocalWorld = vi.fn(async () => readyLocalWorld());
    const view = renderLauncher(fakeBridge({
      getLocalWorld,
      restoreSession: vi.fn(async () => null),
    }), root());
    await vi.waitFor(() => expect(document.body.textContent).toContain("SkyMP ServerReady"));

    const callsAfterStartup = getLocalWorld.mock.calls.length;
    await vi.waitFor(
      () => expect(getLocalWorld.mock.calls.length).toBeGreaterThan(callsAfterStartup),
      { timeout: 1_200 },
    );
    view.dispose();
  });

  it("relocks Play when the absolute Local World snapshot is stale", async () => {
    const stale = { ...readyLocalWorld(), validUntil: new Date(Date.now() - 1).toISOString() };
    renderLauncher(fakeBridge({ getLocalWorld: vi.fn(async () => stale) }), root());
    await selectAndScan();
    await click("Install / Verify Veloria Files");
    expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("relocks Play when a previously ready Local World snapshot expires", async () => {
    const expiring = { ...readyLocalWorld(), validUntil: new Date(Date.now() + 1_000).toISOString() };
    renderLauncher(fakeBridge({ getLocalWorld: vi.fn(async () => expiring) }), root());
    await selectAndScan();
    await click("Install / Verify Veloria Files");
    await vi.waitFor(() => expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled)
      .toBe(false));

    await vi.waitFor(() => expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled)
      .toBe(true), { timeout: 2_000 });
  });

  it("refreshes the absolute Local World snapshot when the launcher regains focus", async () => {
    const getLocalWorld = vi.fn()
      .mockResolvedValueOnce(stoppedLocalWorld())
      .mockResolvedValueOnce(readyLocalWorld());
    const view = renderLauncher(fakeBridge({ getLocalWorld }), root());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Stopped"));

    window.dispatchEvent(new Event("focus"));

    await vi.waitFor(() => expect(getLocalWorld).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(document.querySelector('[data-testid="local-world-components"]')?.textContent)
      .toContain("SkyMP ServerReady"));
    view.dispose();
    window.dispatchEvent(new Event("focus"));
    expect(getLocalWorld).toHaveBeenCalledTimes(2);
  });

  it("restores and scans the saved installation before probing Local World state", async () => {
    type RestoredInstallation = Awaited<ReturnType<NonNullable<LauncherBridge["restoreGameDirectory"]>>>;
    let finishRestore!: (value: RestoredInstallation) => void;
    const restoreGameDirectory = vi.fn(() => new Promise<RestoredInstallation>(
      (resolve) => { finishRestore = resolve; },
    ));
    const scanPrerequisites = vi.fn(async () => ({ gates: [] }));
    const getLocalWorld = vi.fn(async () => readyLocalWorld());

    renderLauncher(fakeBridge({ restoreGameDirectory, scanPrerequisites, getLocalWorld }), root());

    expect(getLocalWorld).not.toHaveBeenCalled();
    finishRestore({
      installationId: "installation-restored",
      skyrimRuntime: null,
      skseRuntime: null,
    });

    await vi.waitFor(() => expect(scanPrerequisites).toHaveBeenCalledWith(
      "installation-restored",
      expect.any(Function),
    ));
    await vi.waitFor(() => expect(getLocalWorld).toHaveBeenCalledOnce());
  });

  it("shows a safe restore failure instead of silently discarding installed-file state", async () => {
    const restoreGameDirectory = vi.fn(async () => {
      throw { code: "state_unavailable", message: "The launcher state is unavailable." };
    });

    renderLauncher(fakeBridge({ restoreGameDirectory }), root());

    await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent)
      .toContain("The launcher state is unavailable."));
  });

  it("retries from a Fastify failure and preserves the other component statuses", async () => {
    const failed: LocalWorldSnapshot = readyLocalWorld();
    failed.state = "needs_attention";
    failed.components = failed.components.map((component) => component.componentId === "fastify"
      ? { ...component, state: "needs_attention" as const, remediationCode: "backend_unavailable" as const }
      : component);
    const retryLocalWorld = vi.fn(async () => readyLocalWorld());
    renderLauncher(fakeBridge({ getLocalWorld: vi.fn(async () => failed), retryLocalWorld }), root());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Fastify BackendNeeds Attention"));
    expect(document.body.textContent).toContain("MariaDBReady");

    await click("Retry");

    expect(retryLocalWorld).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Fastify BackendReady"));
  });

  it("automatically verifies installed Veloria files after the Local World becomes ready", async () => {
    const verifyInstallation = vi.fn()
      .mockRejectedValueOnce(new Error("Local artifact server is offline."))
      .mockResolvedValue(validSummary);
    renderLauncher(fakeBridge({
      restoreSession: vi.fn(async () => null),
      getLocalWorld: vi.fn(async () => stoppedLocalWorld()),
      startLocalWorld: vi.fn(async () => readyLocalWorld()),
      scanPrerequisites: vi.fn(async () => ({
        gates: [],
        managedFilesPresent: true,
      })),
      checkLocalStack: vi.fn(async () => ({
        backend: "not_ready" as const,
        skymp: "not_ready" as const,
        observedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 15_000).toISOString(),
      })),
      verifyInstallation,
    }), root());
    await click("Select Skyrim");
    await vi.waitFor(() => expect(verifyInstallation).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Local artifact server is offline."));
    await vi.waitFor(() => expect(
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Start")?.disabled,
    ).toBe(false));

    await click("Start");

    await vi.waitFor(() => expect(verifyInstallation).toHaveBeenCalledTimes(2));
    expect(verifyInstallation).toHaveBeenLastCalledWith("installation-1", expect.any(Function));
    await vi.waitFor(() => expect(document.body.textContent).toContain("All required managed files passed verification"));
    expect(document.querySelector('[data-testid="server-live-status"]')?.textContent)
      .toContain("LOCAL SERVER ONLINE");
  });

  it("waits for the local backend before restoring a remembered account", async () => {
    let resolveWorld!: (value: Awaited<ReturnType<LauncherBridge["getLocalWorld"]>>) => void;
    const getLocalWorld = vi.fn(() => new Promise<Awaited<ReturnType<LauncherBridge["getLocalWorld"]>>>(
      (resolve) => { resolveWorld = resolve; },
    ));
    const restoreSession = vi.fn(async () => ({
      sessionId: "session-1",
      username: "StaffAlice",
      role: "staff",
      whitelisted: true,
      approvedCharacter: true,
      refreshExpiresAt: "2099-09-02T12:00:00Z",
    }));
    renderLauncher(fakeBridge({ getLocalWorld, restoreSession }), root());

    expect(restoreSession).not.toHaveBeenCalled();
    resolveWorld(readyLocalWorld());

    await vi.waitFor(() => expect(restoreSession).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[data-testid="account-card"]')?.textContent).toContain("StaffAlice");
    expect(document.querySelector('[data-testid="account-card"]')?.textContent).toContain("Sign out");
    expect(document.querySelector('[data-field="password"]')).toBeNull();
  });

  it("creates the two local staff accounts without persisting either password in the UI", async () => {
    const provisionLocalStaff = vi.fn(async () => ({ accounts: ["StaffAlice", "StaffBob"] as [string, string] }));
    renderLauncher(fakeBridge({ restoreSession: vi.fn(async () => null), provisionLocalStaff }), root());
    await vi.waitFor(() => expect(document.body.textContent).toContain("First-time test account setup"));
    const alice = document.querySelector('[data-field="alice-password"]') as HTMLInputElement;
    const bob = document.querySelector('[data-field="bob-password"]') as HTMLInputElement;
    alice.value = "Local Alice test password 2026!";
    bob.value = "Local Bob test password 2026!";
    (document.querySelector('[data-action="provision-staff"]') as HTMLFormElement)
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(provisionLocalStaff).toHaveBeenCalledWith(
      "Local Alice test password 2026!",
      "Local Bob test password 2026!",
    ));
    expect(alice.value).toBe("");
    expect(bob.value).toBe("");
    await vi.waitFor(() => expect(document.body.textContent).toContain("StaffAlice and StaffBob are ready"));
  });

  it("does not fail a successful selection when remembered-session restore is unavailable", async () => {
    const restoreSession = vi.fn(async () => { throw new Error("authentication unavailable"); });
    renderLauncher(fakeBridge({ restoreSession }), root());

    await click("Select Skyrim");

    expect(document.body.textContent).toContain("Installation selected and installed files scanned.");
    expect(document.body.textContent).not.toContain("authentication unavailable");
    expect(document.querySelector('[data-testid="account-card"]')?.textContent).toContain("Sign in");
  });

  it("shows verified Veloria files independently while SkyMP keeps Play locked", async () => {
    const incomplete: VerificationSummary = {
      ...validSummary,
      readiness: {
        skseReady: true,
        skympReady: false,
        missingComponents: ["Data/Platform/Plugins/skymp5-client.js"],
        blockingReasons: ["Install the Veloria SkyMP client."],
      },
    };
    renderLauncher(fakeBridge({ verifyInstallation: vi.fn(async () => incomplete) }), root());

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    const bridgeGate = document.querySelector('[data-gate-id="veloria-bridge"]');
    expect(bridgeGate?.querySelector("[data-status-text]")?.textContent).toBe("VERIFIED");
    expect(bridgeGate?.classList.contains("tone-ready")).toBe(true);
    expect((document.querySelector('[data-action="play"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("ignores stale progress messages", async () => {
    const bridge = fakeBridge({
      verifyInstallation: vi.fn(async (_id, onProgress) => {
        onProgress({ sequence: 2, stage: "hashing", completed: 1, total: 2 });
        onProgress({ sequence: 1, stage: "scanning", completed: 0, total: 2 });
        return validSummary;
      }),
    });
    renderLauncher(bridge, document.querySelector("#app")!);

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(document.querySelector('[data-testid="progress-stage"]')?.textContent).toContain(
      "Hashing",
    );
  });

  it("ignores progress after the view is disposed", async () => {
    let emit: ((event: ProgressEvent) => void) | undefined;
    const bridge = fakeBridge({
      verifyInstallation: vi.fn(
        (_id, onProgress) =>
          new Promise<VerificationSummary>((resolve) => {
            emit = onProgress;
            setTimeout(() => resolve(validSummary), 0);
          }),
      ),
    });
    const view = renderLauncher(bridge, document.querySelector("#app")!);

    await click("Select Skyrim");
    (document.querySelector('[data-action="verify"]') as HTMLButtonElement).click();
    view.dispose();
    emit?.({ sequence: 1, stage: "downloading", completed: 1, total: 1 });

    expect(document.querySelector('[data-testid="progress-stage"]')).toBeNull();
  });

  it("installs or verifies managed files in one action and launches without a plaintext ticket handoff", async () => {
    const broken: VerificationSummary = {
      ...validSummary,
      report: {
        components: [
          { ...validSummary.report.components[0], status: "missing" },
        ],
      },
    };
    const verifyInstallation = vi.fn(async () => broken);
    const repairInstallation = vi.fn(async () => validSummary);
    const bridge = fakeBridge({ verifyInstallation, repairInstallation });
    renderLauncher(bridge, document.querySelector("#app")!);

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(verifyInstallation).toHaveBeenCalledTimes(1);
    expect(repairInstallation).toHaveBeenCalledWith(
      "installation-1",
      "verification-1",
      expect.any(Function),
    );

    const play = document.querySelector('[data-action="play"]') as HTMLButtonElement;
    expect(play.disabled).toBe(false);
    play.click();
    await vi.waitFor(() => {
      expect(bridge.launchGame).toHaveBeenCalledWith(
        "session-1",
        "installation-1",
        "verification-1",
      );
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[role="status"]')?.textContent).toContain("Skyrim started");
    });
  });

  it("does not download managed files when install or verify finds valid files", async () => {
    const verifyInstallation = vi.fn(async () => validSummary);
    const repairInstallation = vi.fn(async () => validSummary);
    renderLauncher(fakeBridge({ verifyInstallation, repairInstallation }), document.querySelector("#app")!);

    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");

    expect(verifyInstallation).toHaveBeenCalledTimes(1);
    expect(repairInstallation).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("All required managed files passed verification.");
  });

  it("runs prerequisite scanning through its offline native command and forwards progress", async () => {
    const progress: ProgressEvent[] = [];
    invokeMock.mockImplementationOnce(async (command, args: { progress: { onmessage?: (event: ProgressEvent) => void } }) => {
      expect(command).toBe("scan_prerequisites");
      args.progress.onmessage?.({ sequence: 1, stage: "scanning", completed: 0, total: 8 });
      args.progress.onmessage?.({ sequence: 10, stage: "complete", completed: 8, total: 8 });
      return { gates: [] };
    });

    await createTauriBridge().scanPrerequisites("installation-1", (event) => progress.push(event));

    expect(progress.map((event) => [event.stage, event.completed, event.total])).toEqual([
      ["scanning", 0, 8],
      ["complete", 8, 8],
    ]);
  });

  it("passes only the selected component identifier to the native official action command", async () => {
    invokeMock.mockResolvedValue(undefined);

    await createTauriBridge().openPrerequisiteAction("skse");

    expect(invokeMock).toHaveBeenCalledWith("open_prerequisite_action", {
      componentId: "skse",
    });
    const [, payload] = invokeMock.mock.calls[0];
    expect(payload).not.toHaveProperty("url");
    expect(payload).not.toHaveProperty("path");
    expect(payload).not.toHaveProperty("executable");
    expect(payload).not.toHaveProperty("arguments");
  });

  it("passes only installation and the trusted component id to signed package installation", async () => {
    invokeMock.mockResolvedValue({ gates: [] });
    const progress: ProgressEvent[] = [];

    await createTauriBridge().installSignedPrerequisite(
      "installation-1",
      "skymp-client",
      (event) => progress.push(event),
    );

    expect(invokeMock).toHaveBeenCalledWith(
      "install_signed_prerequisite",
      expect.objectContaining({ installationId: "installation-1", componentId: "skymp-client" }),
    );
    const [, payload] = invokeMock.mock.calls[0];
    expect(payload).not.toHaveProperty("url");
    expect(payload).not.toHaveProperty("path");
  });

  it("shows the five narrow assistant actions and uses dependency order", async () => {
    const scanPrerequisites = vi.fn(async () => ({
      gates: [
        { componentId: "skyrim-runtime", state: "ready" as const, summary: "Ready", remediation: "" },
        { componentId: "skse", state: "missing" as const, summary: "Missing", remediation: "Install SKSE", action: "open-official-page" as const },
        { componentId: "skymp-client", state: "missing" as const, summary: "Missing", remediation: "Install SkyMP", action: "install-signed-package" as const },
      ],
    }));
    const openPrerequisiteAction = vi.fn(async () => undefined);
    renderLauncher(fakeBridge({ scanPrerequisites, openPrerequisiteAction }), root());

    for (const label of [
      "Install Skyrim",
      "Install Prerequisites",
      "Scan Installed Files",
      "Install / Verify Veloria Files",
    ]) expect(document.body.textContent).toContain(label);

    await click("Select Skyrim");
    await click("Install Prerequisites");
    expect(openPrerequisiteAction).toHaveBeenCalledWith("skse");
  });

  it("installs the single signed SkyMP package and rescans from its authoritative result", async () => {
    const missing = {
      gates: [
        { componentId: "skyrim-runtime", state: "ready" as const, summary: "Ready", remediation: "" },
        { componentId: "skse", state: "ready" as const, summary: "Ready", remediation: "", action: "none" as const },
        { componentId: "skymp-client", state: "missing" as const, summary: "Missing", remediation: "Install", action: "install-signed-package" as const },
        { componentId: "skymp-settings", state: "missing" as const, summary: "Missing", remediation: "Install", action: "install-signed-package" as const },
      ],
    };
    const ready = { gates: missing.gates.map((gate) => ({ ...gate, state: "ready" as const, action: "none" as const })) };
    const installSignedPrerequisite = vi.fn(async (_installation, _component, onProgress) => {
      onProgress({ sequence: 1, stage: "downloading", completed: 2, total: 4 });
      onProgress({ sequence: 2, stage: "complete", completed: 4, total: 4 });
      return ready;
    });
    renderLauncher(fakeBridge({
      scanPrerequisites: vi.fn(async () => missing),
      installSignedPrerequisite,
    }), root());

    await click("Select Skyrim");
    await click("Install Prerequisites");

    expect(installSignedPrerequisite).toHaveBeenCalledWith(
      "installation-1",
      "skymp-client",
      expect.any(Function),
    );
    expect(document.querySelector('[data-gate-id="skymp-client"]')?.textContent).toContain("VERIFIED");
  });

  it("renders a terminal failed retry state without erasing the prior scan", async () => {
    const missing = {
      gates: [{ componentId: "skymp-client", state: "missing" as const, summary: "Still missing", remediation: "Retry", action: "install-signed-package" as const }],
    };
    const installSignedPrerequisite = vi.fn(async (_installation, _component, onProgress) => {
      onProgress({ sequence: 1, stage: "failed", completed: 1, total: 1 });
      throw { code: "prerequisite_install_failed", message: "The signed package could not be installed." };
    });
    renderLauncher(fakeBridge({
      scanPrerequisites: vi.fn(async () => missing),
      installSignedPrerequisite,
    }), root());
    await click("Select Skyrim");
    (document.querySelector('[data-action="install-prerequisites"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("FAILED — RETRY"));
    expect(document.body.textContent).toContain("Still missing");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("could not be installed");
  });

  it("opens the reviewed prerequisite destination then offers Scan Again without auto-passing", async () => {
    const scanPrerequisites = vi.fn(async () => ({
      gates: [
        {
          componentId: "skse",
          state: "missing" as const,
          summary: "A required prerequisite is missing.",
          remediation: "Install SKSE from its official page.",
          action: "open-official-page" as const,
        },
      ],
    }));
    const openPrerequisiteAction = vi.fn(async () => undefined);
    renderLauncher(
      fakeBridge({ scanPrerequisites, openPrerequisiteAction }),
      document.querySelector("#app")!,
    );
    await click("Select Skyrim");
    (document.querySelector('[data-gate-id="skse"]') as HTMLButtonElement).click();
    await click("Open Official Page");

    expect(openPrerequisiteAction).toHaveBeenCalledWith("skse");
    expect(scanPrerequisites).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-gate-id="skse"]')?.textContent).toContain("BLOCKED");

    await click("Scan Again");
    expect(scanPrerequisites).toHaveBeenCalledTimes(2);
  });

  it("scans once after selection and permits repeated manual scans without verification", async () => {
    const scanPrerequisites = vi.fn(async () => fakeBridge().scanPrerequisites("installation-1", () => undefined));
    const verifyInstallation = vi.fn(async () => validSummary);
    renderLauncher(
      fakeBridge({ scanPrerequisites, verifyInstallation }),
      document.querySelector("#app")!,
    );

    await click("Select Skyrim");
    await click("Scan Installed Files");

    expect(scanPrerequisites).toHaveBeenCalledTimes(2);
    expect(verifyInstallation).not.toHaveBeenCalled();
  });

  it("automatically verifies managed Veloria files after a trusted scan", async () => {
    const scanPrerequisites = vi.fn(async () => ({
      ...await fakeBridge().scanPrerequisites("installation-1", () => undefined),
      managedFilesPresent: true,
    }));
    const verifyInstallation = vi.fn(async () => validSummary);
    renderLauncher(
      fakeBridge({ scanPrerequisites, verifyInstallation, restoreSession: vi.fn(async () => null) }),
      document.querySelector("#app")!,
    );

    await click("Select Skyrim");

    await vi.waitFor(() => expect(verifyInstallation).toHaveBeenCalledTimes(1));
    expect(document.querySelector('[data-gate-id="veloria-bridge"]')?.textContent).toContain("VERIFIED");
    expect(document.querySelector('[data-action="play"]')?.textContent).toContain("PLAY LOCKED");
  });

  it("keeps the completed prerequisite result visible while a replacement scan runs", async () => {
    let finishRescan!: (value: Awaited<ReturnType<LauncherBridge["scanPrerequisites"]>>) => void;
    const completed = await fakeBridge().scanPrerequisites("installation-1", () => undefined);
    const scanPrerequisites = vi
      .fn()
      .mockResolvedValueOnce(completed)
      .mockImplementationOnce(() => new Promise((resolve) => { finishRescan = resolve; }));
    renderLauncher(fakeBridge({ scanPrerequisites }), document.querySelector("#app")!);
    await click("Select Skyrim");

    (document.querySelector('[data-action="scan-prerequisites"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(scanPrerequisites).toHaveBeenCalledTimes(2));

    expect(document.body.textContent).toContain("Prerequisite verified.");
    finishRescan(completed);
    await vi.waitFor(() => {
      expect((document.querySelector('[data-action="scan-prerequisites"]') as HTMLButtonElement).getAttribute("aria-busy")).not.toBe("true");
    });
  });

  it("keeps the last completed verification visible after a later verification fails", async () => {
    const verifyInstallation = vi
      .fn()
      .mockResolvedValueOnce(validSummary)
      .mockRejectedValueOnce({ code: "manifest_rejected", message: "The signed launcher manifest was rejected." });
    renderLauncher(fakeBridge({ verifyInstallation }), document.querySelector("#app")!);
    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");
    expect(integrityStatus()).toBe("Ready");

    await click("Install / Verify Veloria Files");

    expect(integrityStatus()).toBe("Ready");
    expect(document.body.textContent).toContain("The signed launcher manifest was rejected.");
    expect(document.body.textContent).not.toContain("Scanning 0%");
  });

  it("renders the approved wallpaper-first Command Center hierarchy without raw paths", () => {
    renderLauncher(fakeBridge(), root());

    expect(document.querySelector('[data-testid="local-command-center"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="brand-status"]')?.textContent).toContain(
      "LOCAL STAFF TEST",
    );
    expect(document.querySelector('[data-testid="realm-readiness"]')).toBeTruthy();
    expect(document.querySelectorAll('[data-testid="readiness-gate"]')).toHaveLength(9);
    expect(document.querySelector('[data-testid="account-card"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="local-world-card"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="local-world-components"]')?.textContent).toContain("MariaDB");
    expect(document.querySelector('[data-testid="local-world-components"]')?.textContent).toContain("Artifact Server");
    expect(document.querySelector('[data-action="start-local-world"]')).toBeTruthy();
    expect(document.querySelector('[data-action="retry-local-world"]')).toBeTruthy();
    expect(document.querySelector('[data-action="stop-local-world"]')).toBeTruthy();
    expect(document.querySelector('[data-action="play"]')?.textContent).toContain("PLAY LOCKED");
    expect(document.querySelector('[data-testid="raw-path"]')).toBeNull();
    expect(document.querySelector('.secondary-dashboard')).toBeNull();
  });

  it("keeps the side rail outside the independently scrolling tab panels", () => {
    renderLauncher(fakeBridge(), root());

    const workspace = document.querySelector('[data-testid="center-workspace"]')!;
    const rail = document.querySelector('[data-testid="side-rail"]')!;

    expect(workspace.contains(rail)).toBe(false);
    expect(document.querySelectorAll(".center-scroll-region")).toHaveLength(3);
  });

  it("uses accessible live status, text statuses, and ordered controls", () => {
    renderLauncher(fakeBridge(), root());
    expect(document.querySelector('[data-testid="server-live-status"]')?.getAttribute("aria-live"))
      .toBe("polite");
    expect(document.querySelectorAll('[data-testid="readiness-gate"] [data-status-text]'))
      .toHaveLength(9);
    const focusable = [...document.querySelectorAll("button, input")]
      .map((element) => element.getAttribute("data-action") ?? element.getAttribute("data-field"));
    expect(focusable).toContain("identity");
    expect(focusable.indexOf("identity")).toBeLessThan(focusable.indexOf("play"));
    expect(document.querySelector("[tabindex]:not([tabindex='0']):not([tabindex='-1'])")).toBeNull();
  });

  it("renders dedicated plugin rows with persistent status text and expansion indicators", async () => {
    renderLauncher(fakeBridge(), root());
    await click("Plugins");

    const rows = [...document.querySelectorAll<HTMLButtonElement>(".plugin-row-toggle")];
    expect(rows).toHaveLength(9);
    expect(document.querySelector(".readiness-gate [data-plugin-id]")).toBeNull();
    for (const row of rows) {
      expect(row.querySelector(".plugin-row-status")?.textContent?.trim()).not.toBe("");
      expect(row.querySelector(".plugin-row-indicator")?.textContent).toBe("\u25b6");
    }

    await click("Skyrim Platform 2.9.0");
    const expanded = document.querySelector<HTMLButtonElement>(
      '[data-plugin-id="skyrim-platform"]',
    )!;
    expect(expanded.querySelector(".plugin-row-indicator")?.textContent).toBe("\u25bc");
  });

  it("restores focus to a selected tab and toggled plugin after repaint", () => {
    renderLauncher(fakeBridge(), root());
    const plugins = tab("Plugins");
    plugins.focus();
    plugins.click();

    expect(document.activeElement).toBe(tab("Plugins"));

    const plugin = document.querySelector<HTMLButtonElement>(
      '[data-plugin-id="skyrim-platform"]',
    )!;
    plugin.focus();
    plugin.click();

    expect(document.activeElement).toBe(
      document.querySelector<HTMLButtonElement>('[data-plugin-id="skyrim-platform"]'),
    );
  });

  it("disables plugin actions until Skyrim is selected and explains how to enable them", async () => {
    const open = vi.fn(async () => undefined);
    renderLauncher(fakeBridge({ openPrerequisiteAction: open }), root());
    await openPlugin("Skyrim Platform 2.9.0");

    const disabledAction = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Open Official Page")!;
    expect(disabledAction.disabled).toBe(true);
    expect(disabledAction.getAttribute("aria-describedby")).toBe(
      "plugin-action-reason-skyrim-platform",
    );
    expect(document.querySelector("#plugin-action-reason-skyrim-platform")?.textContent).toBe(
      "Select Skyrim before this action is available.",
    );
    disabledAction.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(open).not.toHaveBeenCalled();

    await click("Readiness");
    await click("Select Skyrim");
    await click("Plugins");
    expect(document.querySelector('[data-plugin-id="skyrim-platform"]')?.getAttribute("aria-expanded"))
      .toBe("true");
    const enabledAction = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Open Official Page")!;
    expect(enabledAction.disabled).toBe(false);
    expect(enabledAction.hasAttribute("aria-describedby")).toBe(false);
  });

  it("renders one expanded row and routes only its reviewed action", async () => {
    const open = vi.fn(async () => undefined);
    renderLauncher(fakeBridge({ openPrerequisiteAction: open }), root());
    await selectAndScan();
    await click("Plugins");
    await click("Skyrim Platform 2.9.0");
    expect(document.querySelectorAll('[data-testid="plugin-details"]')).toHaveLength(1);
    await click("Open Official Page");
    expect(open).toHaveBeenCalledWith("skyrim-platform");
  });

  it("uses existing signed install and managed verification commands", async () => {
    const installedSummary: PrerequisiteSummary = { gates: [
      { componentId: "skymp-client", state: "ready", summary: "Prerequisite verified.", remediation: "No action required.", action: "none" },
      { componentId: "skymp-settings", state: "ready", summary: "Prerequisite verified.", remediation: "No action required.", action: "none" },
    ] };
    const install = vi.fn(async () => installedSummary);
    const verify = vi.fn(async () => validSummary);
    renderLauncher(fakeBridge({ installSignedPrerequisite: install, verifyInstallation: verify }), root());
    await selectAndScan();
    await openPlugin("Veloria SkyMP client");
    await click("Install Signed Package");
    expect(install).toHaveBeenCalledWith("installation-1", "skymp-client", expect.any(Function));
    await openPlugin("Veloria bridge files");
    await click("Install / Verify Veloria Files");
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("switches tabs with ArrowRight and keeps account controls mounted", async () => {
    renderLauncher(fakeBridge(), root());
    const readiness = tab("Readiness");
    readiness.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(tab("Patches Needed *").getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('[data-testid="account-card"]')).toBeTruthy();
    expect(document.querySelector('[data-action="play"]')).toBeTruthy();
  });

  it("opens and focuses the matching plugin when a readiness gate is selected", () => {
    renderLauncher(fakeBridge(), root());
    const openCities = document.querySelector('[data-gate-id="open-cities"]') as HTMLButtonElement;
    openCities.click();

    const plugin = document.querySelector('[data-plugin-id="open-cities"]') as HTMLButtonElement;
    expect(tab("Plugins").getAttribute("aria-selected")).toBe("true");
    expect(plugin.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(plugin);
    expect(document.querySelector(".remediation-card")).toBeNull();
    expect(document.querySelector('[data-testid="raw-path"]')).toBeNull();
  });

  it("clears the one-time game-link code before awaiting network approval", async () => {
    let finish!: (value: { accepted: boolean }) => void;
    const approveGameLink = vi.fn(() => new Promise<{ accepted: boolean }>((resolve) => {
      finish = resolve;
    }));
    const bridge = fakeBridge({ approveGameLink });
    renderLauncher(bridge, root());
    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");
    (document.querySelector('[data-action="play"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('[data-field="game-link-code"]')).toBeTruthy());
    const code = document.querySelector('[data-field="game-link-code"]') as HTMLInputElement;
    code.value = "KOV7-M2PX";
    (document.querySelector('[data-action="approve-game-link"]') as HTMLFormElement)
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect((document.querySelector('[data-field="game-link-code"]') as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("KOV7-M2PX");
    finish({ accepted: true });
    await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toContain("Game linked"));
  });

  it("keeps the launcher open and approves the code shown inside Skyrim", async () => {
    const approveGameLink = vi.fn(async () => ({ accepted: true }));
    const bridge = fakeBridge({ approveGameLink });
    renderLauncher(bridge, root());
    await click("Select Skyrim");
    await click("Install / Verify Veloria Files");
    (document.querySelector('[data-action="play"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(bridge.launchGame).toHaveBeenCalled());
    await vi.waitFor(() => {
      expect(document.querySelector('[data-field="game-link-code"]')).toBeTruthy();
    });
    const code = document.querySelector('[data-field="game-link-code"]') as HTMLInputElement;
    code.value = "KOV7-M2PX";
    (document.querySelector('[data-action="approve-game-link"]') as HTMLFormElement)
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(approveGameLink).toHaveBeenCalledWith("session-1", "KOV7-M2PX");
      expect(document.querySelector('[role="status"]')?.textContent).toContain("Game linked");
    });
  });
});
