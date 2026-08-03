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
  warnings: [],
};

function fakeBridge(overrides: Partial<LauncherBridge> = {}): LauncherBridge {
  return {
    selectGameDirectory: vi.fn(async () => ({
      installationId: "installation-1",
      skyrimRuntime: null,
      skseRuntime: null,
    })),
    verifyInstallation: vi.fn(async () => validSummary),
    repairInstallation: vi.fn(async () => validSummary),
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

describe("launcher interface", () => {
  beforeEach(() => {
    document.body.innerHTML = '<main id="app"></main>';
    invokeMock.mockReset();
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

    expect(document.querySelector('[data-testid="integrity-summary"]')?.textContent).toContain(
      "Required repair",
    );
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
      "Signed offline test manifest verified; no managed assets listed.",
    );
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

  it("repairs eligible files and only then unlocks the non-launching Play control", async () => {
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
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "Game launching is not enabled in this build.",
    );
    expect(Object.hasOwn(bridge, "launchGame")).toBe(false);
  });
});
