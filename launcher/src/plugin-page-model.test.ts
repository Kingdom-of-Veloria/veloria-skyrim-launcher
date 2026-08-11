import { describe, expect, it } from "vitest";

import { derivePluginPageView } from "./plugin-page-model";

describe("plugin page model", () => {
  it("groups attention before verified dependencies without exposing paths", () => {
    const view = derivePluginPageView({
      gates: [
        { id: "skyrim-platform", componentId: "skyrim-platform", label: "Skyrim Platform 2.9.0", summary: "Missing", remediation: "Install it.", tone: "blocked", statusText: "BLOCKED", action: "open-official-page" },
        { id: "veloria-bridge", componentId: "veloria-bridge", label: "Veloria bridge files", summary: "Verified", remediation: "No action required.", tone: "ready", statusText: "VERIFIED", action: "none" },
      ],
      prerequisites: { gates: [
        { componentId: "skyrim-platform", state: "missing", observedVersion: null, expectedVersion: "2.9.0", summary: "Missing", remediation: "Install it.", action: "open-official-page" },
      ] },
      hasRepairableManagedFiles: false,
    });
    expect(view.groups.map((group) => group.id)).toEqual(["needs-attention", "required"]);
    expect(view.groups[0]!.rows[0]).toMatchObject({
      id: "skyrim-platform",
      status: "Missing",
      expectedVersion: "2.9.0",
      action: { kind: "open-official-page", label: "Open Official Page" },
    });
    expect(JSON.stringify(view)).not.toContain("Data/");
  });

  it("keeps verified Veloria files independent from missing SkyMP", () => {
    const view = derivePluginPageView({
      gates: [
        { id: "skymp-client", componentId: "skymp-client", label: "Veloria SkyMP client", summary: "Missing", remediation: "Install it.", tone: "blocked", statusText: "BLOCKED", action: "install-signed-package" },
        { id: "veloria-bridge", componentId: "veloria-bridge", label: "Veloria bridge files", summary: "Verified", remediation: "No action required.", tone: "ready", statusText: "VERIFIED", action: "none" },
      ],
      prerequisites: { gates: [
        { componentId: "skymp-client", state: "download_available", summary: "Missing", remediation: "Install it.", action: "install-signed-package" },
      ] },
      hasRepairableManagedFiles: false,
    });
    const rows = view.groups.flatMap((group) => group.rows);
    expect(rows.find((row) => row.id === "veloria-bridge")?.status).toBe("Verified");
    expect(rows.find((row) => row.id === "skymp-client")?.action?.kind).toBe("install-signed-package");
  });

  it("fails closed when a third-party component reports a signed-package action", () => {
    const view = derivePluginPageView({
      gates: [{
        id: "skyrim-platform",
        componentId: "skyrim-platform",
        label: "Skyrim Platform 2.9.0",
        summary: "Missing",
        remediation: "Install it.",
        tone: "blocked",
        statusText: "BLOCKED",
        action: "install-signed-package",
      }],
      prerequisites: { gates: [{
        componentId: "skyrim-platform",
        state: "download_available",
        summary: "Missing",
        remediation: "Install it.",
        action: "install-signed-package",
      }] },
      hasRepairableManagedFiles: false,
    });

    expect(view.groups[0]?.rows[0]?.action).toBeNull();
  });

  it("keeps ready components limited to their reviewed catalog actions", () => {
    const view = derivePluginPageView({
      gates: [
        { id: "skyrim-platform", componentId: "skyrim-platform", label: "Skyrim Platform 2.9.0", summary: "Verified", remediation: "No action required.", tone: "ready", statusText: "VERIFIED", action: "none" },
        { id: "skymp-client", componentId: "skymp-client", label: "Veloria SkyMP client", summary: "Verified", remediation: "No action required.", tone: "ready", statusText: "VERIFIED", action: "none" },
      ],
      prerequisites: { gates: [
        { componentId: "skyrim-platform", state: "ready", summary: "Verified", remediation: "No action required.", action: "none" },
        { componentId: "skymp-client", state: "ready", summary: "Verified", remediation: "No action required.", action: "none" },
      ] },
      hasRepairableManagedFiles: false,
    });

    const rows = view.groups.flatMap((group) => group.rows);
    expect(rows.find((row) => row.id === "skyrim-platform")?.action).toEqual({
      kind: "open-official-page",
      label: "Open Official Page",
    });
    expect(rows.find((row) => row.id === "skymp-client")?.action).toEqual({
      kind: "install-signed-package",
      label: "Install Signed Package",
    });
  });
});
