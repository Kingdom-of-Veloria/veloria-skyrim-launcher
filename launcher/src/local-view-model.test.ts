import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { deriveLocalLauncherView, type LocalLauncherState } from "./local-view-model";

const readyState: LocalLauncherState = {
  launchGate: {
    profileReady: true,
    localStackReady: true,
    accountReady: true,
    prerequisitesReady: true,
    veloriaFilesReady: true,
    verificationFresh: true,
    blockingCodes: [],
  },
  prerequisites: {
    gates: [
      { componentId: "skyrim-runtime", state: "ready", summary: "Skyrim 1.6.1170", remediation: "" },
      { componentId: "skse-skymp", state: "ready", summary: "SKSE and SkyMP detected", remediation: "" },
      { componentId: "open-cities-order", state: "ready", summary: "Open Cities order verified", remediation: "" },
    ],
  },
  localStack: { backend: "online", skymp: "online" },
  account: { username: "Sarah", role: "staff" },
  progress: null,
  gameLaunched: false,
};

describe("local launcher view model", () => {
  it("keeps the exact approved wallpaper bytes", async () => {
    const bytes = await readFile("src/assets/veloria-local-test-wallpaper.png");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "3e7a63036dbc1eded5dd6def95f0dc41ee134e2e8b95405b8abe6dc3d939f288",
    );
    expect(bytes.byteLength).toBe(2_728_524);
  });

  it("keeps responsive 200-percent fallback and reduced-motion support", async () => {
    const css = new TextDecoder().decode(await readFile("src/styles.css"));
    expect(css).toContain("@media (max-width: 900px)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("transition: none !important");
  });

  it("maps authoritative readiness into the four compact gates and active Play", () => {
    const view = deriveLocalLauncherView(readyState);
    expect(view.playEnabled).toBe(true);
    expect(view.playLabel).toBe("PLAY LOCAL TEST");
    expect(view.serverLabel).toBe("LOCAL SERVER ONLINE");
    expect(view.gates.map((gate) => gate.id)).toEqual([
      "skyrim-runtime",
      "skse-skymp",
      "open-cities",
      "veloria-bridge",
    ]);
    expect(view.gates.every((gate) => gate.tone === "ready")).toBe(true);
  });

  it("shows operation progress in place of the managed-files gate", () => {
    const view = deriveLocalLauncherView({
      ...readyState,
      progress: { sequence: 2, stage: "hashing", completed: 3, total: 4 },
    });
    expect(view.playEnabled).toBe(false);
    expect(view.gates.at(-1)).toMatchObject({ tone: "checking", progressPercent: 75 });
  });

  it("uses the explicit MO2 remediation and never infers readiness", () => {
    const view = deriveLocalLauncherView({
      ...readyState,
      launchGate: { ...readyState.launchGate!, prerequisitesReady: false, blockingCodes: ["prerequisites_not_ready"] },
      prerequisites: {
        gates: [{
          componentId: "deployment-manager",
          state: "unsupported-manager",
          summary: "Mod Organizer 2 detected",
          remediation: "Not supported in Target 1 — Please use direct or Vortex deployment.",
        }],
      },
    });
    expect(view.playEnabled).toBe(false);
    expect(view.gates.find((gate) => gate.id === "open-cities")?.remediation).toContain(
      "Not supported in Target 1",
    );
  });

  it("switches to the game-link panel only after a verified launch", () => {
    expect(deriveLocalLauncherView({ ...readyState, gameLaunched: true }).showGameLink).toBe(true);
    expect(deriveLocalLauncherView(readyState).showGameLink).toBe(false);
  });
});
