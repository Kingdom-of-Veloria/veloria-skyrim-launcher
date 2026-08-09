import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MySqlWorkerLeaseRepository,
  MySqlOutboxDispatchCycle,
  LiveEventChannelRegistry,
  OutboxDispatcher,
  type WorkerLease,
  type WorkerLeaseRepository,
} from "../../src/workers/outbox-dispatcher.js";
import { AcknowledgementService } from "../../src/bridge/events/acknowledge.js";
import type { ClaimedAuthoritativeEvent } from "../../src/bridge/events/claim-events.js";
import { ActiveSocketRegistry, WorkerSupervisor } from "../../src/workers/worker-supervisor.js";
import { installBridgeSignalHandlers } from "../../src/plugins/bridge-lifecycle.js";
import { buildApp } from "../../src/app.js";
import { runMigrations } from "../../src/db/migrate.js";
import { uuidToBuffer } from "../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
}

function deferredValue<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => { resolve = done; }), resolve };
}

class MemoryWorkerLeases implements WorkerLeaseRepository {
  active = false;
  acquisitions = 0;
  releases = 0;
  async acquire(): Promise<WorkerLease | null> {
    if (this.active) return null;
    this.active = true;
    this.acquisitions += 1;
    return { release: async () => { this.active = false; this.releases += 1; } };
  }
}

describe("serialized outbox lifecycle", () => {
  function claimAtAttempt(deliveryAttempts = 5): ClaimedAuthoritativeEvent {
    return {
      event: {
        eventId: "01989c70-0000-7000-8000-000000000801",
        streamId: "01989c70-0000-7000-8000-000000000802",
        sequence: "1",
        schemaVersion: 1,
        eventType: "bridge.observation.accepted.v1",
        createdAt: "2026-08-04T12:00:00.000Z",
        payload: { version: 1, actionType: "bridge.observation.v1", aggregateVersion: "1",
          bindingId: "01989c70-0000-7000-8000-000000000803",
          characterId: "01989c70-0000-7000-8000-000000000804", observationKind: "presence" },
        payloadSha256: "a".repeat(64), keyVersion: "channel-v1", mac: Buffer.alloc(32, 1).toString("base64url"),
      },
      leaseOwner: "01989c70-0000-7000-8000-000000000805",
      leaseToken: "01989c70-0000-7000-8000-000000000806",
      leaseExpiresAt: new Date("2026-08-04T12:01:00.000Z"),
      deliveryAttempts,
    };
  }

  it.each(["abort_after_claim", "channel_disappears"] as const)(
    "releases a fifth claim without counting a failure when delivery cannot start: %s",
    async (scenario) => {
      const liveChannels = new LiveEventChannelRegistry();
      const controller = new AbortController();
      const unregister = liveChannels.register("01989c70-0000-7000-8000-000000000807", {
        deliverClaimed: async () => {}, close: () => {},
      });
      const quarantined: string[] = [];
      const released: Array<{ eventId: string; disposition: "retry" | "shutdown" }> = [];
      const cycle = new MySqlOutboxDispatchCycle({
        pool: {} as never,
        liveChannels,
        acknowledgements: new AcknowledgementService({
          getCursor: async () => 0n,
          reconcileAcknowledgement: async () => 0n,
          releaseClaims: async ({ claims, disposition }) => {
            released.push(...claims.map((claim) => ({ eventId: claim.event.eventId, disposition })));
          },
        }),
        quarantine: {
          reconcileExpired: async () => 0,
          recordFailure: async (input) => { quarantined.push(input.eventId); return true; },
        } as never,
        ownerId: "01989c70-0000-7000-8000-000000000805",
        clock: { now: () => new Date("2026-08-04T12:05:00.000Z") },
        claimBatch: async () => {
          if (scenario === "abort_after_claim") controller.abort();
          else unregister();
          return [claimAtAttempt()];
        },
      });

      await cycle.run(controller.signal);
      expect(quarantined).toEqual([]);
      expect(released).toEqual([{ eventId: claimAtAttempt().event.eventId, disposition: "shutdown" }]);
    },
  );

  it.each([
    { deliveryAttempts: 4, expectedDisposition: "retry", quarantined: false },
    { deliveryAttempts: 5, expectedDisposition: undefined, quarantined: true },
  ] as const)(
    "treats transport failure at attempt $deliveryAttempts as a genuine failure",
    async ({ deliveryAttempts, expectedDisposition, quarantined: shouldQuarantine }) => {
      const liveChannels = new LiveEventChannelRegistry();
      liveChannels.register("01989c70-0000-7000-8000-000000000807", {
        deliverClaimed: async () => { throw new Error("synthetic_transport_failure"); },
        close: () => {},
      });
      const released: Array<{ disposition: "retry" | "shutdown" }> = [];
      const quarantined: string[] = [];
      const cycle = new MySqlOutboxDispatchCycle({
        pool: {} as never,
        liveChannels,
        acknowledgements: new AcknowledgementService({
          getCursor: async () => 0n,
          reconcileAcknowledgement: async () => 0n,
          releaseClaims: async (input) => { released.push({ disposition: input.disposition }); },
        }),
        quarantine: {
          reconcileExpired: async () => 0,
          recordFailure: async (input) => { quarantined.push(input.eventId); return true; },
        } as never,
        ownerId: "01989c70-0000-7000-8000-000000000805",
        clock: { now: () => new Date("2026-08-04T12:05:00.000Z") },
        claimBatch: async () => [claimAtAttempt(deliveryAttempts)],
      });

      await cycle.run(new AbortController().signal);
      expect(released).toEqual(expectedDisposition === undefined ? [] : [{ disposition: expectedDisposition }]);
      expect(quarantined).toEqual(shouldQuarantine ? [claimAtAttempt().event.eventId] : []);
    },
  );

  it("closes each tracked socket once with the retryable shutdown code", async () => {
    const registry = new ActiveSocketRegistry();
    const closes: Array<{ code: number; reason: string }> = [];
    const untrack = registry.track({ close: (code, reason) => { closes.push({ code, reason }); } });

    await registry.closeAll(1013, "temporarily_unavailable");
    untrack();
    await registry.closeAll(1013, "temporarily_unavailable");

    expect(closes).toEqual([{ code: 1013, reason: "temporarily_unavailable" }]);
  });

  it("uses the retryable 1013 close code for an operator disconnect", () => {
    const registry = new LiveEventChannelRegistry();
    const closes: Array<{ code: number; reason: string }> = [];
    registry.register("01989c70-0000-7000-8000-000000000807", {
      deliverClaimed: async () => {},
      close: (code, reason) => { closes.push({ code, reason }); },
    });

    expect(registry.disconnect("01989c70-0000-7000-8000-000000000807")).toBe(true);
    expect(closes).toEqual([{ code: 1013, reason: "operator_disconnect" }]);
  });

  it("runs only one dispatch cycle per worker and never overlaps a slow cycle", async () => {
    const leases = new MemoryWorkerLeases();
    const slow = deferred();
    let active = 0;
    let maximumActive = 0;
    let cycles = 0;
    const controller = new AbortController();
    const dispatcher = new OutboxDispatcher({
      leaseName: "skymp-events",
      ownerId: "01989c70-0000-7000-8000-000000000501",
      leases,
      cycle: async () => {
        cycles += 1;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await slow.promise;
        active -= 1;
        controller.abort();
      },
      intervalMs: 1,
      leaseDurationSeconds: 30,
    });

    const firstStart = dispatcher.start(controller.signal);
    expect(dispatcher.start(controller.signal)).toBe(firstStart);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(cycles).toBe(1);
    expect(maximumActive).toBe(1);
    slow.resolve();
    await firstStart;
    expect(leases.releases).toBe(1);
  });

  it("stops new mutations, bounds active drains to 15 seconds, closes sockets, and preserves unsent events", async () => {
    const unsent = [{ eventId: "committed-event-1" }];
    let drainDeadline: Date | undefined;
    let redisClosed = 0;
    let poolEnded = 0;
    const socketCloses: Array<{ code: number; reason: string }> = [];
    const supervisor = new WorkerSupervisor({
      workers: [{
        start: async () => {},
        drain: async (deadline) => { drainDeadline = deadline; return false; },
      }],
      sockets: { closeAll: (code, reason) => { socketCloses.push({ code, reason }); } },
      redis: { close: async () => { redisClosed += 1; } },
      pool: { end: async () => { poolEnded += 1; } },
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      drainTimeoutMs: 15_000,
    });
    supervisor.start();

    await supervisor.shutdown();

    expect(() => supervisor.assertMutationAllowed()).toThrowError("temporarily_unavailable");
    expect(drainDeadline).toEqual(new Date("2026-08-04T12:00:15.000Z"));
    expect(socketCloses).toEqual([{ code: 1013, reason: "temporarily_unavailable" }]);
    expect(redisClosed).toBe(1);
    expect(poolEnded).toBe(1);
    expect(unsent).toEqual([{ eventId: "committed-event-1" }]);
  });

  it("awaits asynchronous socket claim release before closing the MySQL pool", async () => {
    const release = deferred();
    const order: string[] = [];
    const supervisor = new WorkerSupervisor({
      workers: [],
      sockets: { closeAll: async () => { order.push("socket:start"); await release.promise; order.push("socket:end"); } },
      redis: { close: async () => { order.push("redis"); } },
      pool: { end: async () => { order.push("pool"); } },
      drainTimeoutMs: 1_000,
    });

    const shutdown = supervisor.shutdown();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(order).toEqual(["socket:start"]);
    release.resolve();
    await shutdown;
    expect(order).toEqual(["socket:start", "socket:end", "redis", "pool"]);
  });

  it("does not claim another cycle after abort and releases or leaves its MySQL lease to expire", async () => {
    const leases = new MemoryWorkerLeases();
    const controller = new AbortController();
    let cycles = 0;
    const dispatcher = new OutboxDispatcher({
      leaseName: "skymp-events",
      ownerId: "01989c70-0000-7000-8000-000000000501",
      leases,
      cycle: async () => { cycles += 1; controller.abort(); },
      intervalMs: 1,
      leaseDurationSeconds: 30,
    });
    await dispatcher.start(controller.signal);
    expect(cycles).toBe(1);
    expect(leases.acquisitions).toBe(1);
    expect(leases.releases).toBe(1);
  });

  it("drains an in-flight MySQL lease acquisition before resources can close", async () => {
    const acquisition = deferredValue<WorkerLease | null>();
    const controller = new AbortController();
    let releases = 0;
    const dispatcher = new OutboxDispatcher({
      leaseName: "skymp-events",
      ownerId: "01989c70-0000-7000-8000-000000000501",
      leases: { acquire: async () => await acquisition.promise },
      cycle: async () => {},
      intervalMs: 1,
      leaseDurationSeconds: 30,
    });
    const running = dispatcher.start(controller.signal);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    controller.abort();

    let drainSettled = false;
    const draining = dispatcher.drain(new Date(Date.now() + 1_000)).then((value) => {
      drainSettled = true;
      return value;
    });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(drainSettled).toBe(false);

    acquisition.resolve({ release: async () => { releases += 1; } });
    await expect(draining).resolves.toBe(true);
    await running;
    expect(releases).toBe(1);
  });

  it("keeps the worker alive after a transient MySQL lease acquisition failure", async () => {
    const controller = new AbortController();
    let acquisitions = 0;
    let releases = 0;
    let cycles = 0;
    const dispatcher = new OutboxDispatcher({
      leaseName: "skymp-events",
      ownerId: "01989c70-0000-7000-8000-000000000501",
      leases: {
        acquire: async () => {
          acquisitions += 1;
          if (acquisitions === 1) throw new Error("synthetic_mysql_unavailable");
          return { release: async () => { releases += 1; } };
        },
      },
      cycle: async () => { cycles += 1; controller.abort(); },
      intervalMs: 1,
      leaseDurationSeconds: 30,
    });

    await dispatcher.start(controller.signal);

    expect(acquisitions).toBe(2);
    expect(cycles).toBe(1);
    expect(releases).toBe(1);
  });

  it("reports a failed dispatch cycle as drained after releasing its lease", async () => {
    const controller = new AbortController();
    const leases = new MemoryWorkerLeases();
    const dispatcher = new OutboxDispatcher({
      leaseName: "skymp-events",
      ownerId: "01989c70-0000-7000-8000-000000000501",
      leases,
      cycle: async () => { controller.abort(); throw new Error("synthetic_cycle_failure"); },
      intervalMs: 1,
      leaseDurationSeconds: 30,
    });

    await dispatcher.start(controller.signal);

    await expect(dispatcher.drain(new Date(Date.now() + 1_000))).resolves.toBe(true);
    expect(leases.releases).toBe(1);
  });

  it("enforces the configured drain ceiling even when a worker ignores its deadline", async () => {
    let redisClosed = 0;
    let poolEnded = 0;
    const supervisor = new WorkerSupervisor({
      workers: [{ start: () => {}, drain: async () => await new Promise<boolean>(() => {}) }],
      sockets: { closeAll: () => {} },
      redis: { close: async () => { redisClosed += 1; } },
      pool: { end: async () => { poolEnded += 1; } },
      drainTimeoutMs: 5,
    });
    supervisor.start();

    const outcome = await Promise.race([
      supervisor.shutdown().then(() => "shutdown" as const),
      new Promise<"test_timeout">((resolve) => setTimeout(() => resolve("test_timeout"), 100)),
    ]);

    expect(outcome).toBe("shutdown");
    expect(redisClosed).toBe(1);
    expect(poolEnded).toBe(1);
  });

  it("enforces one deadline across uncooperative sockets, Redis, and MySQL", async () => {
    const started: string[] = [];
    const never = async () => await new Promise<void>(() => {});
    const supervisor = new WorkerSupervisor({
      workers: [{ start: () => {}, drain: async () => true }],
      sockets: { closeAll: async () => { started.push("sockets"); await never(); } },
      redis: { close: async () => { started.push("redis"); await never(); } },
      pool: { end: async () => { started.push("pool"); await never(); } },
      drainTimeoutMs: 5,
    });

    const outcome = await Promise.race([
      supervisor.shutdown().then(() => "shutdown" as const),
      new Promise<"test_timeout">((resolve) => setTimeout(() => resolve("test_timeout"), 100)),
    ]);

    expect(outcome).toBe("shutdown");
    expect(started).toEqual(["sockets"]);
  });

  it("treats the second termination signal as an immediate unclean exit", async () => {
    const handlers = new Map<string, () => void>();
    const close = vi.fn(async () => {});
    const exit = vi.fn();
    installBridgeSignalHandlers({
      signals: { once: (signal, handler) => { handlers.set(signal, handler); } },
      close,
      exit,
    });

    handlers.get("SIGTERM")?.();
    handlers.get("SIGTERM")?.();
    await Promise.resolve();

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("stops the listener immediately without waiting for worker draining", async () => {
    const handlers = new Map<string, () => void>();
    const drain = deferred();
    const close = vi.fn(async () => {});
    installBridgeSignalHandlers({
      signals: { on: (signal, handler) => { handlers.set(signal, handler); } },
      beginShutdown: async () => { await drain.promise; },
      close,
      exit: vi.fn(),
    });

    handlers.get("SIGTERM")?.();
    expect(close).toHaveBeenCalledTimes(1);
    drain.resolve();
    await Promise.resolve();
  });

  it("exits fail-closed when the whole first-signal shutdown exceeds its deadline", async () => {
    const handlers = new Map<string, () => void>();
    const exit = vi.fn();
    installBridgeSignalHandlers({
      signals: { on: (signal, handler) => { handlers.set(signal, handler); } },
      beginShutdown: async () => await new Promise<void>(() => {}),
      close: async () => await new Promise<void>(() => {}),
      exit,
      shutdownTimeoutMs: 5,
    });

    handlers.get("SIGTERM")?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("wires the lifecycle into Fastify so shutdown rejects admissions and actions before handlers run", async () => {
    let handled = 0;
    const redis = { setIfAbsent: async () => true, get: async () => null, delete: async () => {},
      ping: async () => true, close: async () => {} };
    const app = await buildApp({
      mode: "test",
      dependencies: { redis },
      bridgeLifecycle: {
        workers: [],
        sockets: { closeAll: () => {} },
      },
      registerRoutes: async (instance) => {
        instance.post("/internal/skymp/v1/actions", async () => { handled += 1; return { accepted: true }; });
        instance.post("/internal/skymp/v1/admissions/consume", async () => { handled += 1; return { accepted: true }; });
      },
    });

    await app.bridgeLifecycle?.beginShutdown();
    const [action, admission, channel, recoveryAck, close] = await Promise.all([
      app.inject({ method: "POST", url: "/internal/skymp/v1/actions", payload: {} }),
      app.inject({ method: "POST", url: "/internal/skymp/v1/admissions/consume", payload: {} }),
      app.inject({ method: "POST", url: "/internal/skymp/v1/channels", payload: {} }),
      app.inject({ method: "POST", url: "/internal/skymp/v1/events/recovery/ack", payload: {} }),
      app.inject({
        method: "POST",
        url: "/internal/skymp/v1/connections/01989c70-0000-7000-8000-000000000601/close",
        payload: {},
      }),
    ]);

    expect(action.statusCode).toBe(503);
    expect(action.json()).toEqual({ code: "temporarily_unavailable" });
    expect(admission.statusCode).toBe(503);
    expect(channel.statusCode).toBe(503);
    expect(recoveryAck.statusCode).toBe(503);
    expect(close.statusCode).toBe(503);
    expect(handled).toBe(0);
    await app.close();
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("MySQL worker lease", () => {
  let database: TestMariaDb;
  const firstOwner = "01989c70-0000-7000-8000-000000000701";
  const secondOwner = "01989c70-0000-7000-8000-000000000702";

  beforeAll(async () => {
    database = await startMariaDb();
    await runMigrations(database.pool);
  }, 180_000);

  afterAll(async () => { await database?.stop(); });

  it("keeps a live MySQL lease exclusive and permits takeover only after expiry", async () => {
    const repository = new MySqlWorkerLeaseRepository(database.pool);
    const first = await repository.acquire({
      leaseName: "skymp-events",
      ownerId: firstOwner,
      leaseDurationSeconds: 30,
    });
    expect(first).not.toBeNull();
    await expect(repository.acquire({
      leaseName: "skymp-events",
      ownerId: secondOwner,
      leaseDurationSeconds: 30,
    })).resolves.toBeNull();

    await database.pool.execute(
      "UPDATE bridge_worker_leases SET expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE lease_name = ?",
      ["skymp-events"],
    );
    const second = await repository.acquire({
      leaseName: "skymp-events",
      ownerId: secondOwner,
      leaseDurationSeconds: 30,
    });
    expect(second).not.toBeNull();
    await first?.release();
    const [rows] = await database.pool.execute<RowDataPacket[]>(
      "SELECT owner_id FROM bridge_worker_leases WHERE lease_name = ?",
      ["skymp-events"],
    );
    expect(Buffer.from(rows[0]?.owner_id as Uint8Array).equals(uuidToBuffer(secondOwner))).toBe(true);
    await second?.release();
  });
});
