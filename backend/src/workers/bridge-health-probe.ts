import type { BridgeTelemetry, OutboxScope } from "../bridge/observability/metrics.js";

interface HealthProbeRedis {
  ping(): Promise<boolean>;
}

interface HealthProbePool {
  query(sql: string): Promise<unknown>;
  execute(sql: string): Promise<unknown>;
}

interface OutboxStatisticsRow {
  outbox_scope?: unknown;
  depth?: unknown;
  age?: unknown;
}

const outboxScopes: readonly OutboxScope[] = ["total", "active_binding_ready", "retry_scheduled"];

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

function statisticsRows(result: unknown): readonly OutboxStatisticsRow[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) return [];
  return result[0].filter((row): row is OutboxStatisticsRow => row !== null && typeof row === "object");
}

export class BridgeHealthProbeWorker {
  #run: Promise<void> | undefined;
  #activeProbe: Promise<void> = Promise.resolve();
  #lastSampleAtMs: number | undefined;

  constructor(private readonly options: {
    redis: HealthProbeRedis;
    pool: HealthProbePool;
    telemetry: BridgeTelemetry;
    environment: "development" | "test" | "production";
    intervalMs: number;
  }) {
    if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 1 || options.intervalMs > 60_000) {
      throw new Error("bridge_health_probe_invalid");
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
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), remaining);
      timer.unref();
    });
    const result = await Promise.race([this.#activeProbe.then(() => true as const), timedOut]);
    if (timer) clearTimeout(timer);
    return result;
  }

  async probeOnce(): Promise<void> {
    let redisHealthy = false;
    try { redisHealthy = await this.options.redis.ping(); } catch { /* Runtime outage. */ }
    this.observe("redis_health", redisHealthy ? 1 : 0);

    let mysqlHealthy = false;
    try {
      await this.options.pool.query("SELECT 1 AS healthy");
      mysqlHealthy = true;
    } catch { /* Runtime outage. */ }
    this.observe("mysql_health", mysqlHealthy ? 1 : 0);
    if (!mysqlHealthy) {
      this.#lastSampleAtMs = Date.now();
      return;
    }

    try {
      const result = await this.options.pool.execute(
        `SELECT 'total' AS outbox_scope, COUNT(*) AS depth,
           COALESCE(TIMESTAMPDIFF(MICROSECOND, MIN(created_at), UTC_TIMESTAMP(6)) / 1000000, 0) AS age
         FROM outbox_events FORCE INDEX (ix_outbox_events_delivery)
         WHERE delivery_state IN ('pending', 'leased')
         UNION ALL
         SELECT 'active_binding_ready' AS outbox_scope, COUNT(*) AS depth,
           COALESCE(TIMESTAMPDIFF(MICROSECOND, MIN(candidate.created_at), UTC_TIMESTAMP(6)) / 1000000, 0) AS age
         FROM outbox_events candidate FORCE INDEX (ix_outbox_events_claim)
         WHERE candidate.available_at <= UTC_TIMESTAMP(6)
           AND candidate.delivery_attempts < 5
           AND candidate.event_key_version IS NOT NULL AND candidate.event_mac IS NOT NULL
           AND (candidate.delivery_state = 'pending' OR
             (candidate.delivery_state = 'leased' AND candidate.delivery_lease_expires_at <= UTC_TIMESTAMP(6)))
           AND NOT EXISTS (
             SELECT 1 FROM outbox_events preceding FORCE INDEX (uq_outbox_events_stream_sequence)
             WHERE preceding.stream_id = candidate.stream_id
               AND preceding.sequence_number < candidate.sequence_number
               AND preceding.delivery_state <> 'delivered'
           )
           AND NOT EXISTS (
             SELECT 1 FROM bridge_stream_recovery recovery
             WHERE recovery.stream_id = candidate.stream_id
               AND recovery.recovery_state IN ('quarantined', 'closed')
           )
           AND EXISTS (
             SELECT 1 FROM character_event_streams stream
             JOIN game_connections binding ON binding.character_id = stream.character_id
             JOIN skymp_servers server ON server.id = binding.server_id
             WHERE stream.id = candidate.stream_id
               AND binding.state = 'active' AND binding.expires_at > UTC_TIMESTAMP(6)
               AND server.status = 'active'
               AND JSON_CONTAINS(server.capabilities, JSON_QUOTE('events'), '$.allowed')
               AND NOT EXISTS (
                 SELECT 1 FROM bridge_snapshot_recoveries snapshot
                 WHERE snapshot.server_id = server.id AND snapshot.stream_id = candidate.stream_id
                   AND snapshot.expires_at > UTC_TIMESTAMP(6)
               )
           )
         UNION ALL
         SELECT 'retry_scheduled' AS outbox_scope, COUNT(*) AS depth,
           COALESCE(TIMESTAMPDIFF(MICROSECOND, MIN(created_at), UTC_TIMESTAMP(6)) / 1000000, 0) AS age
         FROM outbox_events FORCE INDEX (ix_outbox_events_delivery)
         WHERE delivery_state = 'pending' AND delivery_attempts BETWEEN 1 AND 4
           AND available_at > UTC_TIMESTAMP(6)`,
      );
      const rows = statisticsRows(result);
      for (const outboxScope of outboxScopes) {
        const row = rows.find((candidate) => candidate.outbox_scope === outboxScope);
        const depth = Number(row?.depth ?? 0);
        const age = Number(row?.age ?? 0);
        if (Number.isFinite(depth) && depth >= 0) this.observe("outbox_depth", depth, outboxScope);
        if (Number.isFinite(age)) this.observe("outbox_age_seconds", Math.max(0, age), outboxScope);
      }
    } catch {
      // Sampling cannot gate authoritative outbox delivery or stop future probes.
    }
    this.#lastSampleAtMs = Date.now();
  }

  latestSample(): { sampledAtMs: number; failed: false } | undefined {
    return this.#lastSampleAtMs === undefined ? undefined : { sampledAtMs: this.#lastSampleAtMs, failed: false };
  }

  private observe(
    name: "redis_health" | "mysql_health" | "outbox_depth" | "outbox_age_seconds",
    value: number,
    outboxScope?: OutboxScope,
  ): void {
    try {
      this.options.telemetry.observe(name, value, {
        environment: this.options.environment,
        ...(outboxScope === undefined ? {} : { outboxScope }),
      });
    } catch { /* Telemetry is best effort. */ }
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const probe = this.probeOnce();
      this.#activeProbe = probe.then(() => {}, () => {});
      await this.#activeProbe;
      if (!signal.aborted) await cancellableDelay(this.options.intervalMs, signal);
    }
  }
}
