import { describe, expect, it } from "vitest";
import { createSafeBridgeLogRecord, serializeSafeBridgeLog } from "../../src/bridge/observability/safe-log.js";

describe("safe bridge logging", () => {
  it("constructs records from an explicit allow-list before serialization", () => {
    const hostile = {
      event: "operator_action",
      outcomeCode: "accepted",
      actionType: "bridge.server.disable.v1",
      environment: "test",
      serverStatus: "disabled",
      correlationId: "01989c50-0000-7000-8000-000000000104",
      ticket: "secret-ticket",
      password: "secret-password",
      cookie: "secret-cookie",
      authorization: "BridgeOperator secret",
      hmac: "secret-hmac",
      databaseUrl: "mysql://secret",
      redisUrl: "redis://secret",
      headers: { authorization: "secret" },
      email: "person@example.test",
      accountId: "account-secret",
      characterId: "character-secret",
      nonce: "nonce-secret",
      idempotencyKey: "idempotency-secret",
      ip: "203.0.113.9",
      payload: { inventory: ["private"] },
    } as const;

    const record = createSafeBridgeLogRecord(hostile);
    expect(record).toEqual({
      event: "operator_action",
      outcomeCode: "accepted",
      actionType: "bridge.server.disable.v1",
      environment: "test",
      serverStatus: "disabled",
      correlationId: "01989c50-0000-7000-8000-000000000104",
    });
    const serialized = serializeSafeBridgeLog(hostile);
    for (const forbidden of ["secret", "person@example", "accountId", "characterId", "nonce", "payload", "203.0.113.9"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("drops unregistered event, outcome, and action values", () => {
    expect(createSafeBridgeLogRecord({
      event: "attacker_event_123", outcomeCode: "attacker_outcome_123",
      actionType: "attacker.action.123",
    })).toEqual({});
  });
});
