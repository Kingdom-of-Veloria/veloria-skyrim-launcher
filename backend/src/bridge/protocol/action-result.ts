import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";

export const BridgeObservationResultV1Schema = Type.Object({
  observed: Type.Literal(true),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: "^(0|[1-9][0-9]*)$" }),
}, { additionalProperties: false });

export type BridgeObservationResultV1 = Static<typeof BridgeObservationResultV1Schema>;

export const ActionResultV1Schema = Type.Object({
  version: Type.Literal(1),
  code: Type.Literal("accepted"),
  actionType: Type.String({ minLength: 1, maxLength: 128 }),
  actionVersion: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  result: Type.Unknown(),
}, { additionalProperties: false });

export const BridgeObservationActionResultV1Schema = Type.Object({
  version: Type.Literal(1),
  code: Type.Literal("accepted"),
  actionType: Type.Literal("bridge.observation.v1"),
  actionVersion: Type.Literal(1),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  result: BridgeObservationResultV1Schema,
}, { additionalProperties: false });

export type BridgeObservationActionResultV1 = Static<typeof BridgeObservationActionResultV1Schema>;

const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

export function isBridgeObservationResultV1(value: unknown): value is BridgeObservationResultV1 {
  if (!Value.Check(BridgeObservationResultV1Schema, value)) return false;
  try {
    const aggregateVersion = BigInt(value.aggregateVersion);
    return aggregateVersion >= 1n && aggregateVersion <= maximumUnsignedBigInt;
  } catch {
    return false;
  }
}

export function isBridgeObservationActionResultV1(value: unknown): value is BridgeObservationActionResultV1 {
  return Value.Check(BridgeObservationActionResultV1Schema, value) && isBridgeObservationResultV1(value.result);
}

export interface ActionResultV1<TResult> {
  [key: string]: unknown;
  version: 1;
  code: "accepted";
  actionType: string;
  actionVersion: number;
  correlationId: string;
  result: TResult;
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) throw new Error("action_result_invalid");
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]));
  }
  throw new Error("action_result_invalid");
}

export function stableJsonBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(canonicalize(value)), "utf8");
}

export function isCanonicalBridgeObservationActionResultV1Bytes(value: Buffer): boolean {
  try {
    const parsed = JSON.parse(value.toString("utf8")) as unknown;
    return isBridgeObservationActionResultV1(parsed) && stableJsonBytes(parsed).equals(value);
  } catch {
    return false;
  }
}
