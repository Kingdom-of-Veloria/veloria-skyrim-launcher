import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { BridgeReadiness } from "../../src/bridge/operations/bridge-readiness.js";

function readiness(overrides: Partial<ConstructorParameters<typeof BridgeReadiness>[0]> = {}) {
  return new BridgeReadiness({
    mysql: { probe: async () => true },
    workerSample: () => ({ sampledAtMs: 1_000, failed: false }),
    shutdownStarted: () => false,
    clock: { nowMs: () => 1_000 },
    timeoutMs: 50,
    cacheMs: 10,
    maximumWorkerSampleAgeMs: 100,
    ...overrides,
  });
}

describe("dependency-aware bridge readiness", () => {
  it("requires fresh healthy MySQL and optional Redis probes plus a fresh worker sample", async () => {
    await expect(readiness().check()).resolves.toBe(true);
    await expect(readiness({ mysql: { probe: async () => { throw new Error("private mysql topology"); } } }).check())
      .resolves.toBe(false);
    await expect(readiness({ redis: { probe: async () => false } }).check()).resolves.toBe(false);
    await expect(readiness({ redis: { probe: async () => true } }).check()).resolves.toBe(true);
    await expect(readiness({ workerSample: () => ({ sampledAtMs: 899, failed: false }) }).check()).resolves.toBe(false);
    await expect(readiness({ workerSample: () => ({ sampledAtMs: 1_000, failed: true }) }).check()).resolves.toBe(false);
  });

  it("fails closed on shutdown and bounds a dependency that never settles", async () => {
    await expect(readiness({ shutdownStarted: () => true }).check()).resolves.toBe(false);
    const startedAt = Date.now();
    await expect(readiness({
      mysql: { probe: async () => await new Promise<boolean>(() => {}) },
      timeoutMs: 10,
    }).check()).resolves.toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  it("coalesces concurrent probes and caches only a short-lived generic sample", async () => {
    let probes = 0;
    let now = 1_000;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const gate = readiness({
      mysql: { probe: async () => { probes += 1; await blocked; return true; } },
      clock: { nowMs: () => now },
      cacheMs: 20,
    });
    const first = gate.check();
    const second = gate.check();
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(probes).toBe(1);
    await expect(gate.check()).resolves.toBe(true);
    expect(probes).toBe(1);
    now += 21;
    await expect(gate.check()).resolves.toBe(true);
    expect(probes).toBe(2);
  });

  it("keeps liveness unchanged and returns only generic readiness bodies", async () => {
    const unavailable = await buildApp({
      mode: "test",
      readiness: readiness({ mysql: { probe: async () => { throw new Error("db.internal:3306 private"); } } }),
    });
    const live = await unavailable.inject({ method: "GET", url: "/healthz" });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: "ok" });
    const notReady = await unavailable.inject({ method: "GET", url: "/readyz" });
    expect(notReady.statusCode).toBe(503);
    expect(notReady.json()).toEqual({ status: "unavailable" });
    expect(notReady.body).not.toMatch(/mysql|redis|worker|internal|3306/iu);
    await unavailable.close();

    const available = await buildApp({ mode: "test", readiness: readiness() });
    const ready = await available.inject({ method: "GET", url: "/readyz" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ready" });
    await available.close();
  });
});
