import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isProxy } from "node:util/types";
import { stableJsonBytes } from "../protocol/action-result.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const isoPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";
const uint64Pattern = "^[1-9][0-9]{0,19}$";
const positiveSignedBigIntPattern = "^[1-9][0-9]{0,18}$";
const nonNegativeSignedBigIntPattern = "^(0|[1-9][0-9]{0,18})$";
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const observationDraftPayloadKeys = ["version", "actionType", "bindingId", "characterId", "observationKind"] as const;
const observationPayloadKeys = ["version", "actionType", "aggregateVersion", "bindingId", "characterId", "observationKind"] as const;
const economyDraftPayloadKeys = ["version", "actionType", "amountMinor", "balanceMinor", "characterId", "direction", "transactionId", "walletVersion"] as const;
const economyPayloadKeys = ["version", "actionType", "aggregateVersion", "amountMinor", "balanceMinor", "characterId", "direction", "transactionId", "walletVersion"] as const;
const inventoryStackDraftPayloadKeys = ["version", "actionType", "characterId", "stackId", "itemDefinitionId", "quantity", "inventoryVersion"] as const;
const inventoryStackPayloadKeys = ["version", "actionType", "aggregateVersion", "characterId", "stackId", "itemDefinitionId", "quantity", "inventoryVersion"] as const;
const inventoryWorldDropDraftPayloadKeys = ["version", "actionType", "characterId", "dropId", "itemDefinitionId", "quantity", "state", "dropVersion"] as const;
const inventoryWorldDropPayloadKeys = ["version", "actionType", "aggregateVersion", "characterId", "dropId", "itemDefinitionId", "quantity", "state", "dropVersion"] as const;
const replacementPayloadKeys = [...observationPayloadKeys, "replacesSchemaVersion"] as const;
const eventKeys = [
  "eventId", "streamId", "sequence", "schemaVersion", "eventType", "createdAt", "payload",
  "payloadSha256", "keyVersion", "mac",
] as const;

export const BridgeObservationAcceptedPayloadDraftV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Literal("bridge.observation.v1"),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  observationKind: Type.Union([Type.Literal("presence"), Type.Literal("interaction"), Type.Literal("world_state")]),
}, { additionalProperties: false });

export const BridgeObservationAcceptedPayloadV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Literal("bridge.observation.v1"),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  observationKind: Type.Union([Type.Literal("presence"), Type.Literal("interaction"), Type.Literal("world_state")]),
}, { additionalProperties: false });

export const EconomyTransferCommittedPayloadDraftV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Literal("economy.transfer.v1"),
  amountMinor: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
  balanceMinor: Type.String({ minLength: 1, maxLength: 19, pattern: nonNegativeSignedBigIntPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  direction: Type.Union([Type.Literal("debit"), Type.Literal("credit")]),
  transactionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  walletVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
}, { additionalProperties: false });

export const EconomyTransferCommittedPayloadV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Literal("economy.transfer.v1"),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  amountMinor: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
  balanceMinor: Type.String({ minLength: 1, maxLength: 19, pattern: nonNegativeSignedBigIntPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  direction: Type.Union([Type.Literal("debit"), Type.Literal("credit")]),
  transactionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  walletVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
}, { additionalProperties: false });

/** Absolute inventory state only; adapters must never infer an item mutation from a delta. */
export const InventoryStackChangedPayloadDraftV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Union([Type.Literal("inventory.drop.v1"), Type.Literal("inventory.claim-drop.v1")]),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  stackId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  itemDefinitionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  quantity: Type.String({ minLength: 1, maxLength: 19, pattern: nonNegativeSignedBigIntPattern }),
  inventoryVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
}, { additionalProperties: false });
export const InventoryWorldDropChangedPayloadDraftV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Union([Type.Literal("inventory.drop.v1"), Type.Literal("inventory.claim-drop.v1")]),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  dropId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  itemDefinitionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  quantity: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
  state: Type.Union([Type.Literal("available"), Type.Literal("claimed")]),
  dropVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
}, { additionalProperties: false });

export const InventoryStackChangedPayloadV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Union([Type.Literal("inventory.drop.v1"), Type.Literal("inventory.claim-drop.v1")]),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  stackId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  itemDefinitionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  quantity: Type.String({ minLength: 1, maxLength: 19, pattern: nonNegativeSignedBigIntPattern }),
  inventoryVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
}, { additionalProperties: false });

export const InventoryWorldDropChangedPayloadV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Union([Type.Literal("inventory.drop.v1"), Type.Literal("inventory.claim-drop.v1")]),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  dropId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  itemDefinitionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  quantity: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
  state: Type.Union([Type.Literal("available"), Type.Literal("claimed")]),
  dropVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
}, { additionalProperties: false });

export const BridgeObservationAcceptedEventV1Schema = Type.Object({
  eventId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  sequence: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  schemaVersion: Type.Literal(1),
  eventType: Type.Literal("bridge.observation.accepted.v1"),
  createdAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoPattern }),
  payload: BridgeObservationAcceptedPayloadV1Schema,
  payloadSha256: Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" }),
  keyVersion: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  mac: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
}, { additionalProperties: false });

export const EconomyTransferCommittedEventV1Schema = Type.Object({
  eventId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  sequence: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  schemaVersion: Type.Literal(1),
  eventType: Type.Literal("economy.transfer.committed.v1"),
  createdAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoPattern }),
  payload: EconomyTransferCommittedPayloadV1Schema,
  payloadSha256: Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" }),
  keyVersion: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  mac: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
}, { additionalProperties: false });

export const InventoryStackChangedEventV1Schema = Type.Object({
  eventId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  sequence: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  schemaVersion: Type.Literal(1),
  eventType: Type.Literal("inventory.stack.changed.v1"),
  createdAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoPattern }),
  payload: InventoryStackChangedPayloadV1Schema,
  payloadSha256: Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" }),
  keyVersion: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  mac: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
}, { additionalProperties: false });

export const InventoryWorldDropChangedEventV1Schema = Type.Object({
  eventId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  sequence: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  schemaVersion: Type.Literal(1),
  eventType: Type.Literal("inventory.world-drop.changed.v1"),
  createdAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoPattern }),
  payload: InventoryWorldDropChangedPayloadV1Schema,
  payloadSha256: Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" }),
  keyVersion: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  mac: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
}, { additionalProperties: false });

export const AuthoritativeEventV1Schema = Type.Union([
  BridgeObservationAcceptedEventV1Schema,
  EconomyTransferCommittedEventV1Schema,
  InventoryStackChangedEventV1Schema,
  InventoryWorldDropChangedEventV1Schema,
]);

export const BridgeObservationAcceptedPayloadV2Schema = Type.Object({
  version: Type.Literal(2), actionType: Type.Literal("bridge.observation.v1"),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  observationKind: Type.Union([Type.Literal("presence"), Type.Literal("interaction"), Type.Literal("world_state")]),
  replacesSchemaVersion: Type.Literal(1),
}, { additionalProperties: false });

export const AuthoritativeEventV2Schema = Type.Object({
  eventId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  sequence: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  schemaVersion: Type.Literal(2), eventType: Type.Literal("bridge.observation.accepted.v2"),
  createdAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoPattern }), payload: BridgeObservationAcceptedPayloadV2Schema,
  payloadSha256: Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" }),
  keyVersion: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  mac: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
}, { additionalProperties: false });

export const AuthoritativeEventSchema = Type.Union([AuthoritativeEventV1Schema, AuthoritativeEventV2Schema]);

export type BridgeObservationAcceptedPayloadDraftV1 = Static<typeof BridgeObservationAcceptedPayloadDraftV1Schema>;
export type BridgeObservationAcceptedPayloadV1 = Static<typeof BridgeObservationAcceptedPayloadV1Schema>;
export type EconomyTransferCommittedPayloadDraftV1 = Static<typeof EconomyTransferCommittedPayloadDraftV1Schema>;
export type EconomyTransferCommittedPayloadV1 = Static<typeof EconomyTransferCommittedPayloadV1Schema>;
export type InventoryStackChangedPayloadDraftV1 = Static<typeof InventoryStackChangedPayloadDraftV1Schema>;
export type InventoryStackChangedPayloadV1 = Static<typeof InventoryStackChangedPayloadV1Schema>;
export type InventoryWorldDropChangedPayloadDraftV1 = Static<typeof InventoryWorldDropChangedPayloadDraftV1Schema>;
export type InventoryWorldDropChangedPayloadV1 = Static<typeof InventoryWorldDropChangedPayloadV1Schema>;
export type AuthoritativePayloadDraftV1 = BridgeObservationAcceptedPayloadDraftV1 | EconomyTransferCommittedPayloadDraftV1 | InventoryStackChangedPayloadDraftV1 | InventoryWorldDropChangedPayloadDraftV1;
export type AuthoritativePayloadV1 = BridgeObservationAcceptedPayloadV1 | EconomyTransferCommittedPayloadV1 | InventoryStackChangedPayloadV1 | InventoryWorldDropChangedPayloadV1;
export type BridgeObservationAcceptedEventV1 = Static<typeof BridgeObservationAcceptedEventV1Schema>;
export type EconomyTransferCommittedEventV1 = Static<typeof EconomyTransferCommittedEventV1Schema>;
export type InventoryStackChangedEventV1 = Static<typeof InventoryStackChangedEventV1Schema>;
export type InventoryWorldDropChangedEventV1 = Static<typeof InventoryWorldDropChangedEventV1Schema>;
export type AuthoritativeEventV1 = BridgeObservationAcceptedEventV1 | EconomyTransferCommittedEventV1 | InventoryStackChangedEventV1 | InventoryWorldDropChangedEventV1;
export type AuthoritativeEventTypeV1 = AuthoritativeEventV1["eventType"];
export type BridgeObservationAcceptedPayloadV2 = Static<typeof BridgeObservationAcceptedPayloadV2Schema>;
export type AuthoritativeEventV2 = Static<typeof AuthoritativeEventV2Schema>;
export type AuthoritativeEventTypeV2 = AuthoritativeEventV2["eventType"];
export type AuthoritativeEvent = AuthoritativeEventV1 | AuthoritativeEventV2;

export class AuthoritativeEventContractError extends Error {
  readonly code = "authoritative_event_invalid";
  constructor() { super("authoritative_event_invalid"); this.name = "AuthoritativeEventContractError"; }
}

function validUnsignedDecimal(value: string): boolean {
  try { const parsed = BigInt(value); return parsed >= 1n && parsed <= maximumUnsignedBigInt && parsed.toString() === value; } catch { return false; }
}

function validPositiveSignedDecimal(value: string): boolean {
  try { const parsed = BigInt(value); return parsed >= 1n && parsed <= maximumSignedBigInt && parsed.toString() === value; } catch { return false; }
}

function validNonNegativeSignedDecimal(value: string): boolean {
  try { const parsed = BigInt(value); return parsed >= 0n && parsed <= maximumSignedBigInt && parsed.toString() === value; } catch { return false; }
}

export function hasExactOwnDataProperties(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  try {
    if (typeof value !== "object" || value === null || isProxy(value) || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== expected.length || keys.some((key) => typeof key !== "string" || !expected.includes(key))) return false;
    return expected.every((key) => { const descriptor = Reflect.getOwnPropertyDescriptor(value, key); return descriptor !== undefined && descriptor.enumerable && "value" in descriptor; });
  } catch { return false; }
}

export function buildAuthoritativePayloadV1(eventType: "bridge.observation.accepted.v1", draft: BridgeObservationAcceptedPayloadDraftV1, sequence: string): BridgeObservationAcceptedPayloadV1;
export function buildAuthoritativePayloadV1(eventType: "economy.transfer.committed.v1", draft: EconomyTransferCommittedPayloadDraftV1, sequence: string): EconomyTransferCommittedPayloadV1;
export function buildAuthoritativePayloadV1(eventType: "inventory.stack.changed.v1", draft: InventoryStackChangedPayloadDraftV1, sequence: string): InventoryStackChangedPayloadV1;
export function buildAuthoritativePayloadV1(eventType: "inventory.world-drop.changed.v1", draft: InventoryWorldDropChangedPayloadDraftV1, sequence: string): InventoryWorldDropChangedPayloadV1;
export function buildAuthoritativePayloadV1(eventType: AuthoritativeEventTypeV1, draft: AuthoritativePayloadDraftV1, sequence: string): AuthoritativePayloadV1;
export function buildAuthoritativePayloadV1(eventType: AuthoritativeEventTypeV1, draft: AuthoritativePayloadDraftV1, sequence: string): AuthoritativePayloadV1 {
  if (!validUnsignedDecimal(sequence)) throw new AuthoritativeEventContractError();
  if (eventType === "bridge.observation.accepted.v1") {
    if (!hasExactOwnDataProperties(draft, observationDraftPayloadKeys) || !Value.Check(BridgeObservationAcceptedPayloadDraftV1Schema, draft)) throw new AuthoritativeEventContractError();
    return { version: draft.version, actionType: draft.actionType, aggregateVersion: sequence, bindingId: draft.bindingId, characterId: draft.characterId, observationKind: draft.observationKind };
  }
  if (eventType === "economy.transfer.committed.v1") {
    if (!hasExactOwnDataProperties(draft, economyDraftPayloadKeys) || !Value.Check(EconomyTransferCommittedPayloadDraftV1Schema, draft) || !validPositiveSignedDecimal(draft.amountMinor) || !validNonNegativeSignedDecimal(draft.balanceMinor) || !validUnsignedDecimal(draft.walletVersion)) throw new AuthoritativeEventContractError();
    return { version: draft.version, actionType: draft.actionType, aggregateVersion: sequence, amountMinor: draft.amountMinor, balanceMinor: draft.balanceMinor, characterId: draft.characterId, direction: draft.direction, transactionId: draft.transactionId, walletVersion: draft.walletVersion };
  }
  if (eventType === "inventory.stack.changed.v1") {
    if (!hasExactOwnDataProperties(draft, inventoryStackDraftPayloadKeys) || !Value.Check(InventoryStackChangedPayloadDraftV1Schema, draft) || !validNonNegativeSignedDecimal(draft.quantity) || !validUnsignedDecimal(draft.inventoryVersion)) throw new AuthoritativeEventContractError();
    return { version: draft.version, actionType: draft.actionType, aggregateVersion: sequence, characterId: draft.characterId, stackId: draft.stackId, itemDefinitionId: draft.itemDefinitionId, quantity: draft.quantity, inventoryVersion: draft.inventoryVersion };
  }
  if (eventType === "inventory.world-drop.changed.v1") {
    if (!hasExactOwnDataProperties(draft, inventoryWorldDropDraftPayloadKeys) || !Value.Check(InventoryWorldDropChangedPayloadDraftV1Schema, draft) || !validPositiveSignedDecimal(draft.quantity) || !validUnsignedDecimal(draft.dropVersion)) throw new AuthoritativeEventContractError();
    return { version: draft.version, actionType: draft.actionType, aggregateVersion: sequence, characterId: draft.characterId, dropId: draft.dropId, itemDefinitionId: draft.itemDefinitionId, quantity: draft.quantity, state: draft.state, dropVersion: draft.dropVersion };
  }
  throw new AuthoritativeEventContractError();
}

export function canonicalPayloadBytesV1(eventType: "bridge.observation.accepted.v1", payload: BridgeObservationAcceptedPayloadV1): Buffer;
export function canonicalPayloadBytesV1(eventType: "economy.transfer.committed.v1", payload: EconomyTransferCommittedPayloadV1): Buffer;
export function canonicalPayloadBytesV1(eventType: "inventory.stack.changed.v1", payload: InventoryStackChangedPayloadV1): Buffer;
export function canonicalPayloadBytesV1(eventType: "inventory.world-drop.changed.v1", payload: InventoryWorldDropChangedPayloadV1): Buffer;
export function canonicalPayloadBytesV1(eventType: AuthoritativeEventTypeV1, payload: AuthoritativePayloadV1): Buffer {
  try {
    if (eventType === "bridge.observation.accepted.v1") {
      if (!hasExactOwnDataProperties(payload, observationPayloadKeys) || !Value.Check(BridgeObservationAcceptedPayloadV1Schema, payload) || !validUnsignedDecimal(payload.aggregateVersion)) throw new AuthoritativeEventContractError();
      return stableJsonBytes({ version: payload.version, actionType: payload.actionType, aggregateVersion: payload.aggregateVersion, bindingId: payload.bindingId, characterId: payload.characterId, observationKind: payload.observationKind });
    }
    if (eventType === "economy.transfer.committed.v1") {
      if (!hasExactOwnDataProperties(payload, economyPayloadKeys) || !Value.Check(EconomyTransferCommittedPayloadV1Schema, payload) || !validUnsignedDecimal(payload.aggregateVersion) || !validPositiveSignedDecimal(payload.amountMinor) || !validNonNegativeSignedDecimal(payload.balanceMinor) || !validUnsignedDecimal(payload.walletVersion)) throw new AuthoritativeEventContractError();
      return stableJsonBytes({ actionType: payload.actionType, aggregateVersion: payload.aggregateVersion, amountMinor: payload.amountMinor, balanceMinor: payload.balanceMinor, characterId: payload.characterId, direction: payload.direction, transactionId: payload.transactionId, version: payload.version, walletVersion: payload.walletVersion });
    }
    if (eventType === "inventory.stack.changed.v1") {
      if (!hasExactOwnDataProperties(payload, inventoryStackPayloadKeys) || !Value.Check(InventoryStackChangedPayloadV1Schema, payload) || !validUnsignedDecimal(payload.aggregateVersion) || !validNonNegativeSignedDecimal(payload.quantity) || !validUnsignedDecimal(payload.inventoryVersion)) throw new AuthoritativeEventContractError();
      return stableJsonBytes({ actionType: payload.actionType, aggregateVersion: payload.aggregateVersion, characterId: payload.characterId, inventoryVersion: payload.inventoryVersion, itemDefinitionId: payload.itemDefinitionId, quantity: payload.quantity, stackId: payload.stackId, version: payload.version });
    }
    if (eventType === "inventory.world-drop.changed.v1") {
      if (!hasExactOwnDataProperties(payload, inventoryWorldDropPayloadKeys) || !Value.Check(InventoryWorldDropChangedPayloadV1Schema, payload) || !validUnsignedDecimal(payload.aggregateVersion) || !validPositiveSignedDecimal(payload.quantity) || !validUnsignedDecimal(payload.dropVersion)) throw new AuthoritativeEventContractError();
      return stableJsonBytes({ actionType: payload.actionType, aggregateVersion: payload.aggregateVersion, characterId: payload.characterId, dropId: payload.dropId, dropVersion: payload.dropVersion, itemDefinitionId: payload.itemDefinitionId, quantity: payload.quantity, state: payload.state, version: payload.version });
    }
    throw new AuthoritativeEventContractError();
  } catch { throw new AuthoritativeEventContractError(); }
}

export function isAuthoritativeEventV1(value: unknown): value is AuthoritativeEventV1 {
  if (!hasExactOwnDataProperties(value, eventKeys)) return false;
  if (value.eventType === "bridge.observation.accepted.v1") return hasExactOwnDataProperties(value.payload, observationPayloadKeys) && Value.Check(BridgeObservationAcceptedEventV1Schema, value) && validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence;
  if (value.eventType === "economy.transfer.committed.v1") return hasExactOwnDataProperties(value.payload, economyPayloadKeys) && Value.Check(EconomyTransferCommittedEventV1Schema, value) && validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence && validPositiveSignedDecimal(value.payload.amountMinor) && validNonNegativeSignedDecimal(value.payload.balanceMinor) && validUnsignedDecimal(value.payload.walletVersion);
  if (value.eventType === "inventory.stack.changed.v1") return hasExactOwnDataProperties(value.payload, inventoryStackPayloadKeys) && Value.Check(InventoryStackChangedEventV1Schema, value) && validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence && validNonNegativeSignedDecimal(value.payload.quantity) && validUnsignedDecimal(value.payload.inventoryVersion);
  if (value.eventType === "inventory.world-drop.changed.v1") return hasExactOwnDataProperties(value.payload, inventoryWorldDropPayloadKeys) && Value.Check(InventoryWorldDropChangedEventV1Schema, value) && validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence && validPositiveSignedDecimal(value.payload.quantity) && validUnsignedDecimal(value.payload.dropVersion);
  return false;
}

export function canonicalPayloadBytesV2(eventType: AuthoritativeEventTypeV2, payload: BridgeObservationAcceptedPayloadV2): Buffer {
  if (eventType !== "bridge.observation.accepted.v2" || !hasExactOwnDataProperties(payload, replacementPayloadKeys) || !Value.Check(BridgeObservationAcceptedPayloadV2Schema, payload) || !validUnsignedDecimal(payload.aggregateVersion)) throw new AuthoritativeEventContractError();
  try { return stableJsonBytes({ version: payload.version, actionType: payload.actionType, aggregateVersion: payload.aggregateVersion, bindingId: payload.bindingId, characterId: payload.characterId, observationKind: payload.observationKind, replacesSchemaVersion: payload.replacesSchemaVersion }); } catch { throw new AuthoritativeEventContractError(); }
}

export function isAuthoritativeEventV2(value: unknown): value is AuthoritativeEventV2 {
  return hasExactOwnDataProperties(value, eventKeys) && hasExactOwnDataProperties(value.payload, replacementPayloadKeys) && Value.Check(AuthoritativeEventV2Schema, value) && validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence;
}

export function isAuthoritativeEvent(value: unknown): value is AuthoritativeEvent { return isAuthoritativeEventV1(value) || isAuthoritativeEventV2(value); }
