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
      { componentId: "skse", state: "ready", summary: "SKSE 2.2.6", remediation: "", action: "none" },
      { componentId: "address-library", state: "ready", summary: "Address Library", remediation: "", action: "none" },
      { componentId: "sse-engine-fixes", state: "ready", summary: "SSE Engine Fixes", remediation: "", action: "none" },
      { componentId: "skyrim-platform", state: "ready", summary: "Skyrim Platform 2.9.0", remediation: "", action: "none" },
      { componentId: "skymp-client", state: "ready", summary: "SkyMP client", remediation: "", action: "none" },
      { componentId: "skymp-settings", state: "ready", summary: "SkyMP settings", remediation: "", action: "none" },
      { componentId: "open-cities-order", state: "ready", summary: "Open Cities order verified", remediation: "" },
    ],
  },
  localStack: { backend: "online", skymp: "online" },
  account: { username: "Sarah", role: "staff" },
  progress: null,
  gameLaunched: false,
  verificationValid: true,
  verificationFresh: true,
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

  it("maps authoritative readiness into independent component gates and active Play", () => {
    const view = deriveLocalLauncherView(readyState);
    expect(view.playEnabled).toBe(true);
    expect(view.playLabel).toBe("PLAY LOCAL TEST");
    expect(view.serverLabel).toBe("LOCAL SERVER ONLINE");
    expect(view.gates.map((gate) => gate.id)).toEqual([
      "skyrim-runtime",
      "skse",
      "address-library",
      "sse-engine-fixes",
      "skyrim-platform",
      "skymp-client",
      "skymp-settings",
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

  it("distinguishes installed managed files that still require fresh verification", () => {
    const view = deriveLocalLauncherView({
      ...readyState,
      launchGate: { ...readyState.launchGate!, veloriaFilesReady: false, verificationFresh: false },
      prerequisites: { ...readyState.prerequisites!, managedFilesPresent: true },
      verificationValid: false,
      verificationFresh: false,
    });

    expect(view.gates.at(-1)).toMatchObject({
      summary: "Installed — verification required.",
      statusText: "VERIFY",
      tone: "attention",
    });
    expect(view.playEnabled).toBe(false);
  });

  it("shows verified managed files while signed out and keeps Play locked", () => {
    const view = deriveLocalLauncherView({
      ...readyState,
      account: null,
      launchGate: null,
      verificationValid: true,
      verificationFresh: true,
    });

    expect(view.gates.at(-1)).toMatchObject({
      summary: "Signed Veloria files verified.",
      statusText: "VERIFIED",
      tone: "ready",
    });
    expect(view.playEnabled).toBe(false);
  });

  it("uses an accessible indeterminate state while preparing a signed manifest", () => {
    const view = deriveLocalLauncherView({
      ...readyState,
      progress: { sequence: 1, stage: "preparing", completed: 0, total: 1 },
    });
    expect(view.gates.at(-1)).toMatchObject({
      tone: "checking",
      progressPercent: undefined,
      progressIndeterminate: true,
    });
  });

  it("uses the explicit MO2 remediation and never infers readiness", () => {
    const view = deriveLocalLauncherView({
      ...readyState,
      launchGate: { ...readyState.launchGate!, prerequisitesReady: false, blockingCodes: ["prerequisites_not_ready"] },
      prerequisites: {
        gates: [{
          componentId: "deployment-manager",
          state: "unsupported_manager",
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
