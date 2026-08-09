export type BridgeMetricName =
  | "admission_rejection_total" | "hmac_rejection_total" | "nonce_replay_total"
  | "action_latency_ms" | "idempotency_conflict_total" | "outbox_age_seconds"
  | "outbox_depth" | "replay_total" | "snapshot_total" | "slow_consumer_total"
  | "quarantine_total" | "redis_health" | "mysql_health";

export type OutboxScope = "total" | "active_binding_ready" | "retry_scheduled";

export interface BridgeMetricLabels {
  actionType?: string;
  outcomeCode?: string;
  environment?: string;
  serverStatus?: string;
  outboxScope?: OutboxScope;
}

export interface BridgeTelemetry {
  observe(name: BridgeMetricName, value: number, labels?: BridgeMetricLabels): void;
}

export interface BridgeMetricSample {
  readonly name: BridgeMetricName;
  readonly kind: "counter" | "gauge" | "histogram";
  readonly value: number;
  readonly count: number;
  readonly labels: Readonly<BridgeMetricLabels>;
}

const metricNames = new Set<BridgeMetricName>([
  "admission_rejection_total", "hmac_rejection_total", "nonce_replay_total",
  "action_latency_ms", "idempotency_conflict_total", "outbox_age_seconds",
  "outbox_depth", "replay_total", "snapshot_total", "slow_consumer_total",
  "quarantine_total", "redis_health", "mysql_health",
]);
const labelNames = new Set(["actionType", "outcomeCode", "environment", "serverStatus", "outboxScope"]);
const actionTypes = new Set([
  "bridge.observation.v1", "economy.transfer.v1", "bridge.server.disable.v1", "bridge.server.key_metadata.rotate.v1",
  "bridge.quarantine.inspect.v1", "bridge.quarantine.release.v1", "bridge.cursor.inspect.v1",
  "bridge.channel.disconnect.v1",
]);
const outcomes = new Set([
  "accepted", "rejected", "failed", "invalid", "conflict", "replay",
  "insufficient_funds", "balance_limit_exceeded",
  "snapshot", "slow_consumer", "quarantined", "healthy", "unhealthy",
]);
const environments = new Set(["development", "test", "production"]);
const statuses = new Set(["active", "disabled", "draining"]);
const outboxScopes = new Set<OutboxScope>(["total", "active_binding_ready", "retry_scheduled"]);
const counterNames = new Set<BridgeMetricName>([
  "admission_rejection_total", "hmac_rejection_total", "nonce_replay_total",
  "idempotency_conflict_total", "replay_total", "snapshot_total",
  "slow_consumer_total", "quarantine_total",
]);
const histogramNames = new Set<BridgeMetricName>(["action_latency_ms"]);

function validLabel(name: string, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (name === "actionType") return actionTypes.has(value);
  if (name === "outcomeCode") return outcomes.has(value);
  if (name === "environment") return environments.has(value);
  if (name === "serverStatus") return statuses.has(value);
  if (name === "outboxScope") return outboxScopes.has(value as OutboxScope);
  return false;
}

export class InProcessBridgeMetrics {
  readonly #samples = new Map<string, BridgeMetricSample>();

  observe(name: BridgeMetricName, value: number, labels: BridgeMetricLabels = {}): void {
    if (!metricNames.has(name) || !Number.isFinite(value) || value < 0) throw new Error("bridge_metric_invalid");
    const entries = Object.entries(labels);
    if (entries.some(([label, labelValue]) => !labelNames.has(label) || !validLabel(label, labelValue))) {
      throw new Error("bridge_metric_invalid");
    }
    const normalizedLabels = Object.freeze(Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)))) as Readonly<BridgeMetricLabels>;
    const key = `${name}\0${JSON.stringify(normalizedLabels)}`;
    const existing = this.#samples.get(key);
    const kind = counterNames.has(name) ? "counter" : histogramNames.has(name) ? "histogram" : "gauge";
    const nextValue = kind === "gauge" ? value : (existing?.value ?? 0) + value;
    const count = kind === "histogram" ? (existing?.count ?? 0) + 1 : 1;
    this.#samples.set(key, Object.freeze({ name, kind, value: nextValue, count, labels: normalizedLabels }));
  }

  snapshot(): readonly BridgeMetricSample[] {
    return Object.freeze([...this.#samples.values()]);
  }
}
