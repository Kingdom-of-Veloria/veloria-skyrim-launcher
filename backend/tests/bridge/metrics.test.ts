import { describe, expect, it } from "vitest";
import { InProcessBridgeMetrics, type BridgeMetricName } from "../../src/bridge/observability/metrics.js";

const required: readonly BridgeMetricName[] = [
  "admission_rejection_total", "hmac_rejection_total", "nonce_replay_total",
  "action_latency_ms", "idempotency_conflict_total", "outbox_age_seconds",
  "outbox_depth", "replay_total", "snapshot_total", "slow_consumer_total",
  "quarantine_total", "redis_health", "mysql_health",
];

describe("bridge metrics", () => {
  it("supports the required bounded counters, gauges, and histograms", () => {
    const metrics = new InProcessBridgeMetrics();
    for (const name of required) metrics.observe(name, 1, {
      actionType: "bridge.observation.v1", outcomeCode: "accepted",
      environment: "test", serverStatus: "active",
    });
    expect(metrics.snapshot().map((sample) => sample.name).sort()).toEqual([...required].sort());
    expect(metrics.snapshot().find((sample) => sample.name === "action_latency_ms")?.kind).toBe("histogram");
    expect(metrics.snapshot().find((sample) => sample.name === "replay_total")?.kind).toBe("counter");
    expect(metrics.snapshot().find((sample) => sample.name === "outbox_depth")?.kind).toBe("gauge");
    expect(metrics.snapshot().find((sample) => sample.name === "outbox_age_seconds")?.kind).toBe("gauge");
    metrics.observe("replay_total", 2, { environment: "test" });
    metrics.observe("replay_total", 3, { environment: "test" });
    expect(metrics.snapshot().find((sample) => sample.name === "replay_total"
      && sample.labels.environment === "test" && sample.labels.actionType === undefined)?.value).toBe(5);
  });

  it("accepts only bounded outbox scopes and replaces prior gauge samples", () => {
    const metrics = new InProcessBridgeMetrics();
    for (const outboxScope of ["total", "active_binding_ready", "retry_scheduled"] as const) {
      metrics.observe("outbox_depth", 7, { environment: "test", outboxScope });
      metrics.observe("outbox_depth", 3, { environment: "test", outboxScope });
      metrics.observe("outbox_age_seconds", 12, { environment: "test", outboxScope });
      metrics.observe("outbox_age_seconds", 4, { environment: "test", outboxScope });
    }
    expect(metrics.snapshot().filter(({ name }) => name === "outbox_depth"))
      .toEqual(expect.arrayContaining(["total", "active_binding_ready", "retry_scheduled"].map((outboxScope) =>
        expect.objectContaining({ kind: "gauge", value: 3, count: 1, labels: { environment: "test", outboxScope } }))));
    expect(metrics.snapshot().filter(({ name }) => name === "outbox_age_seconds"))
      .toEqual(expect.arrayContaining(["total", "active_binding_ready", "retry_scheduled"].map((outboxScope) =>
        expect.objectContaining({ kind: "gauge", value: 4, count: 1, labels: { environment: "test", outboxScope } }))));
    for (const outboxScope of ["server-123", "stream-456", "ready", ""] as const) {
      expect(() => metrics.observe("outbox_depth", 1, { outboxScope } as never)).toThrow("bridge_metric_invalid");
    }
  });

  it("rejects unbounded label names and values", () => {
    const metrics = new InProcessBridgeMetrics();
    for (const label of ["accountId", "characterId", "ticket", "nonce", "idempotencyKey", "payload", "ip"]) {
      expect(() => metrics.observe("replay_total", 1, { [label]: "private" })).toThrow("bridge_metric_invalid");
    }
    expect(() => metrics.observe("replay_total", 1, { outcomeCode: "attacker-controlled value" }))
      .toThrow("bridge_metric_invalid");
  });

  it.each(["accepted", "insufficient_funds", "balance_limit_exceeded", "conflict", "replay"])(
    "records the bounded economy transfer outcome %s without identity labels",
    (outcomeCode) => {
      const metrics = new InProcessBridgeMetrics();
      metrics.observe("action_latency_ms", 12, {
        actionType: "economy.transfer.v1",
        outcomeCode,
        environment: "test",
      });
      expect(metrics.snapshot()).toEqual([expect.objectContaining({
        name: "action_latency_ms",
        labels: {
          actionType: "economy.transfer.v1",
          environment: "test",
          outcomeCode,
        },
      })]);
    },
  );
});
