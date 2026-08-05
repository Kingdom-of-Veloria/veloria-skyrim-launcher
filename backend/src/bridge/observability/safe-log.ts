const environmentValues = new Set(["development", "test", "production"]);
const statusValues = new Set(["active", "disabled", "draining"]);
const scalarPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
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

function safeScalar(value: unknown): string | undefined {
  return typeof value === "string" && scalarPattern.test(value) ? value : undefined;
}

export function createSafeBridgeLogRecord(input: Readonly<Record<string, unknown>>): SafeBridgeLogRecord {
  const record: SafeBridgeLogRecord = {};
  const event = safeScalar(input.event);
  const outcomeCode = safeScalar(input.outcomeCode);
  const actionType = safeScalar(input.actionType);
  if (event) record.event = event;
  if (outcomeCode) record.outcomeCode = outcomeCode;
  if (actionType) record.actionType = actionType;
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
