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
import type { ProgressEvent, VerificationSummary } from "./types";

const validSummary: VerificationSummary = {
  operationId: "operation-1",
  verificationId: "verification-1",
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
    ...overrides,
  };
}

async function click(label: string): Promise<void> {
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  button.click();
  await vi.waitFor(() => {
    const current = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    expect(current?.getAttribute("aria-busy")).not.toBe("true");
  });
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
    await click("Verify");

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

  it("keeps Play locked and exposes repair for blocking integrity failures", async () => {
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
    renderLauncher(
      fakeBridge({ verifyInstallation: vi.fn(async () => summary) }),
      document.querySelector("#app")!,
    );

    await click("Select Skyrim");
    await click("Verify");

    expect(integrityStatus()).toBe("Required Repair");
    expect((document.querySelector('[data-action="repair"]') as HTMLButtonElement).disabled).toBe(
      false,
    );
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
    await click("Verify");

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
    await click("Verify");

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
    await click("Verify");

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
    await click("Verify");
    expect(integritySummary()).toContain("Client Not Ready");
    expect(integritySummary().trim()).not.toBe("Ready");
  });

  it("labels a fully verified SKSE and SkyMP client as Ready", async () => {
    renderLauncher(fakeBridge(), root());
    await click("Select Skyrim");
    await click("Verify");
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
    await click("Verify");

    expect(document.body.textContent).toContain("Install SKSE at the Skyrim installation root.");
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
    await click("Verify");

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

  it("repairs eligible files and launches without a plaintext ticket handoff", async () => {
    const broken: VerificationSummary = {
      ...validSummary,
      report: {
        components: [
          { ...validSummary.report.components[0], status: "missing" },
        ],
      },
    };
    const bridge = fakeBridge({
      verifyInstallation: vi.fn(async () => broken),
      repairInstallation: vi.fn(async () => validSummary),
    });
    renderLauncher(bridge, document.querySelector("#app")!);

    await click("Select Skyrim");
    await click("Verify");
    await click("Repair eligible files");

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

  it("keeps the launcher open and approves the code shown inside Skyrim", async () => {
    const approveGameLink = vi.fn(async () => ({ accepted: true }));
    const bridge = fakeBridge({ approveGameLink });
    renderLauncher(bridge, root());
    await click("Select Skyrim");
    await click("Verify");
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
