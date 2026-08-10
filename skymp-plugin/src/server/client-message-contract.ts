const MAX_SIGNED_BIGINT = 9_223_372_036_854_775_807n;
const ACTOR_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/u;

export type ClientIntentV1 =
  | Readonly<{
      type: "economy.transfer.request.v1";
      targetReference: string;
      amountMinor: string;
    }>
  | Readonly<{
      type: "inventory.drop.request.v1";
      stackId: string;
      quantity: string;
    }>
  | Readonly<{
      type: "inventory.claim.request.v1";
      dropId: string;
    }>;

function invalid(): never {
  throw new Error("client_intent_invalid");
}

function exactRecord(
  value: unknown,
  fields: readonly string[],
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const keys = Object.keys(value);
  if (keys.length !== fields.length || !fields.every((field) => keys.includes(field))) invalid();
  return value as Readonly<Record<string, unknown>>;
}

function positiveDecimal(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 19 || !POSITIVE_DECIMAL.test(value)) return false;
  try {
    return BigInt(value) <= MAX_SIGNED_BIGINT;
  } catch {
    return false;
  }
}

export function decodeClientIntentV1(value: unknown): ClientIntentV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("type" in value)) invalid();
  const type = value.type;

  if (type === "economy.transfer.request.v1") {
    const record = exactRecord(value, ["type", "targetReference", "amountMinor"]);
    if (typeof record.targetReference !== "string" || !ACTOR_REFERENCE.test(record.targetReference)) invalid();
    if (!positiveDecimal(record.amountMinor)) invalid();
    return Object.freeze({ type, targetReference: record.targetReference, amountMinor: record.amountMinor });
  }
  if (type === "inventory.drop.request.v1") {
    const record = exactRecord(value, ["type", "stackId", "quantity"]);
    if (typeof record.stackId !== "string" || !UUID_V7.test(record.stackId)) invalid();
    if (!positiveDecimal(record.quantity)) invalid();
    return Object.freeze({ type, stackId: record.stackId, quantity: record.quantity });
  }
  if (type === "inventory.claim.request.v1") {
    const record = exactRecord(value, ["type", "dropId"]);
    if (typeof record.dropId !== "string" || !UUID_V7.test(record.dropId)) invalid();
    return Object.freeze({ type, dropId: record.dropId });
  }
  return invalid();
}
