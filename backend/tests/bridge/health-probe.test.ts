import { describe, expect, it } from "vitest";
import type { BridgeMetricLabels, BridgeMetricName, BridgeTelemetry } from "../../src/bridge/observability/metrics.js";
import { BridgeHealthProbeWorker } from "../../src/workers/bridge-health-probe.js";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

function captureTelemetry(): {
  telemetry: BridgeTelemetry;
  observations: Array<{ name: BridgeMetricName; value: number; labels?: BridgeMetricLabels }>;
} {
  const observations: Array<{ name: BridgeMetricName; value: number; labels?: BridgeMetricLabels }> = [];
  return { observations, telemetry: { observe: (name, value, labels) => { observations.push({ name, value, labels }); } } };
}

describe("serialized bridge health probing", () => {
  const statistics = [
    { outbox_scope: "total", depth: 2, age: 4 },
    { outbox_scope: "active_binding_ready", depth: 1, age: 3 },
    { outbox_scope: "retry_scheduled", depth: 0, age: 0 },
  ];

  it("records runtime Redis and MySQL outage and recovery transitions", async () => {
    const { telemetry, observations } = captureTelemetry();
    const redisStates = [true, false, true];
    const mysqlStates = [true, false, true];
    const controller = new AbortController();
    let probeIndex = -1;
    const worker = new BridgeHealthProbeWorker({
      redis: { async ping() {
        probeIndex += 1;
        if (probeIndex === 2) controller.abort();
        return redisStates[probeIndex] ?? true;
      } },
      pool: {
        async query() {
          const healthy = mysqlStates[probeIndex] ?? true;
          if (!healthy) throw new Error("synthetic_mysql_outage");
          return [[{ healthy: 1 }], []];
        },
        async execute() { return [statistics, []]; },
      },
      telemetry,
      environment: "test",
      intervalMs: 1,
    });

    await worker.start(controller.signal);

    expect(observations.filter(({ name }) => name === "redis_health").map(({ value }) => value)).toEqual([1, 0, 1]);
    expect(observations.filter(({ name }) => name === "mysql_health").map(({ value }) => value)).toEqual([1, 0, 1]);
  });

  it("never overlaps a slow probe", async () => {
    const slow = deferred();
    const controller = new AbortController();
    let active = 0;
    let maximumActive = 0;
    let calls = 0;
    const worker = new BridgeHealthProbeWorker({
      redis: { async ping() {
        calls += 1;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await slow.promise;
        active -= 1;
        return true;
      } },
      pool: { async query() { return [[{ healthy: 1 }], []]; }, async execute() { return [statistics, []]; } },
      telemetry: captureTelemetry().telemetry,
      environment: "test",
      intervalMs: 1,
    });

    const running = worker.start(controller.signal);
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    expect(calls).toBe(1);
    expect(maximumActive).toBe(1);
    controller.abort();
    slow.resolve();
    await running;
  });

  it("gracefully drains an active probe before its deadline", async () => {
    const slow = deferred();
    const controller = new AbortController();
    const worker = new BridgeHealthProbeWorker({
      redis: { async ping() { await slow.promise; return true; } },
      pool: { async query() { return [[{ healthy: 1 }], []]; }, async execute() { return [statistics, []]; } },
      telemetry: captureTelemetry().telemetry,
      environment: "test",
      intervalMs: 1,
    });
    const running = worker.start(controller.signal);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    controller.abort();
    let settled = false;
    const draining = worker.drain(new Date(Date.now() + 1_000)).then((value) => { settled = true; return value; });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(settled).toBe(false);
    slow.resolve();
    await expect(draining).resolves.toBe(true);
    await running;
  });

  it("does not let an outbox statistics failure fail the health probe", async () => {
    const { telemetry, observations } = captureTelemetry();
    const worker = new BridgeHealthProbeWorker({
      redis: { async ping() { return true; } },
      pool: {
        async query() { return [[{ healthy: 1 }], []]; },
        async execute() { throw new Error("synthetic_statistics_failure"); },
      },
      telemetry,
      environment: "test",
      intervalMs: 1,
    });

    await expect(worker.probeOnce()).resolves.toBeUndefined();
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "redis_health", value: 1 }),
      expect.objectContaining({ name: "mysql_health", value: 1 }),
    ]));
    expect(observations.some(({ name }) => name === "outbox_depth")).toBe(false);
  });

  it("clamps a future oldest-available event age to zero", async () => {
    const { telemetry, observations } = captureTelemetry();
    const worker = new BridgeHealthProbeWorker({
      redis: { async ping() { return true; } },
      pool: {
        async query() { return [[{ healthy: 1 }], []]; },
        async execute() { return [[
          { outbox_scope: "total", depth: 1, age: -30 },
          { outbox_scope: "active_binding_ready", depth: 0, age: 0 },
          { outbox_scope: "retry_scheduled", depth: 0, age: 0 },
        ], []]; },
      },
      telemetry,
      environment: "test",
      intervalMs: 1,
    });

    await worker.probeOnce();
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "outbox_depth", value: 1, labels: { environment: "test", outboxScope: "total" } }),
      expect.objectContaining({ name: "outbox_age_seconds", value: 0, labels: { environment: "test", outboxScope: "total" } }),
    ]));
  });

  it("emits exact depth and age gauges for every bounded scope including empty scopes", async () => {
    const { telemetry, observations } = captureTelemetry();
    const worker = new BridgeHealthProbeWorker({
      redis: { async ping() { return true; } },
      pool: {
        async query() { return [[{ healthy: 1 }], []]; },
        async execute() { return [statistics, []]; },
      },
      telemetry,
      environment: "test",
      intervalMs: 1,
    });

    await worker.probeOnce();
    expect(observations.filter(({ name }) => name === "outbox_depth" || name === "outbox_age_seconds"))
      .toEqual([
        { name: "outbox_depth", value: 2, labels: { environment: "test", outboxScope: "total" } },
        { name: "outbox_age_seconds", value: 4, labels: { environment: "test", outboxScope: "total" } },
        { name: "outbox_depth", value: 1, labels: { environment: "test", outboxScope: "active_binding_ready" } },
        { name: "outbox_age_seconds", value: 3, labels: { environment: "test", outboxScope: "active_binding_ready" } },
        { name: "outbox_depth", value: 0, labels: { environment: "test", outboxScope: "retry_scheduled" } },
        { name: "outbox_age_seconds", value: 0, labels: { environment: "test", outboxScope: "retry_scheduled" } },
      ]);
  });
});
