import { describe, expect, it } from "vitest";

import { buildLocalWorldView } from "./local-world-model";
import type { LocalWorldSnapshot } from "./types";

const snapshot: LocalWorldSnapshot = {
  operationId: null,
  state: "ready",
  components: [
    { componentId: "mariadb", label: "MariaDB", state: "ready", remediationCode: null },
    { componentId: "redis", label: "Redis", state: "ready", remediationCode: null },
    { componentId: "fastify", label: "Fastify Backend", state: "ready", remediationCode: null },
    { componentId: "artifact_server", label: "Artifact Server", state: "ready", remediationCode: null },
    { componentId: "skymp", label: "SkyMP Server", state: "ready", remediationCode: null },
  ],
  observedAt: "2026-08-11T16:00:00Z",
  validUntil: "2026-08-11T16:00:15Z",
};

describe("Local World view", () => {
  it("renders the fixed service order and ready aggregate", () => {
    const view = buildLocalWorldView(snapshot, Date.parse("2026-08-11T16:00:10Z"));
    expect(view.ready).toBe(true);
    expect(view.components.map((component) => component.label)).toEqual([
      "MariaDB", "Redis", "Fastify Backend", "Artifact Server", "SkyMP Server",
    ]);
    expect(view.startEnabled).toBe(false);
    expect(view.stopEnabled).toBe(true);
  });

  it("fails closed when a snapshot is stale or incomplete", () => {
    const stale = buildLocalWorldView(snapshot, Date.parse("2026-08-11T16:00:16Z"));
    const incomplete = buildLocalWorldView(
      { ...snapshot, components: snapshot.components.slice(0, 4) },
      Date.parse("2026-08-11T16:00:10Z"),
    );
    expect(stale.ready).toBe(false);
    expect(stale.retryEnabled).toBe(true);
    expect(incomplete.ready).toBe(false);
    expect(incomplete.components).toHaveLength(5);
    expect(incomplete.components.at(-1)?.statusText).toBe("Needs Attention");
  });

  it("maps only stable remediation codes to public copy", () => {
    const view = buildLocalWorldView({
      ...snapshot,
      state: "needs_attention",
      components: snapshot.components.map((component) => component.componentId === "fastify"
        ? { ...component, state: "needs_attention", remediationCode: "backend_unavailable" }
        : component),
    }, Date.parse("2026-08-11T16:00:10Z"));
    expect(view.components.find((component) => component.componentId === "fastify")?.remediation)
      .toBe("The local backend needs attention. Retry the Local World.");
    expect(JSON.stringify(view)).not.toMatch(/password|token|command|args|environment/iu);
  });
});
