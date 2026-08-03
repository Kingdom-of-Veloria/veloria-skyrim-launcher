import { describe, expect, it } from "vitest";
import { createActionRequest, findActionRequest } from "../../src/bridge/repositories/actions.js";
import { BridgeRepositoryError } from "../../src/bridge/repositories/boundary.js";
import { appendOutboxEvent, createBridgeSnapshot, reserveNextSequence } from "../../src/bridge/repositories/events.js";
import {
  createSkyMpServer,
  findSkyMpServer,
  MySqlSkyMpServerMetadataProvider,
} from "../../src/bridge/repositories/servers.js";
import { withTransaction } from "../../src/db/transaction.js";

describe("SkyMP bridge repository boundary", () => {
  it("writes versioned capability metadata without any secret material", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const connection = {
      execute: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return [{ affectedRows: 1 }];
      },
    };
    await createSkyMpServer(connection as never, {
      id: "01987056-0000-7000-8000-000000000001",
      environment: "test",
      status: "active",
      publicName: "Synthetic",
      currentKeyVersion: "v1",
      nextKeyVersion: null,
      capabilities: ["admission", "actions.write"],
      createdAt: new Date("2026-08-03T00:00:00.000Z"),
      updatedAt: new Date("2026-08-03T00:00:00.000Z"),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("capabilities");
    expect(calls[0]?.values).toContain('{"version":1,"allowed":["admission","actions.write"]}');
    expect(JSON.stringify(calls)).not.toMatch(/secret|hmac/i);
  });

  it("strictly decodes versioned authoritative server capabilities", async () => {
    const connection = {
      execute: async () => [[{
        id: "01987056-0000-7000-8000-000000000001",
        environment: "production",
        status: "active",
        public_name: "Veloria One",
        current_key_version: "v1",
        next_key_version: "v2",
        capabilities: '{"version":1,"allowed":["admission","actions.write"]}',
        created_at: new Date("2026-08-03T00:00:00.000Z"),
        updated_at: new Date("2026-08-03T00:00:00.000Z"),
      }]],
    };

    await expect(findSkyMpServer(connection as never, "01987056-0000-7000-8000-000000000001"))
      .resolves.toMatchObject({
        environment: "production",
        status: "active",
        currentKeyVersion: "v1",
        nextKeyVersion: "v2",
        capabilities: ["admission", "actions.write"],
      });
  });

  it.each([
    '{"version":2,"allowed":["admission"]}',
    '{"version":1,"allowed":"admission"}',
    '{"version":1,"allowed":["admission","admission"]}',
    '{"version":1,"allowed":["INVALID CAPABILITY"]}',
    '{"version":1,"allowed":[],"unknown":true}',
    "{malformed-json",
  ])("fails closed on malformed authoritative capabilities: %s", async (capabilities) => {
    const connection = { execute: async () => [[{
      id: "01987056-0000-7000-8000-000000000001",
      environment: "test",
      status: "active",
      public_name: "Synthetic",
      current_key_version: "v1",
      next_key_version: null,
      capabilities,
      created_at: new Date("2026-08-03T00:00:00.000Z"),
      updated_at: new Date("2026-08-03T00:00:00.000Z"),
    }]] };
    await expect(findSkyMpServer(connection as never, "01987056-0000-7000-8000-000000000001"))
      .rejects.toMatchObject({ code: "bridge_repository_invalid_record" });
  });

  it("returns null for a missing authoritative server", async () => {
    const connection = { execute: async () => [[]] };
    await expect(findSkyMpServer(connection as never, "01987056-0000-7000-8000-000000000099"))
      .resolves.toBeNull();
  });

  it("releases provider connections and preserves only safe repository errors", async () => {
    let released = false;
    const privateMessage = "ER_ACCESS_DENIED mysql://private-user:private-password@db.example.test/veloria";
    const connection = {
      execute: async () => { throw new Error(privateMessage); },
      release: () => { released = true; },
    };
    const provider = new MySqlSkyMpServerMetadataProvider({
      getConnection: async () => connection,
    } as never);
    const failure = await provider.findServerById("01987056-0000-7000-8000-000000000001")
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "bridge_repository_unavailable" });
    expect(JSON.stringify(failure)).not.toContain("private-password");
    expect(released).toBe(true);
  });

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

  it.each([
    { schemaVersion: 0, payload: { version: 1 } },
    { schemaVersion: 1.5, payload: { version: 1 } },
    { schemaVersion: 1, payload: {} },
    { schemaVersion: 1, payload: { version: 0 } },
    { schemaVersion: 2, payload: { version: 1 } },
  ])("rejects an invalid or mismatched event version envelope: %o", async ({ schemaVersion, payload }) => {
    const connection = { execute: async () => [{ affectedRows: 1 }] };
    const event = {
      id: "01987056-0000-7000-8000-000000000010",
      streamId: "01987056-0000-7000-8000-000000000011",
      sequenceNumber: 1n,
      eventType: "character.updated",
      schemaVersion,
      payload,
      payloadDigest: new Uint8Array(32),
      deliveryState: "pending" as const,
      availableAt: new Date("2026-08-03T00:00:00.000Z"),
      correlationId: "01987056-0000-7000-8000-000000000012",
      createdAt: new Date("2026-08-03T00:00:00.000Z"),
    };

    await expect(appendOutboxEvent(connection as never, event)).rejects.toThrow(
      "bridge_repository_invalid_record",
    );
  });

  it("rejects a snapshot without a positive integer version envelope", async () => {
    const connection = { execute: async () => [{ affectedRows: 1 }] };
    await expect(
      createBridgeSnapshot(connection as never, {
        id: "01987056-0000-7000-8000-000000000020",
        streamId: "01987056-0000-7000-8000-000000000021",
        snapshotVersion: 1n,
        payload: { version: 1.5 },
        payloadDigest: new Uint8Array(32),
        createdAt: new Date("2026-08-03T00:00:00.000Z"),
      }),
    ).rejects.toThrow("bridge_repository_invalid_record");
  });

  it("redacts SQL and connection data from mutation errors while retaining conflict classification", async () => {
    const privateMessage = "ER_DUP_ENTRY mysql://private-user:private-password@db.example.test/veloria";
    const connection = {
      execute: async () => {
        const error = new Error(privateMessage) as Error & { code: string };
        error.code = "ER_DUP_ENTRY";
        throw error;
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
      amountMinor: null,
      correlationId: "01987056-0000-7000-8000-000000000003",
      createdAt: new Date("2026-08-03T00:00:00.000Z"),
      updatedAt: new Date("2026-08-03T00:00:00.000Z"),
    };

    await expect(createActionRequest(connection as never, request)).rejects.toThrow(
      "bridge_repository_conflict",
    );
    await expect(createActionRequest(connection as never, request)).rejects.not.toThrow(privateMessage);
  });

  it.each([
    {
      name: "findActionRequest",
      operation: (connection: never) => findActionRequest(connection, "01987056-0000-7000-8000-000000000030"),
    },
    {
      name: "reserveNextSequence",
      operation: (connection: never) => reserveNextSequence(connection, "01987056-0000-7000-8000-000000000031", new Date("2026-08-03T00:00:00.000Z")),
    },
  ])("preserves a typed safe database failure from %s", async ({ operation }) => {
    const privateMessage = "ER_ACCESS_DENIED mysql://private-user:private-password@db.example.test/veloria";
    const connection = {
      execute: async () => {
        const error = new Error(privateMessage) as Error & { code: string };
        error.code = "ER_ACCESS_DENIED_ERROR";
        throw error;
      },
    };

    await expect(operation(connection as never)).rejects.toSatisfy((error: unknown) => {
      return error instanceof BridgeRepositoryError &&
        error.code === "bridge_repository_unavailable" &&
        !error.message.includes(privateMessage) &&
        !error.message.includes("mysql://");
    });
  });
});
