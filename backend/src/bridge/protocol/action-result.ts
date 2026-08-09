import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
  EconomyTransferAcceptedResultV1Schema,
  EconomyTransferRejectedResultV1Schema,
  isEconomyTransferAcceptedResultV1,
  isEconomyTransferRejectedResultV1,
} from "../actions/economy-contract.js";
import {
  InventoryClaimDropAcceptedResultV1Schema,
  InventoryDropAcceptedResultV1Schema,
  InventoryRejectedResultV1Schema,
  isInventoryClaimDropAcceptedResultV1,
  isInventoryDropAcceptedResultV1,
  isInventoryRejectedResultV1,
} from "../actions/inventory-contract.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";

export const BridgeObservationResultV1Schema = Type.Object({
  observed: Type.Literal(true),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: "^(0|[1-9][0-9]*)$" }),
}, { additionalProperties: false });

export type BridgeObservationResultV1 = Static<typeof BridgeObservationResultV1Schema>;

export const BridgeObservationActionResultV1Schema = Type.Object({
  version: Type.Literal(1),
  code: Type.Literal("accepted"),
  actionType: Type.Literal("bridge.observation.v1"),
  actionVersion: Type.Literal(1),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  result: BridgeObservationResultV1Schema,
}, { additionalProperties: false });

export type BridgeObservationActionResultV1 = Static<typeof BridgeObservationActionResultV1Schema>;

export const EconomyTransferAcceptedActionResultV1Schema = Type.Object({
  version: Type.Literal(1),
  code: Type.Literal("accepted"),
  actionType: Type.Literal("economy.transfer.v1"),
  actionVersion: Type.Literal(1),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  result: EconomyTransferAcceptedResultV1Schema,
}, { additionalProperties: false });

export const EconomyTransferRejectedActionResultV1Schema = Type.Union([
  Type.Object({
    version: Type.Literal(1),
    code: Type.Literal("insufficient_funds"),
    actionType: Type.Literal("economy.transfer.v1"),
    actionVersion: Type.Literal(1),
    correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
    result: EconomyTransferRejectedResultV1Schema,
  }, { additionalProperties: false }),
  Type.Object({
    version: Type.Literal(1),
    code: Type.Literal("balance_limit_exceeded"),
    actionType: Type.Literal("economy.transfer.v1"),
    actionVersion: Type.Literal(1),
    correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
    result: EconomyTransferRejectedResultV1Schema,
  }, { additionalProperties: false }),
]);

export const InventoryDropAcceptedActionResultV1Schema = Type.Object({
  version: Type.Literal(1), code: Type.Literal("accepted"), actionType: Type.Literal("inventory.drop.v1"), actionVersion: Type.Literal(1),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }), result: InventoryDropAcceptedResultV1Schema,
}, { additionalProperties: false });
export const InventoryClaimDropAcceptedActionResultV1Schema = Type.Object({
  version: Type.Literal(1), code: Type.Literal("accepted"), actionType: Type.Literal("inventory.claim-drop.v1"), actionVersion: Type.Literal(1),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }), result: InventoryClaimDropAcceptedResultV1Schema,
}, { additionalProperties: false });
export const InventoryDropRejectedActionResultV1Schema = Type.Union(["item_unavailable", "inventory_limit_exceeded"].map((code) => Type.Object({
  version: Type.Literal(1), code: Type.Literal(code), actionType: Type.Literal("inventory.drop.v1"), actionVersion: Type.Literal(1),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }), result: InventoryRejectedResultV1Schema,
}, { additionalProperties: false })));
export const InventoryClaimDropRejectedActionResultV1Schema = Type.Union(["drop_unavailable", "inventory_limit_exceeded"].map((code) => Type.Object({
  version: Type.Literal(1), code: Type.Literal(code), actionType: Type.Literal("inventory.claim-drop.v1"), actionVersion: Type.Literal(1),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }), result: InventoryRejectedResultV1Schema,
}, { additionalProperties: false })));

export const ActionResultV1Schema = Type.Union([
  BridgeObservationActionResultV1Schema,
  EconomyTransferAcceptedActionResultV1Schema,
  EconomyTransferRejectedActionResultV1Schema,
  InventoryDropAcceptedActionResultV1Schema,
  InventoryClaimDropAcceptedActionResultV1Schema,
  InventoryDropRejectedActionResultV1Schema,
  InventoryClaimDropRejectedActionResultV1Schema,
]);

export type EconomyTransferAcceptedActionResultV1 = Static<typeof EconomyTransferAcceptedActionResultV1Schema>;
export type EconomyTransferRejectedActionResultV1 = Static<typeof EconomyTransferRejectedActionResultV1Schema>;
export type ActionResultCodeV1 = "accepted" | "insufficient_funds" | "balance_limit_exceeded" | "item_unavailable" | "drop_unavailable" | "inventory_limit_exceeded";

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

export function isEconomyTransferAcceptedActionResultV1(value: unknown): value is EconomyTransferAcceptedActionResultV1 {
  return Value.Check(EconomyTransferAcceptedActionResultV1Schema, value) && isEconomyTransferAcceptedResultV1(value.result);
}

export function isEconomyTransferRejectedActionResultV1(value: unknown): value is EconomyTransferRejectedActionResultV1 {
  return Value.Check(EconomyTransferRejectedActionResultV1Schema, value) && isEconomyTransferRejectedResultV1(value.result);
}

export function isInventoryDropAcceptedActionResultV1(value: unknown): boolean {
  return Value.Check(InventoryDropAcceptedActionResultV1Schema, value) && isInventoryDropAcceptedResultV1((value as { result: unknown }).result);
}
export function isInventoryClaimDropAcceptedActionResultV1(value: unknown): boolean {
  return Value.Check(InventoryClaimDropAcceptedActionResultV1Schema, value) && isInventoryClaimDropAcceptedResultV1((value as { result: unknown }).result);
}
export function isInventoryDropRejectedActionResultV1(value: unknown): boolean {
  return Value.Check(InventoryDropRejectedActionResultV1Schema, value) && isInventoryRejectedResultV1((value as { result: unknown }).result);
}
export function isInventoryClaimDropRejectedActionResultV1(value: unknown): boolean {
  return Value.Check(InventoryClaimDropRejectedActionResultV1Schema, value) && isInventoryRejectedResultV1((value as { result: unknown }).result);
}

export interface ActionResultV1<TResult, TCode extends ActionResultCodeV1 = "accepted"> {
  [key: string]: unknown;
  version: 1;
  code: TCode;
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

export function isCanonicalEconomyTransferActionResultV1Bytes(value: Buffer): boolean {
  try {
    const parsed = JSON.parse(value.toString("utf8")) as unknown;
    return (isEconomyTransferAcceptedActionResultV1(parsed) || isEconomyTransferRejectedActionResultV1(parsed)) &&
      stableJsonBytes(parsed).equals(value);
  } catch {
    return false;
  }
}

export function isCanonicalActionResultV1Bytes(value: Buffer): boolean {
  return isCanonicalBridgeObservationActionResultV1Bytes(value) ||
    isCanonicalEconomyTransferActionResultV1Bytes(value) ||
    isCanonicalInventoryActionResultV1Bytes(value);
}

export function isCanonicalInventoryActionResultV1Bytes(value: Buffer): boolean {
  try {
    const parsed = JSON.parse(value.toString("utf8")) as unknown;
    return (isInventoryDropAcceptedActionResultV1(parsed) || isInventoryClaimDropAcceptedActionResultV1(parsed) ||
      isInventoryDropRejectedActionResultV1(parsed) || isInventoryClaimDropRejectedActionResultV1(parsed)) && stableJsonBytes(parsed).equals(value);
  } catch { return false; }
}

export function actionResultStatusV1Bytes(value: Buffer): 200 | 409 | null {
  if (!isCanonicalActionResultV1Bytes(value)) return null;
  try {
    const parsed = JSON.parse(value.toString("utf8")) as { code?: unknown };
    return parsed.code === "accepted" ? 200 :
      parsed.code === "insufficient_funds" || parsed.code === "balance_limit_exceeded" || parsed.code === "item_unavailable" ||
      parsed.code === "drop_unavailable" || parsed.code === "inventory_limit_exceeded" ? 409 : null;
  } catch {
    return null;
  }
}
