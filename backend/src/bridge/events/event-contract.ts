import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isProxy } from "node:util/types";
import { stableJsonBytes } from "../protocol/action-result.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const isoPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";
const uint64Pattern = "^[1-9][0-9]{0,19}$";
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const draftPayloadKeys = ["version", "actionType", "bindingId", "characterId", "observationKind"] as const;
const finalPayloadKeys = ["version", "actionType", "aggregateVersion", "bindingId", "characterId", "observationKind"] as const;
const replacementPayloadKeys = [...finalPayloadKeys, "replacesSchemaVersion"] as const;
const eventKeys = [
  "eventId", "streamId", "sequence", "schemaVersion", "eventType", "createdAt", "payload",
  "payloadSha256", "keyVersion", "mac",
] as const;

export const BridgeObservationAcceptedPayloadDraftV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Literal("bridge.observation.v1"),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  observationKind: Type.Union([
    Type.Literal("presence"),
    Type.Literal("interaction"),
    Type.Literal("world_state"),
  ]),
}, { additionalProperties: false });

export const BridgeObservationAcceptedPayloadV1Schema = Type.Object({
  version: Type.Literal(1),
  actionType: Type.Literal("bridge.observation.v1"),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  observationKind: Type.Union([
    Type.Literal("presence"),
    Type.Literal("interaction"),
    Type.Literal("world_state"),
  ]),
}, { additionalProperties: false });

export const AuthoritativeEventV1Schema = Type.Object({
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

export const BridgeObservationAcceptedPayloadV2Schema = Type.Object({
  version: Type.Literal(2),
  actionType: Type.Literal("bridge.observation.v1"),
  aggregateVersion: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  characterId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  observationKind: Type.Union([
    Type.Literal("presence"),
    Type.Literal("interaction"),
    Type.Literal("world_state"),
  ]),
  replacesSchemaVersion: Type.Literal(1),
}, { additionalProperties: false });

export const AuthoritativeEventV2Schema = Type.Object({
  eventId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  sequence: Type.String({ minLength: 1, maxLength: 20, pattern: uint64Pattern }),
  schemaVersion: Type.Literal(2),
  eventType: Type.Literal("bridge.observation.accepted.v2"),
  createdAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoPattern }),
  payload: BridgeObservationAcceptedPayloadV2Schema,
  payloadSha256: Type.String({ minLength: 64, maxLength: 64, pattern: "^[0-9a-f]{64}$" }),
  keyVersion: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  mac: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
}, { additionalProperties: false });

export const AuthoritativeEventSchema = Type.Union([AuthoritativeEventV1Schema, AuthoritativeEventV2Schema]);

export type BridgeObservationAcceptedPayloadDraftV1 = Static<typeof BridgeObservationAcceptedPayloadDraftV1Schema>;
export type BridgeObservationAcceptedPayloadV1 = Static<typeof BridgeObservationAcceptedPayloadV1Schema>;
export type AuthoritativeEventV1 = Static<typeof AuthoritativeEventV1Schema>;
export type AuthoritativeEventTypeV1 = AuthoritativeEventV1["eventType"];
export type BridgeObservationAcceptedPayloadV2 = Static<typeof BridgeObservationAcceptedPayloadV2Schema>;
export type AuthoritativeEventV2 = Static<typeof AuthoritativeEventV2Schema>;
export type AuthoritativeEventTypeV2 = AuthoritativeEventV2["eventType"];
export type AuthoritativeEvent = AuthoritativeEventV1 | AuthoritativeEventV2;

export class AuthoritativeEventContractError extends Error {
  readonly code = "authoritative_event_invalid";

  constructor() {
    super("authoritative_event_invalid");
    this.name = "AuthoritativeEventContractError";
  }
}

function validUnsignedDecimal(value: string): boolean {
  try {
    const parsed = BigInt(value);
    return parsed >= 1n && parsed <= maximumUnsignedBigInt && parsed.toString() === value;
  } catch {
    return false;
  }
}

export function hasExactOwnDataProperties(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  try {
    if (
      typeof value !== "object" || value === null || isProxy(value) || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype
    ) {
      return false;
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length !== expected.length || keys.some((key) => typeof key !== "string" || !expected.includes(key))) {
      return false;
    }
    return expected.every((key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      return descriptor !== undefined && descriptor.enumerable && "value" in descriptor;
    });
  } catch {
    return false;
  }
}

export function buildAuthoritativePayloadV1(
  eventType: AuthoritativeEventTypeV1,
  draft: BridgeObservationAcceptedPayloadDraftV1,
  sequence: string,
): BridgeObservationAcceptedPayloadV1 {
  if (
    eventType !== "bridge.observation.accepted.v1" ||
    !hasExactOwnDataProperties(draft, draftPayloadKeys) ||
    !Value.Check(BridgeObservationAcceptedPayloadDraftV1Schema, draft) ||
    !validUnsignedDecimal(sequence)
  ) throw new AuthoritativeEventContractError();
  return {
    version: draft.version,
    actionType: draft.actionType,
    aggregateVersion: sequence,
    bindingId: draft.bindingId,
    characterId: draft.characterId,
    observationKind: draft.observationKind,
  };
}

export function canonicalPayloadBytesV1(
  eventType: AuthoritativeEventTypeV1,
  payload: BridgeObservationAcceptedPayloadV1,
): Buffer {
  if (
    eventType !== "bridge.observation.accepted.v1" ||
    !hasExactOwnDataProperties(payload, finalPayloadKeys) ||
    !Value.Check(BridgeObservationAcceptedPayloadV1Schema, payload) ||
    !validUnsignedDecimal(payload.aggregateVersion)
  ) throw new AuthoritativeEventContractError();
  try {
    return stableJsonBytes({
      version: payload.version,
      actionType: payload.actionType,
      aggregateVersion: payload.aggregateVersion,
      bindingId: payload.bindingId,
      characterId: payload.characterId,
      observationKind: payload.observationKind,
    });
  } catch {
    throw new AuthoritativeEventContractError();
  }
}

export function isAuthoritativeEventV1(value: unknown): value is AuthoritativeEventV1 {
  if (
    !hasExactOwnDataProperties(value, eventKeys) ||
    !hasExactOwnDataProperties(value.payload, finalPayloadKeys) ||
    !Value.Check(AuthoritativeEventV1Schema, value)
  ) return false;
  return validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence;
}

export function canonicalPayloadBytesV2(
  eventType: AuthoritativeEventTypeV2,
  payload: BridgeObservationAcceptedPayloadV2,
): Buffer {
  if (
    eventType !== "bridge.observation.accepted.v2" ||
    !hasExactOwnDataProperties(payload, replacementPayloadKeys) ||
    !Value.Check(BridgeObservationAcceptedPayloadV2Schema, payload) ||
    !validUnsignedDecimal(payload.aggregateVersion)
  ) throw new AuthoritativeEventContractError();
  try {
    return stableJsonBytes({
      version: payload.version,
      actionType: payload.actionType,
      aggregateVersion: payload.aggregateVersion,
      bindingId: payload.bindingId,
      characterId: payload.characterId,
      observationKind: payload.observationKind,
      replacesSchemaVersion: payload.replacesSchemaVersion,
    });
  } catch {
    throw new AuthoritativeEventContractError();
  }
}

export function isAuthoritativeEventV2(value: unknown): value is AuthoritativeEventV2 {
  if (
    !hasExactOwnDataProperties(value, eventKeys) ||
    !hasExactOwnDataProperties(value.payload, replacementPayloadKeys) ||
    !Value.Check(AuthoritativeEventV2Schema, value)
  ) return false;
  return validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence;
}

export function isAuthoritativeEvent(value: unknown): value is AuthoritativeEvent {
  return isAuthoritativeEventV1(value) || isAuthoritativeEventV2(value);
}
