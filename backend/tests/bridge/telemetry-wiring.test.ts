import { describe, expect, it } from "vitest";
import { InProcessBridgeMetrics } from "../../src/bridge/observability/metrics.js";
import { ReplayService } from "../../src/bridge/events/replay.js";
import { PoisonEventQuarantine } from "../../src/bridge/events/quarantine.js";
import { BoundedWebSocketQueue, LiveEventChannelRegistry, MySqlOutboxDispatchCycle } from "../../src/workers/outbox-dispatcher.js";

describe("production bridge telemetry wiring", () => {
  it("records replay and quarantine through the real services", async () => {
    const metrics = new InProcessBridgeMetrics();
    const replay = new ReplayService({
      async canConsume() { return true; }, async getCursor() { return 0n; },
      async readPage() { return { events: [], nextSequence: 1n }; }, async listConsumerStreams() { return []; },
    }, { telemetry: metrics, environment: "test" });
    await replay.loadPage({ serverId: "01989c50-0000-7000-8000-000000000101", streamId: "01989c50-0000-7000-8000-000000000102", expectedSequence: "1" });
    const quarantine = new PoisonEventQuarantine({
      async quarantine() {}, async isQuarantined() { return false; }, async recover() {},
    }, { telemetry: metrics, environment: "test" });
    await quarantine.recordFailure({ streamId: "01989c50-0000-7000-8000-000000000102", eventId: "01989c50-0000-7000-8000-000000000103", leaseOwner: "01989c50-0000-7000-8000-000000000104", leaseToken: "01989c50-0000-7000-8000-000000000105", deliveryAttempts: 5, failedAt: new Date() });
    expect(metrics.snapshot()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "replay_total", value: 1 }),
      expect.objectContaining({ name: "quarantine_total", value: 1 }),
    ]));
  });

  it("records a real bounded-queue slow consumer", async () => {
    const metrics = new InProcessBridgeMetrics();
    const queue = new BoundedWebSocketQueue({
      socket: { send() {}, close() {} }, maximumMessages: 1, maximumBytes: 1,
      telemetry: metrics, environment: "test",
    });
    await expect(queue.send("too-large")).rejects.toMatchObject({ code: "slow_consumer" });
    expect(metrics.snapshot()).toEqual([expect.objectContaining({ name: "slow_consumer_total", value: 1 })]);
  });

  it("does not query outbox statistics in the authoritative dispatch cycle", async () => {
    let databaseQueries = 0;
    const cycle = new MySqlOutboxDispatchCycle({
      pool: { execute: async () => { databaseQueries += 1; throw new Error("statistics_must_not_gate_delivery"); } } as never,
      liveChannels: new LiveEventChannelRegistry(),
      acknowledgements: {} as never,
      quarantine: { reconcileExpired: async () => 0 } as never,
      ownerId: "01989c50-0000-7000-8000-000000000104",
      clock: { now: () => new Date("2026-08-05T00:00:00.000Z") },
    });

    await expect(cycle.run(new AbortController().signal)).resolves.toBeUndefined();
    expect(databaseQueries).toBe(0);
  });
});
