import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const uuidV7Pattern = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const positiveSignedBigIntPattern = "^[1-9][0-9]{0,18}$";
const nonNegativeSignedBigIntPattern = "^(0|[1-9][0-9]{0,18})$";
const positiveUnsignedBigIntPattern = "^[1-9][0-9]{0,19}$";
const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

export const InventoryDropIntentV1Schema = Type.Object({
  quantity: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
}, { additionalProperties: false });
export const InventoryClaimDropIntentV1Schema = Type.Object({}, { additionalProperties: false });

const inventoryAcceptedBase = {
  mutationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  dropId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  itemDefinitionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  quantity: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
  inventoryVersion: Type.String({ minLength: 1, maxLength: 20, pattern: positiveUnsignedBigIntPattern }),
};

export const InventoryDropAcceptedResultV1Schema = Type.Object({
  ...inventoryAcceptedBase,
  remainingQuantity: Type.String({ minLength: 1, maxLength: 19, pattern: nonNegativeSignedBigIntPattern }),
}, { additionalProperties: false });
export const InventoryClaimDropAcceptedResultV1Schema = Type.Object({
  ...inventoryAcceptedBase,
  stackId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  stackQuantity: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
}, { additionalProperties: false });
export const InventoryRejectedResultV1Schema = Type.Object({}, { additionalProperties: false });

export type InventoryDropIntentV1 = Static<typeof InventoryDropIntentV1Schema>;
export type InventoryClaimDropIntentV1 = Static<typeof InventoryClaimDropIntentV1Schema>;
export type InventoryDropAcceptedResultV1 = Static<typeof InventoryDropAcceptedResultV1Schema>;
export type InventoryClaimDropAcceptedResultV1 = Static<typeof InventoryClaimDropAcceptedResultV1Schema>;
export type InventoryRejectedResultV1 = Static<typeof InventoryRejectedResultV1Schema>;

export class InventoryContractError extends Error {
  constructor(readonly code: "request_invalid") { super(code); this.name = "InventoryContractError"; }
}

export function parseInventoryQuantity(value: string): bigint {
  if (!new RegExp(positiveSignedBigIntPattern, "u").test(value)) throw new InventoryContractError("request_invalid");
  const quantity = BigInt(value);
  if (quantity > maximumSignedBigInt) throw new InventoryContractError("request_invalid");
  return quantity;
}

function parseNonNegativeQuantity(value: string): bigint {
  if (!new RegExp(nonNegativeSignedBigIntPattern, "u").test(value)) throw new InventoryContractError("request_invalid");
  const quantity = BigInt(value);
  if (quantity > maximumSignedBigInt) throw new InventoryContractError("request_invalid");
  return quantity;
}

function parseInventoryVersion(value: string): bigint {
  if (!new RegExp(positiveUnsignedBigIntPattern, "u").test(value)) throw new InventoryContractError("request_invalid");
  const version = BigInt(value);
  if (version > maximumUnsignedBigInt) throw new InventoryContractError("request_invalid");
  return version;
}

function exactDataObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const ownKeys = Object.keys(value);
  if (ownKeys.length !== keys.length || !keys.every((key) => ownKeys.includes(key))) return false;
  if (!keys.every((key) => Object.getOwnPropertyDescriptor(value, key)?.get === undefined &&
    Object.getOwnPropertyDescriptor(value, key)?.set === undefined)) return false;
  try {
    // A transparent Proxy is indistinguishable through reflection, but cannot cross this data-only boundary.
    structuredClone(value);
    return true;
  } catch { return false; }
}

export function isInventoryDropIntentV1(value: unknown): value is InventoryDropIntentV1 {
  if (!exactDataObject(value, ["quantity"]) || !Value.Check(InventoryDropIntentV1Schema, value)) return false;
  try { parseInventoryQuantity(value.quantity as string); return true; } catch { return false; }
}
export function isInventoryClaimDropIntentV1(value: unknown): value is InventoryClaimDropIntentV1 {
  return exactDataObject(value, []) && Value.Check(InventoryClaimDropIntentV1Schema, value);
}
export function isInventoryDropAcceptedResultV1(value: unknown): value is InventoryDropAcceptedResultV1 {
  if (!Value.Check(InventoryDropAcceptedResultV1Schema, value)) return false;
  try {
    parseInventoryQuantity(value.quantity); parseNonNegativeQuantity(value.remainingQuantity); parseInventoryVersion(value.inventoryVersion);
    return true;
  } catch { return false; }
}
export function isInventoryClaimDropAcceptedResultV1(value: unknown): value is InventoryClaimDropAcceptedResultV1 {
  if (!Value.Check(InventoryClaimDropAcceptedResultV1Schema, value)) return false;
  try {
    parseInventoryQuantity(value.quantity); parseInventoryQuantity(value.stackQuantity); parseInventoryVersion(value.inventoryVersion);
    return true;
  } catch { return false; }
}
export function isInventoryRejectedResultV1(value: unknown): value is InventoryRejectedResultV1 {
  return exactDataObject(value, []) && Value.Check(InventoryRejectedResultV1Schema, value);
}
