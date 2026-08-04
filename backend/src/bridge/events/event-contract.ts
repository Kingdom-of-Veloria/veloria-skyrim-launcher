import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { stableJsonBytes } from "../protocol/action-result.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const isoPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";
const uint64Pattern = "^[1-9][0-9]{0,19}$";
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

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

export type BridgeObservationAcceptedPayloadDraftV1 = Static<typeof BridgeObservationAcceptedPayloadDraftV1Schema>;
export type BridgeObservationAcceptedPayloadV1 = Static<typeof BridgeObservationAcceptedPayloadV1Schema>;
export type AuthoritativeEventV1 = Static<typeof AuthoritativeEventV1Schema>;
export type AuthoritativeEventTypeV1 = AuthoritativeEventV1["eventType"];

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

export function buildAuthoritativePayloadV1(
  eventType: AuthoritativeEventTypeV1,
  draft: BridgeObservationAcceptedPayloadDraftV1,
  sequence: string,
): BridgeObservationAcceptedPayloadV1 {
  if (
    eventType !== "bridge.observation.accepted.v1" ||
    !Value.Check(BridgeObservationAcceptedPayloadDraftV1Schema, draft) ||
    !validUnsignedDecimal(sequence)
  ) throw new AuthoritativeEventContractError();
  return { ...draft, aggregateVersion: sequence };
}

export function canonicalPayloadBytesV1(
  eventType: AuthoritativeEventTypeV1,
  payload: BridgeObservationAcceptedPayloadV1,
): Buffer {
  if (
    eventType !== "bridge.observation.accepted.v1" ||
    !Value.Check(BridgeObservationAcceptedPayloadV1Schema, payload) ||
    !validUnsignedDecimal(payload.aggregateVersion)
  ) throw new AuthoritativeEventContractError();
  try {
    return stableJsonBytes(payload);
  } catch {
    throw new AuthoritativeEventContractError();
  }
}

export function isAuthoritativeEventV1(value: unknown): value is AuthoritativeEventV1 {
  if (!Value.Check(AuthoritativeEventV1Schema, value)) return false;
  return validUnsignedDecimal(value.sequence) && value.payload.aggregateVersion === value.sequence;
}
