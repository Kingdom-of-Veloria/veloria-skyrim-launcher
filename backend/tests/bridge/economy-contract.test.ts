import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { ActionRegistry } from "../../src/bridge/actions/action-registry.js";
import { createNoopObservationRegistration } from "../../src/bridge/actions/noop-observation.js";
import { ActionEnvelopeV1Schema } from "../../src/bridge/protocol/action-envelope.js";
import {
  EconomyTransferAcceptedActionResultV1Schema,
  EconomyTransferRejectedActionResultV1Schema,
  isCanonicalEconomyTransferActionResultV1Bytes,
  stableJsonBytes,
} from "../../src/bridge/protocol/action-result.js";
import {
  EconomyContractError,
  EconomyTransferAcceptedResultV1Schema,
  EconomyTransferIntentV1Schema,
  EconomyTransferRejectedResultV1Schema,
  isEconomyTransferAcceptedResultV1,
  isEconomyTransferIntentV1,
  isEconomyTransferRejectedResultV1,
  parsePositiveSignedBigInt,
} from "../../src/bridge/actions/economy-contract.js";
import {
  canonicalPayloadBytesV1,
  isAuthoritativeEvent,
  type EconomyTransferCommittedPayloadV1,
} from "../../src/bridge/events/event-contract.js";

const validEnvelope = {
  contractVersion: 1,
  actionVersion: 1,
  bindingId: "019b0000-0000-7000-8000-000000000001",
  idempotencyKey: "019b0000-0000-7000-8000-000000000002",
  correlationId: "019b0000-0000-7000-8000-000000000003",
  actionType: "economy.transfer.v1",
  targets: [{ type: "actor", reference: "actor:target-01" }],
  observation: {
    actorReference: "actor:source-01",
    worldInstance: "world:synthetic-one",
    observedAt: "2026-08-05T12:00:00.000Z",
  },
  intent: { amountMinor: "100" },
} as const;

function economyContractRegistration() {
  const observation = createNoopObservationRegistration({} as never);
  return {
    ...observation,
    type: "economy.transfer.v1",
    intentSchema: EconomyTransferIntentV1Schema,
    intentValidator: isEconomyTransferIntentV1,
    resultSchema: EconomyTransferAcceptedResultV1Schema,
    resultValidator: isEconomyTransferAcceptedResultV1,
    rejectionSchema: EconomyTransferRejectedResultV1Schema,
    rejectionValidator: isEconomyTransferRejectedResultV1,
    requiredCapabilities: ["actions", "economy.transfer"],
    handler: { ...observation.handler, type: "economy.transfer.v1" },
  };
}

describe("economy.transfer.v1 contract", () => {
  it("accepts only the exact committed economy event whose payload and aggregate versions match its stream sequence", () => {
    const payload: EconomyTransferCommittedPayloadV1 = {
      version: 1,
      actionType: "economy.transfer.v1",
      aggregateVersion: "5",
      amountMinor: "100",
      balanceMinor: "400",
      characterId: "019b0000-0000-7000-8000-000000000002",
      direction: "debit",
      transactionId: "019b0000-0000-7000-8000-000000000004",
      walletVersion: "2",
    };
    const event = {
      eventId: "019b0000-0000-7000-8000-000000000005",
      streamId: "019b0000-0000-7000-8000-000000000001",
      sequence: "5",
      schemaVersion: 1,
      eventType: "economy.transfer.committed.v1",
      createdAt: "2026-08-05T12:00:00.000Z",
      payload,
      payloadSha256: "e4f0da21d560f436e2e6e1918f34c81c645194cc21dd0ed9cfa841b5395762fc",
      keyVersion: "channel-v1",
      mac: "xxKbGGiwE-5fsGamCiiXN7Z5VSvzIGeigfZ7PKWE-Ss",
    } as const;

    expect(Object.keys(payload).sort()).toEqual([
      "actionType", "aggregateVersion", "amountMinor", "balanceMinor", "characterId",
      "direction", "transactionId", "version", "walletVersion",
    ]);
    expect(canonicalPayloadBytesV1(event.eventType, payload).toString("utf8")).toBe(
      '{"actionType":"economy.transfer.v1","aggregateVersion":"5","amountMinor":"100","balanceMinor":"400","characterId":"019b0000-0000-7000-8000-000000000002","direction":"debit","transactionId":"019b0000-0000-7000-8000-000000000004","version":1,"walletVersion":"2"}',
    );
    expect(isAuthoritativeEvent(event)).toBe(true);
    expect(isAuthoritativeEvent({ ...event, schemaVersion: 2 })).toBe(false);
    expect(isAuthoritativeEvent({ ...event, sequence: "6" })).toBe(false);
    expect(isAuthoritativeEvent({ ...event, payload: { ...payload, version: 2 } })).toBe(false);
    expect(isAuthoritativeEvent({ ...event, payload: { ...payload, unexpected: true } })).toBe(false);
  });

  it("accepts only the exact versioned envelope with one actor target", () => {
    expect(Value.Check(ActionEnvelopeV1Schema, validEnvelope)).toBe(true);

    for (const invalid of [
      { ...validEnvelope, targets: [] },
      { ...validEnvelope, targets: [validEnvelope.targets[0], validEnvelope.targets[0]] },
      { ...validEnvelope, targets: [{ type: "entity", reference: "entity:target-01" }] },
      { ...validEnvelope, idempotencyKey: "019b0000-0000-4000-8000-000000000002" },
      { ...validEnvelope, sourceCharacterId: "019b0000-0000-7000-8000-000000000010" },
      { ...validEnvelope, targetCharacterId: "019b0000-0000-7000-8000-000000000011" },
      { ...validEnvelope, targets: [{ ...validEnvelope.targets[0], characterId: "019b0000-0000-7000-8000-000000000011" }] },
      { ...validEnvelope, intent: { amountMinor: "100", idempotencyKey: validEnvelope.idempotencyKey } },
      { ...validEnvelope, observation: { ...validEnvelope.observation, sourceCharacterId: "019b0000-0000-7000-8000-000000000010" } },
    ]) {
      expect(Value.Check(ActionEnvelopeV1Schema, invalid)).toBe(false);
    }
  });

  it("rejects noncanonical and overflowing minor amounts without Number conversion", () => {
    for (const amountMinor of ["0", "-1", "01"]) {
      expect(Value.Check(EconomyTransferIntentV1Schema, { amountMinor })).toBe(false);
      expect(() => parsePositiveSignedBigInt(amountMinor)).toThrow(EconomyContractError);
    }

    expect(Value.Check(EconomyTransferIntentV1Schema, { amountMinor: "9223372036854775808" })).toBe(true);
    expect(() => parsePositiveSignedBigInt("9223372036854775808")).toThrow("request_invalid");
    expect(parsePositiveSignedBigInt("9223372036854775807")).toBe(9_223_372_036_854_775_807n);
  });

  it("rejects an overflowing amount through the registered intent validation path", () => {
    const registry = new ActionRegistry([economyContractRegistration()]);
    expect(() => registry.validateIntent(registry.resolve("economy.transfer.v1", 1), {
      amountMinor: "9223372036854775808",
    })).toThrow("request_invalid");
  });

  it("serializes accepted and durable rejection responses as canonical bytes", () => {
    const accepted = {
      version: 1,
      code: "accepted",
      actionType: "economy.transfer.v1",
      actionVersion: 1,
      correlationId: validEnvelope.correlationId,
      result: {
        transactionId: "019b0000-0000-7000-8000-000000000004",
        amountMinor: "100",
        balanceMinor: "400",
        walletVersion: "2",
      },
    } as const;
    const rejected = {
      version: 1,
      code: "insufficient_funds",
      actionType: "economy.transfer.v1",
      actionVersion: 1,
      correlationId: validEnvelope.correlationId,
      result: { amountMinor: "100" },
    } as const;

    const acceptedBytes = stableJsonBytes(accepted);
    const rejectedBytes = stableJsonBytes(rejected);
    expect(acceptedBytes.toString("utf8")).toBe('{"actionType":"economy.transfer.v1","actionVersion":1,"code":"accepted","correlationId":"019b0000-0000-7000-8000-000000000003","result":{"amountMinor":"100","balanceMinor":"400","transactionId":"019b0000-0000-7000-8000-000000000004","walletVersion":"2"},"version":1}');
    expect(rejectedBytes.toString("utf8")).toBe('{"actionType":"economy.transfer.v1","actionVersion":1,"code":"insufficient_funds","correlationId":"019b0000-0000-7000-8000-000000000003","result":{"amountMinor":"100"},"version":1}');
    expect(Value.Check(EconomyTransferAcceptedActionResultV1Schema, accepted)).toBe(true);
    expect(Value.Check(EconomyTransferRejectedActionResultV1Schema, rejected)).toBe(true);
    expect(isCanonicalEconomyTransferActionResultV1Bytes(acceptedBytes)).toBe(true);
    expect(isCanonicalEconomyTransferActionResultV1Bytes(rejectedBytes)).toBe(true);
  });

  it.each(["insufficient_funds", "balance_limit_exceeded"] as const)(
    "validates the %s durable response through the registered rejection schema",
    (code) => {
      const registry = new ActionRegistry([economyContractRegistration()]);
      expect(() => registry.validateResponse(registry.resolve("economy.transfer.v1", 1), {
        version: 1,
        code,
        actionType: "economy.transfer.v1",
        actionVersion: 1,
        correlationId: validEnvelope.correlationId,
        result: { amountMinor: "100" },
      }, validEnvelope.correlationId)).not.toThrow();
    },
  );
});
