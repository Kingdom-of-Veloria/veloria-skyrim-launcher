const environmentValues = new Set(["development", "test", "production"]);
const statusValues = new Set(["active", "disabled", "draining"]);
const events = new Set(["operator_action", "operator_attempt", "operator_outcome", "bridge_health"]);
const outcomes = new Set([
  "accepted", "rejected", "failed", "conflict", "replay", "insufficient_funds",
  "balance_limit_exceeded", "healthy", "unhealthy",
]);
const actions = new Set([
  "economy.transfer.v1", "bridge.server.disable.v1", "bridge.server.key_metadata.rotate.v1",
  "bridge.quarantine.inspect.v1", "bridge.quarantine.release.v1",
  "bridge.cursor.inspect.v1", "bridge.channel.disconnect.v1",
]);
const correlationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface SafeBridgeLogRecord {
  event?: string;
  outcomeCode?: string;
  actionType?: string;
  environment?: "development" | "test" | "production";
  serverStatus?: "active" | "disabled" | "draining";
  correlationId?: string;
  durationMs?: number;
  count?: number;
}

export function createSafeBridgeLogRecord(input: Readonly<Record<string, unknown>>): SafeBridgeLogRecord {
  const record: SafeBridgeLogRecord = {};
  if (typeof input.event === "string" && events.has(input.event)) record.event = input.event;
  if (typeof input.outcomeCode === "string" && outcomes.has(input.outcomeCode)) record.outcomeCode = input.outcomeCode;
  if (typeof input.actionType === "string" && actions.has(input.actionType)) record.actionType = input.actionType;
  if (typeof input.environment === "string" && environmentValues.has(input.environment)) {
    record.environment = input.environment as SafeBridgeLogRecord["environment"];
  }
  if (typeof input.serverStatus === "string" && statusValues.has(input.serverStatus)) {
    record.serverStatus = input.serverStatus as SafeBridgeLogRecord["serverStatus"];
  }
  if (typeof input.correlationId === "string" && correlationPattern.test(input.correlationId)) {
    record.correlationId = input.correlationId;
  }
  if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    record.durationMs = input.durationMs;
  }
  if (typeof input.count === "number" && Number.isSafeInteger(input.count) && input.count >= 0) {
    record.count = input.count;
  }
  return Object.freeze(record);
}

export function serializeSafeBridgeLog(input: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(createSafeBridgeLogRecord(input));
}
