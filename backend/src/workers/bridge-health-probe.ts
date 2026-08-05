import type { BridgeTelemetry } from "../bridge/observability/metrics.js";

interface HealthProbeRedis {
  ping(): Promise<boolean>;
}

interface HealthProbePool {
  query(sql: string): Promise<unknown>;
  execute(sql: string): Promise<unknown>;
}

interface OutboxStatisticsRow {
  depth?: unknown;
  age?: unknown;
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

function firstRow(result: unknown): OutboxStatisticsRow | undefined {
  if (!Array.isArray(result) || !Array.isArray(result[0])) return undefined;
  const row = result[0][0];
  return row && typeof row === "object" ? row as OutboxStatisticsRow : undefined;
}

export class BridgeHealthProbeWorker {
  #run: Promise<void> | undefined;
  #activeProbe: Promise<void> = Promise.resolve();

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
    if (!mysqlHealthy) return;

    try {
      const result = await this.options.pool.execute(
        `SELECT COUNT(*) AS depth,
           COALESCE(TIMESTAMPDIFF(MICROSECOND, MIN(available_at), UTC_TIMESTAMP(6)) / 1000000, 0) AS age
         FROM outbox_events FORCE INDEX (ix_outbox_events_delivery)
         WHERE delivery_state IN ('pending', 'leased')`,
      );
      const row = firstRow(result);
      const depth = Number(row?.depth ?? 0);
      const age = Number(row?.age ?? 0);
      if (Number.isFinite(depth) && depth >= 0) this.observe("outbox_depth", depth);
      if (Number.isFinite(age)) this.observe("outbox_age_seconds", Math.max(0, age));
    } catch {
      // Sampling cannot gate authoritative outbox delivery or stop future probes.
    }
  }

  private observe(name: "redis_health" | "mysql_health" | "outbox_depth" | "outbox_age_seconds", value: number): void {
    try { this.options.telemetry.observe(name, value, { environment: this.options.environment }); } catch { /* Telemetry is best effort. */ }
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
