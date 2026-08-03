import { describe, expect, it } from "vitest";
import { createActionRequest, findActionRequest } from "../../src/bridge/repositories/actions.js";
import { withTransaction } from "../../src/db/transaction.js";

describe("SkyMP bridge repository boundary", () => {
  it("commits a caller operation on one acquired connection and always releases it", async () => {
    const calls: string[] = [];
    const connection = {
      beginTransaction: async () => calls.push("begin"),
      commit: async () => calls.push("commit"),
      rollback: async () => calls.push("rollback"),
      release: () => calls.push("release"),
    };
    const pool = { getConnection: async () => connection };

    await expect(
      withTransaction(pool as never, async (suppliedConnection) => {
        expect(suppliedConnection).toBe(connection);
        calls.push("operation");
        return "committed";
      }),
    ).resolves.toBe("committed");

    expect(calls).toEqual(["begin", "operation", "commit", "release"]);
  });

  it("rolls back the caller operation and returns a safe repository error", async () => {
    const calls: string[] = [];
    const connection = {
      beginTransaction: async () => calls.push("begin"),
      commit: async () => calls.push("commit"),
      rollback: async () => calls.push("rollback"),
      release: () => calls.push("release"),
    };
    const pool = { getConnection: async () => connection };
    const privateFailure = new Error("ER_ACCESS_DENIED mysql://private-user:private-password@db.example.test/veloria");

    await expect(
      withTransaction(pool as never, async () => {
        throw privateFailure;
      }),
    ).rejects.toBe(privateFailure);
    expect(calls).toEqual(["begin", "rollback", "release"]);
  });

  it("decodes only valid versioned action JSON and preserves bigint decimal values", async () => {
    const connection = {
      execute: async () => [
        [
          {
            id: "01987056-0000-7000-8000-000000000000",
            server_id: "01987056-0000-7000-8000-000000000001",
            character_id: "01987056-0000-7000-8000-000000000002",
            idempotency_key: "synthetic-key",
            request_digest: "a".repeat(64),
            action_type: "grant_reward",
            action_version: 1,
            state: "completed",
            response_code: "ok",
            response_payload: '{"version":1,"result":"accepted"}',
            correlation_id: "01987056-0000-7000-8000-000000000003",
            created_at: new Date("2026-08-03T00:00:00.000Z"),
            updated_at: new Date("2026-08-03T00:00:01.000Z"),
            amount_minor: "9007199254740993",
          },
        ],
      ],
    };

    await expect(
      findActionRequest(connection as never, "01987056-0000-7000-8000-000000000000"),
    ).resolves.toMatchObject({
      amountMinor: 9007199254740993n,
      responsePayload: { version: 1, result: "accepted" },
    });
  });

  it("writes an action through the supplied connection without opening or committing a transaction", async () => {
    const executed: unknown[][] = [];
    const connection = {
      execute: async (_statement: string, values: unknown[]) => {
        executed.push(values);
        return [{ affectedRows: 1 }];
      },
    };
    const request = {
      id: "01987056-0000-7000-8000-000000000000",
      serverId: "01987056-0000-7000-8000-000000000001",
      characterId: "01987056-0000-7000-8000-000000000002",
      idempotencyKey: "synthetic-key",
      requestDigest: "a".repeat(64),
      actionType: "grant_reward",
      actionVersion: 1,
      state: "received" as const,
      responseCode: null,
      responsePayload: null,
      amountMinor: 9007199254740993n,
      correlationId: "01987056-0000-7000-8000-000000000003",
      createdAt: new Date("2026-08-03T00:00:00.000Z"),
      updatedAt: new Date("2026-08-03T00:00:00.000Z"),
    };

    await expect(createActionRequest(connection as never, request)).resolves.toEqual(request);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain("9007199254740993");
  });

  it("fails closed when action JSON is malformed without exposing database details", async () => {
    const privateSql = "SELECT * FROM action_requests WHERE id = 'private'";
    const connection = {
      execute: async () => [
        [
          {
            id: "01987056-0000-7000-8000-000000000000",
            server_id: "01987056-0000-7000-8000-000000000001",
            character_id: "01987056-0000-7000-8000-000000000002",
            idempotency_key: "synthetic-key",
            request_digest: "a".repeat(64),
            action_type: "grant_reward",
            action_version: 1,
            state: "completed",
            response_code: "ok",
            response_payload: "{invalid-json",
            correlation_id: "01987056-0000-7000-8000-000000000003",
            created_at: new Date("2026-08-03T00:00:00.000Z"),
            updated_at: new Date("2026-08-03T00:00:01.000Z"),
            amount_minor: "1",
            query: privateSql,
          },
        ],
      ],
    };

    await expect(
      findActionRequest(connection as never, "01987056-0000-7000-8000-000000000000"),
    ).rejects.toThrow("bridge_repository_invalid_record");
  });
});
