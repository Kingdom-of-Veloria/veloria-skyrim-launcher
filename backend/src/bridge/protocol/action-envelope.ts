import { Type, type Static } from "@sinclair/typebox";
import { EconomyTransferIntentV1Schema, type EconomyTransferIntentV1 } from "../actions/economy-contract.js";
import { InventoryClaimDropIntentV1Schema, InventoryDropIntentV1Schema, type InventoryClaimDropIntentV1, type InventoryDropIntentV1 } from "../actions/inventory-contract.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const uuidV7Pattern = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const referencePattern = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$";
const observedAtPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";

export const ActionTargetReferenceV1Schema = Type.Object({
  type: Type.Union([Type.Literal("actor"), Type.Literal("entity"), Type.Literal("world")]),
  reference: Type.String({ minLength: 1, maxLength: 128, pattern: referencePattern }),
}, { additionalProperties: false });

export const TrustedObservationContextV1Schema = Type.Object({
  actorReference: Type.String({ minLength: 1, maxLength: 128, pattern: referencePattern }),
  worldInstance: Type.String({ minLength: 1, maxLength: 128, pattern: referencePattern }),
  observedAt: Type.String({ minLength: 24, maxLength: 24, pattern: observedAtPattern }),
}, { additionalProperties: false });

export const BridgeObservationIntentV1Schema = Type.Object({
  observationKind: Type.Union([
    Type.Literal("presence"),
    Type.Literal("interaction"),
    Type.Literal("world_state"),
  ]),
}, { additionalProperties: false });

export const BridgeObservationActionEnvelopeV1Schema = Type.Object({
  contractVersion: Type.Literal(1),
  actionVersion: Type.Literal(1),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  idempotencyKey: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  actionType: Type.Literal("bridge.observation.v1"),
  targets: Type.Array(ActionTargetReferenceV1Schema, { maxItems: 8 }),
  observation: TrustedObservationContextV1Schema,
  intent: BridgeObservationIntentV1Schema,
}, { additionalProperties: false });

export const EconomyTransferActionEnvelopeV1Schema = Type.Object({
  contractVersion: Type.Literal(1),
  actionVersion: Type.Literal(1),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  idempotencyKey: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  actionType: Type.Literal("economy.transfer.v1"),
  targets: Type.Tuple([Type.Object({
    type: Type.Literal("actor"),
    reference: Type.String({ minLength: 1, maxLength: 128, pattern: referencePattern }),
  }, { additionalProperties: false })]),
  observation: TrustedObservationContextV1Schema,
  intent: EconomyTransferIntentV1Schema,
}, { additionalProperties: false });

export const InventoryDropActionEnvelopeV1Schema = Type.Object({
  contractVersion: Type.Literal(1), actionVersion: Type.Literal(1),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  idempotencyKey: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  actionType: Type.Literal("inventory.drop.v1"),
  targets: Type.Tuple([Type.Object({ type: Type.Literal("entity"), reference: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }) }, { additionalProperties: false })]),
  observation: TrustedObservationContextV1Schema, intent: InventoryDropIntentV1Schema,
}, { additionalProperties: false });
export const InventoryClaimDropActionEnvelopeV1Schema = Type.Object({
  contractVersion: Type.Literal(1), actionVersion: Type.Literal(1),
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  idempotencyKey: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  correlationId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  actionType: Type.Literal("inventory.claim-drop.v1"),
  targets: Type.Tuple([Type.Object({ type: Type.Literal("world"), reference: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }) }, { additionalProperties: false })]),
  observation: TrustedObservationContextV1Schema, intent: InventoryClaimDropIntentV1Schema,
}, { additionalProperties: false });

export const ActionEnvelopeV1Schema = Type.Union([
  BridgeObservationActionEnvelopeV1Schema,
  EconomyTransferActionEnvelopeV1Schema,
  InventoryDropActionEnvelopeV1Schema,
  InventoryClaimDropActionEnvelopeV1Schema,
]);

export type ActionEnvelopeV1 = Static<typeof ActionEnvelopeV1Schema>;
export type BridgeObservationIntentV1 = Static<typeof BridgeObservationIntentV1Schema>;
export type EconomyTransferActionEnvelopeV1 = Static<typeof EconomyTransferActionEnvelopeV1Schema>;
export type InventoryDropActionEnvelopeV1 = Static<typeof InventoryDropActionEnvelopeV1Schema>;
export type InventoryClaimDropActionEnvelopeV1 = Static<typeof InventoryClaimDropActionEnvelopeV1Schema>;
export type { EconomyTransferIntentV1 } from "../actions/economy-contract.js";
export type { InventoryDropIntentV1, InventoryClaimDropIntentV1 } from "../actions/inventory-contract.js";
