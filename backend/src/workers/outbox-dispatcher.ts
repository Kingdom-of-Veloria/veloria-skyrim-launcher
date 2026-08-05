import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { uuidToBuffer } from "../db/uuid.js";
import { withTransaction } from "../db/transaction.js";
import { claimEvents, type ClaimedAuthoritativeEvent } from "../bridge/events/claim-events.js";
import type { AcknowledgementService } from "../bridge/events/acknowledge.js";
import type { PoisonEventQuarantine } from "../bridge/events/quarantine.js";
import type { BridgeTelemetry } from "../bridge/observability/metrics.js";

export interface LiveEventChannel {
  deliverClaimed(claims: readonly ClaimedAuthoritativeEvent[]): Promise<void>;
  close(code: number, reason: string): void;
}

export class LiveEventChannelRegistry {
  readonly #channels = new Map<string, LiveEventChannel>();

  register(serverId: string, channel: LiveEventChannel): () => void {
    if (this.#channels.has(serverId)) throw new Error("channel_limit_reached");
    this.#channels.set(serverId, channel);
    return () => { if (this.#channels.get(serverId) === channel) this.#channels.delete(serverId); };
  }

  serverIds(): readonly string[] { return [...this.#channels.keys()]; }

  disconnect(serverId: string): boolean {
    const channel = this.#channels.get(serverId);
    if (!channel) return false;
    this.#channels.delete(serverId);
    try { channel.close(1012, "operator_disconnect"); } catch { /* The registry is already fenced. */ }
    return true;
  }

  async deliver(serverId: string, claims: readonly ClaimedAuthoritativeEvent[]): Promise<boolean> {
    const channel = this.#channels.get(serverId);
    if (!channel) return false;
    try {
      await channel.deliverClaimed(claims);
      return true;
    } catch (error) {
      try { channel.close(1013, "temporarily_unavailable"); } catch { /* Failed closed. */ }
      throw error;
    }
  }
}

export class MySqlOutboxDispatchCycle {
  constructor(private readonly options: {
    pool: Pool;
    liveChannels: LiveEventChannelRegistry;
    acknowledgements: AcknowledgementService;
    quarantine: PoisonEventQuarantine;
    ownerId: string;
    clock: { now(): Date };
    batchSize?: number;
    eventLeaseSeconds?: number;
    claimBatch?: (serverId: string) => Promise<ClaimedAuthoritativeEvent[]>;
    telemetry?: BridgeTelemetry;
    environment?: "development" | "test" | "production";
  }) {}

  async run(signal: AbortSignal): Promise<void> {
    if (this.options.telemetry) {
      const [rows] = await this.options.pool.execute<RowDataPacket[]>(
        `SELECT COUNT(*) AS depth,
           COALESCE(TIMESTAMPDIFF(MICROSECOND, MIN(created_at), UTC_TIMESTAMP(6)) / 1000000, 0) AS age
         FROM outbox_events WHERE delivery_state IN ('pending', 'leased')`,
      );
      const environment = this.options.environment ?? "development";
      this.options.telemetry.observe("outbox_depth", Number(rows[0]?.depth ?? 0), { environment });
      this.options.telemetry.observe("outbox_age_seconds", Number(rows[0]?.age ?? 0), { environment });
      this.options.telemetry.observe("mysql_health", 1, { environment });
    }
    await this.options.quarantine.reconcileExpired(this.options.clock.now());
    for (const serverId of this.options.liveChannels.serverIds()) {
      if (signal.aborted) return;
      const claims = this.options.claimBatch
        ? await this.options.claimBatch(serverId)
        : await withTransaction(this.options.pool, async (connection) => await claimEvents(connection, {
          leaseOwner: this.options.ownerId,
          leaseDurationSeconds: this.options.eventLeaseSeconds ?? 30,
          limit: this.options.batchSize ?? 100,
          maximumAttempts: 5,
          consumerServerId: serverId,
        }));
      for (const claim of claims) {
        if (signal.aborted) {
          await this.abandon(claim);
          continue;
        }
        try {
          const delivered = await this.options.liveChannels.deliver(serverId, [claim]);
          if (!delivered) await this.abandon(claim);
        } catch {
          if (claim.deliveryAttempts >= 5) {
            await this.options.quarantine.recordFailure({
              streamId: claim.event.streamId,
              eventId: claim.event.eventId,
              leaseOwner: claim.leaseOwner,
              leaseToken: claim.leaseToken,
              deliveryAttempts: claim.deliveryAttempts,
              failedAt: this.options.clock.now(),
            });
          } else {
            await this.options.acknowledgements.release([claim]);
          }
        }
      }
    }
  }

  private async abandon(claim: ClaimedAuthoritativeEvent): Promise<void> {
    if (claim.deliveryAttempts >= 5) {
      await this.options.quarantine.recordFailure({
        streamId: claim.event.streamId,
        eventId: claim.event.eventId,
        leaseOwner: claim.leaseOwner,
        leaseToken: claim.leaseToken,
        deliveryAttempts: claim.deliveryAttempts,
        failedAt: this.options.clock.now(),
      });
    } else {
      await this.options.acknowledgements.release([claim]);
    }
  }
}

export interface WorkerLease {
  renew?(): Promise<boolean>;
  release(): Promise<void>;
}

export interface WorkerLeaseRepository {
  acquire(input: {
    leaseName: string;
    ownerId: string;
    leaseDurationSeconds: number;
  }): Promise<WorkerLease | null>;
}

export interface OutboxDispatcherOptions {
  leaseName: string;
  ownerId: string;
  leases: WorkerLeaseRepository;
  cycle(signal: AbortSignal): Promise<void>;
  intervalMs: number;
  leaseDurationSeconds: number;
}

function cancellableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    timer.unref();
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export class OutboxDispatcher {
  #run: Promise<void> | undefined;
  #activeCycle: Promise<void> = Promise.resolve();

  constructor(private readonly options: OutboxDispatcherOptions) {
    if (!options.leaseName || options.leaseName.length > 128
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(options.ownerId)
      || !Number.isSafeInteger(options.intervalMs) || options.intervalMs < 1 || options.intervalMs > 60_000
      || !Number.isSafeInteger(options.leaseDurationSeconds)
      || options.leaseDurationSeconds < 1 || options.leaseDurationSeconds > 300) {
      throw new Error("outbox_dispatcher_invalid");
    }
  }

  start(signal: AbortSignal): Promise<void> {
    this.#run ??= this.run(signal);
    return this.#run;
  }

  async drain(deadline: Date): Promise<boolean> {
    const remaining = deadline.getTime() - Date.now();
    if (remaining <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), remaining); timer.unref(); });
    const drained = this.#activeCycle.then(() => true as const);
    const result = await Promise.race([drained, timedOut]);
    if (timer) clearTimeout(timer);
    return result;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const iteration = this.dispatchOnce(signal);
      this.#activeCycle = iteration.then(() => {}, () => {});
      await this.#activeCycle;
      if (!signal.aborted) await cancellableDelay(this.options.intervalMs, signal);
    }
  }

  private async dispatchOnce(signal: AbortSignal): Promise<void> {
    let lease: WorkerLease | null;
    try {
      lease = await this.options.leases.acquire({
        leaseName: this.options.leaseName,
        ownerId: this.options.ownerId,
        leaseDurationSeconds: this.options.leaseDurationSeconds,
      });
    } catch {
      // MySQL is authoritative; a transient inability to acquire cannot be
      // treated as ownership and must leave durable work for a later cycle.
      return;
    }
    if (!lease) return;
    const cycleAbort = new AbortController();
    const relayAbort = () => cycleAbort.abort();
    signal.addEventListener("abort", relayAbort, { once: true });
    if (signal.aborted) cycleAbort.abort();
    const renewalAbort = new AbortController();
    const renewals = (async () => {
      if (!lease.renew) return;
      while (!renewalAbort.signal.aborted) {
        await cancellableDelay(Math.max(1, Math.floor(this.options.leaseDurationSeconds * 500)), renewalAbort.signal);
        if (renewalAbort.signal.aborted) return;
        try {
          if (!await lease.renew()) { cycleAbort.abort(); return; }
        } catch {
          cycleAbort.abort();
          return;
        }
      }
    })();
    try {
      if (!cycleAbort.signal.aborted) await this.options.cycle(cycleAbort.signal);
    } catch {
      // The claim transaction or lease expiry keeps durable work retryable.
    } finally {
      renewalAbort.abort();
      await renewals;
      signal.removeEventListener("abort", relayAbort);
      await lease.release().catch(() => {});
    }
  }
}

export class MySqlWorkerLeaseRepository implements WorkerLeaseRepository {
  constructor(private readonly pool: Pick<Pool, "execute">) {}

  async acquire(input: { leaseName: string; ownerId: string; leaseDurationSeconds: number }): Promise<WorkerLease | null> {
    const owner = uuidToBuffer(input.ownerId);
    await this.pool.execute<ResultSetHeader>(
      `INSERT INTO bridge_worker_leases (lease_name, owner_id, expires_at, updated_at)
       VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND), UTC_TIMESTAMP(6))
       ON DUPLICATE KEY UPDATE
         owner_id = IF(expires_at <= UTC_TIMESTAMP(6) OR owner_id = VALUES(owner_id), VALUES(owner_id), owner_id),
         expires_at = IF(expires_at <= UTC_TIMESTAMP(6) OR owner_id = VALUES(owner_id), VALUES(expires_at), expires_at),
         updated_at = IF(owner_id = VALUES(owner_id), UTC_TIMESTAMP(6), updated_at)`,
      [input.leaseName, owner, input.leaseDurationSeconds],
    );
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 AS owned FROM bridge_worker_leases
       WHERE lease_name = ? AND owner_id = ? AND expires_at > UTC_TIMESTAMP(6)`,
      [input.leaseName, owner],
    );
    if (rows.length !== 1) return null;
    let released = false;
    return {
      renew: async () => {
        if (released) return false;
        const [renewed] = await this.pool.execute<ResultSetHeader>(
          `UPDATE bridge_worker_leases SET expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND),
             updated_at = UTC_TIMESTAMP(6)
           WHERE lease_name = ? AND owner_id = ? AND expires_at > UTC_TIMESTAMP(6)`,
          [input.leaseDurationSeconds, input.leaseName, owner],
        );
        return renewed.affectedRows === 1;
      },
      release: async () => {
        if (released) return;
        released = true;
        await this.pool.execute("DELETE FROM bridge_worker_leases WHERE lease_name = ? AND owner_id = ?", [input.leaseName, owner]);
      },
    };
  }
}

export interface QueuedWebSocket {
  send(frame: string, callback: (error?: Error) => void): void;
  close(code: number, reason: string): void;
}

export class SlowConsumerError extends Error {
  readonly code = "slow_consumer";
  constructor() { super("slow_consumer"); this.name = "SlowConsumerError"; }
}

type QueueEntry = { frame: string; bytes: number; resolve(): void; reject(error: Error): void };

export class BoundedWebSocketQueue {
  readonly #pending: QueueEntry[] = [];
  #bytes = 0;
  #sending = false;
  #closed = false;
  #sendTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: {
    socket: QueuedWebSocket;
    maximumMessages: number;
    maximumBytes: number;
    sendTimeoutMs?: number;
    telemetry?: BridgeTelemetry;
    environment?: "development" | "test" | "production";
  }) {
    if (!Number.isSafeInteger(options.maximumMessages) || options.maximumMessages < 1 || options.maximumMessages > 10_000
      || !Number.isSafeInteger(options.maximumBytes) || options.maximumBytes < 1 || options.maximumBytes > 16_777_216
      || (options.sendTimeoutMs !== undefined && (!Number.isSafeInteger(options.sendTimeoutMs)
        || options.sendTimeoutMs < 1 || options.sendTimeoutMs > 30_000))) {
      throw new Error("websocket_queue_invalid");
    }
  }

  send(frame: string): Promise<void> {
    const bytes = Buffer.byteLength(frame, "utf8");
    if (this.#closed || this.#pending.length + 1 > this.options.maximumMessages
      || this.#bytes + bytes > this.options.maximumBytes) {
      const error = this.closeSlowConsumer();
      return Promise.reject(error);
    }
    const result = new Promise<void>((resolve, reject) => {
      this.#pending.push({ frame, bytes, resolve, reject });
    });
    this.#bytes += bytes;
    this.flush();
    return result;
  }

  private flush(): void {
    if (this.#sending || this.#closed) return;
    const entry = this.#pending[0];
    if (!entry) return;
    this.#sending = true;
    this.#sendTimer = setTimeout(() => {
      this.#sendTimer = undefined;
      this.#sending = false;
      this.closeSlowConsumer();
    }, this.options.sendTimeoutMs ?? 5_000);
    try {
      this.options.socket.send(entry.frame, (error) => {
        if (this.#sendTimer) clearTimeout(this.#sendTimer);
        this.#sendTimer = undefined;
        this.#sending = false;
        if (this.#closed) return;
        if (error) {
          this.closeSlowConsumer();
          return;
        }
        this.#pending.shift();
        this.#bytes -= entry.bytes;
        entry.resolve();
        this.flush();
      });
    } catch {
      if (this.#sendTimer) clearTimeout(this.#sendTimer);
      this.#sendTimer = undefined;
      this.#sending = false;
      this.closeSlowConsumer();
    }
  }

  private closeSlowConsumer(): SlowConsumerError {
    const error = new SlowConsumerError();
    if (!this.#closed) {
      this.options.telemetry?.observe("slow_consumer_total", 1, { environment: this.options.environment ?? "development" });
      this.#closed = true;
      if (this.#sendTimer) clearTimeout(this.#sendTimer);
      this.#sendTimer = undefined;
      try { this.options.socket.close(1013, "slow_consumer"); } catch { /* Already failed closed. */ }
      for (const entry of this.#pending.splice(0)) entry.reject(error);
      this.#bytes = 0;
    }
    return error;
  }
}
