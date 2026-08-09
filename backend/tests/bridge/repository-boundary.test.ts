import { describe, expect, it } from "vitest";
import { createActionRequest, findActionRequest } from "../../src/bridge/repositories/actions.js";
import { recordGameplayAudit } from "../../src/bridge/repositories/audit.js";
import { BridgeRepositoryError } from "../../src/bridge/repositories/boundary.js";
import { createGameConnection } from "../../src/bridge/repositories/connections.js";
import {
  acquireWorkerLease,
  appendOutboxEvent,
  createBridgeSnapshot,
  reserveNextSequence,
} from "../../src/bridge/repositories/events.js";
import { createSecurityNonce } from "../../src/bridge/repositories/nonces.js";
import { lockEconomyTransferAuthority, persistEconomyTransfer } from "../../src/bridge/repositories/economy.js";
import {
  WorldCellRepositoryError,
  createWorldCellCommand,
  decodeWorldCellLease,
  decodeWorldObjectState,
  findWorldCellCommand,
} from "../../src/bridge/repositories/world-cells.js";
import {
  createSkyMpServer,
  findSkyMpServer,
  MySqlSkyMpServerMetadataProvider,
} from "../../src/bridge/repositories/servers.js";
import { withTransaction } from "../../src/db/transaction.js";

function binaryUuid(value: string): Buffer {
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

describe("SkyMP bridge repository boundary", () => {
  it("strictly decodes world-cell UUID buffers and unsigned decimal versions", () => {
    const lease = decodeWorldCellLease({
      cell_id: binaryUuid("01987056-0000-7000-8000-000000002401"),
      zone_id: binaryUuid("01987056-0000-7000-8000-000000002402"),
      holder_server_id: binaryUuid("01987056-0000-7000-8000-000000002403"),
      lease_id: binaryUuid("01987056-0000-7000-8000-000000002404"),
      fencing_token: "9007199254740993",
      acquired_at: new Date("2026-08-09T00:00:00.000Z"),
      renewed_at: new Date("2026-08-09T00:00:00.000Z"),
      expires_at: new Date("2026-08-09T00:00:30.000Z"),
    });
    expect(lease).toMatchObject({ fencingToken: 9_007_199_254_740_993n, leaseId: "[redacted]" });
    expect(Object.values(lease)).not.toContain("01987056-0000-7000-8000-000000002404");
    expect(() => decodeWorldObjectState({
      object_definition_id: Buffer.alloc(15), cell_id: binaryUuid("01987056-0000-7000-8000-000000002401"),
      state_key: "closed", object_version: "01", updated_at: new Date(),
    })).toThrow("temporarily_unavailable");
  });

  it("maps only the world-cell idempotency constraint and never exposes SQL text", async () => {
    const privateMessage = "Duplicate entry secret for uq_world_cell_commands_server_idempotency SQL INSERT private";
    const connection = { execute: async () => { const error = new Error(privateMessage) as Error & { code: string }; error.code = "ER_DUP_ENTRY"; throw error; } };
    const failure = await createWorldCellCommand(connection as never, {
      id: "01987056-0000-7000-8000-000000002410", serverId: "01987056-0000-7000-8000-000000002411",
      idempotencyKey: "01987056-0000-7000-8000-000000002412", requestDigest: Buffer.alloc(32),
      commandType: "world-cell.acquire-lease.v1", commandVersion: 1, cellId: "01987056-0000-7000-8000-000000002413",
      correlationId: "01987056-0000-7000-8000-000000002414", receivedAt: new Date("2026-08-09T00:00:00.000Z"),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorldCellRepositoryError);
    expect(failure).toMatchObject({ code: "conflict", constraint: "world_cell_idempotency" });
    expect(JSON.stringify(failure)).not.toContain(privateMessage);
  });

  it("fails closed when a stored world-cell command has an unknown command type", async () => {
    const connection = { execute: async () => [[{
      id: binaryUuid("01987056-0000-7000-8000-000000002410"),
      server_id: binaryUuid("01987056-0000-7000-8000-000000002411"),
      idempotency_key: binaryUuid("01987056-0000-7000-8000-000000002412"),
      request_digest: Buffer.alloc(32), command_type: "world-cell.unknown.v1", command_version: 1,
      cell_id: binaryUuid("01987056-0000-7000-8000-000000002413"),
      correlation_id: binaryUuid("01987056-0000-7000-8000-000000002414"),
      state: "received", http_status: null, response_code: null, response_body: null, response_digest: null,
      received_at: new Date("2026-08-09T00:00:00.000Z"), completed_at: null,
    }]] };
    await expect(findWorldCellCommand(connection as never, {
      serverId: "01987056-0000-7000-8000-000000002411",
      idempotencyKey: "01987056-0000-7000-8000-000000002412",
    })).rejects.toMatchObject({ code: "temporarily_unavailable" });
  });

  it("keeps inventory persistence behind UUID and bigint domain values", async () => {
    const modulePath = new URL("../../src/bridge/repositories/inventory.js", import.meta.url).href;
    const inventory = await import(/* @vite-ignore */ modulePath) as Record<string, unknown>;
    expect(Object.keys(inventory).sort()).toEqual(expect.arrayContaining([
      "InventoryRepositoryError",
      "discoverInventoryStack",
      "discoverWorldDrop",
      "lockInventoryDropAuthority",
      "lockWorldDropClaimAuthority",
      "persistInventoryDrop",
      "persistWorldDropClaim",
      "readInventorySnapshot",
    ]));

    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const connection = {
      execute: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return [{ affectedRows: 1 }];
      },
    };
    const persistInventoryDrop = inventory.persistInventoryDrop as (connection: unknown, input: unknown) => Promise<unknown>;
    const input = {
      mutationId: "01987056-0000-7000-8000-000000002210",
      actionRequestId: "01987056-0000-7000-8000-000000002211",
      characterId: "01987056-0000-7000-8000-000000002212",
      stackId: "01987056-0000-7000-8000-000000002213",
      dropId: "01987056-0000-7000-8000-000000002214",
      serverId: "01987056-0000-7000-8000-000000002215",
      itemDefinitionId: "01987056-0000-7000-8000-000000002216",
      worldInstance: "world-one",
      quantity: 9_007_199_254_740_993n,
      stackBeforeQuantity: 9_007_199_254_740_994n,
      stackAfterQuantity: 1n,
      inventoryBeforeVersion: 3n,
      inventoryAfterVersion: 4n,
      correlationId: "01987056-0000-7000-8000-000000002217",
      createdAt: new Date("2026-08-05T00:00:00.000Z"),
    };
    await expect(persistInventoryDrop(connection, input)).resolves.toEqual(input);
    expect(calls.length).toBeGreaterThan(4);
    expect(calls.flatMap(({ values }) => values).filter(Buffer.isBuffer).length).toBeGreaterThanOrEqual(7);
    expect(JSON.stringify(calls.map(({ values }) => values.map((value) => typeof value === "string" ? value : null))))
      .toContain("9007199254740993");
    expect(JSON.stringify(calls)).not.toMatch(/token|credential|hmac|nonce|actorReference|requestBody/iu);
    expect(calls.map(({ sql }) => sql).join("\n")).not.toMatch(/BEGIN|COMMIT|ROLLBACK/iu);
  });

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
    expect(calls[0]?.values[0]).toEqual(binaryUuid("01987056-0000-7000-8000-000000000001"));
    expect(JSON.stringify(calls)).not.toMatch(/secret|hmac/i);
  });

  it("strictly decodes versioned authoritative server capabilities", async () => {
    const connection = {
      execute: async () => [[{
        id: binaryUuid("01987056-0000-7000-8000-000000000001"),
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

  it("queries binary UUIDs and rejects malformed UUID strings before SQL", async () => {
    const parameters: unknown[][] = [];
    const connection = {
      execute: async (_sql: string, values: unknown[]) => {
        parameters.push(values);
        return [[]];
      },
    };
    await expect(findSkyMpServer(connection as never, "01987056-0000-7000-8000-000000000001"))
      .resolves.toBeNull();
    expect(parameters).toEqual([[binaryUuid("01987056-0000-7000-8000-000000000001")]]);

    await expect(findSkyMpServer(connection as never, "NOT-A-CANONICAL-UUID"))
      .rejects.toMatchObject({ code: "bridge_repository_invalid_record" });
    expect(parameters).toHaveLength(1);
  });

  it("rejects an invalid binary UUID returned by the database", async () => {
    const connection = { execute: async () => [[{
      id: Buffer.alloc(15),
      environment: "test",
      status: "active",
      public_name: "Synthetic",
      current_key_version: "v1",
      next_key_version: null,
      capabilities: '{"version":1,"allowed":[]}',
      created_at: new Date("2026-08-03T00:00:00.000Z"),
      updated_at: new Date("2026-08-03T00:00:00.000Z"),
    }]] };
    await expect(findSkyMpServer(connection as never, "01987056-0000-7000-8000-000000000001"))
      .rejects.toMatchObject({ code: "bridge_repository_invalid_record" });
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
            id: binaryUuid("01987056-0000-7000-8000-000000000000"),
            server_id: binaryUuid("01987056-0000-7000-8000-000000000001"),
            character_id: binaryUuid("01987056-0000-7000-8000-000000000002"),
            idempotency_key: binaryUuid("01987056-0000-7000-8000-000000000004"),
            request_digest: "a".repeat(64),
            action_type: "grant_reward",
            action_version: 1,
            state: "completed",
            response_code: "ok",
            response_payload: '{"version":1,"result":"accepted"}',
            correlation_id: binaryUuid("01987056-0000-7000-8000-000000000003"),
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
      id: "01987056-0000-7000-8000-000000000000",
      serverId: "01987056-0000-7000-8000-000000000001",
      characterId: "01987056-0000-7000-8000-000000000002",
      idempotencyKey: "01987056-0000-7000-8000-000000000004",
      correlationId: "01987056-0000-7000-8000-000000000003",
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
      idempotencyKey: "01987056-0000-7000-8000-000000000004",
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
    expect(executed[0]?.slice(0, 4)).toEqual([
      binaryUuid(request.id),
      binaryUuid(request.serverId),
      binaryUuid(request.characterId),
      binaryUuid(request.idempotencyKey),
    ]);
    expect(executed[0]?.[11]).toEqual(binaryUuid(request.correlationId));
  });

  it("persists a balanced economy transfer through one supplied connection using binary UUIDs and bigint strings", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const connection = {
      execute: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return [{ affectedRows: 1 }];
      },
    };
    const input = {
      transactionId: "01987056-0000-7000-8000-000000000080",
      actionRequestId: "01987056-0000-7000-8000-000000000081",
      sourceCharacterId: "01987056-0000-7000-8000-000000000082",
      targetCharacterId: "01987056-0000-7000-8000-000000000083",
      amountMinor: 9_007_199_254_740_993n,
      sourceBeforeMinor: 9_007_199_254_740_994n,
      sourceAfterMinor: 1n,
      targetBeforeMinor: 2n,
      targetAfterMinor: 9_007_199_254_740_995n,
      sourceBeforeVersion: 5n,
      sourceAfterVersion: 6n,
      targetBeforeVersion: 8n,
      targetAfterVersion: 9n,
      correlationId: "01987056-0000-7000-8000-000000000084",
      createdAt: new Date("2026-08-05T00:00:00.000Z"),
    };
    await expect(persistEconomyTransfer(connection as never, input)).resolves.toEqual(input);
    expect(calls).toHaveLength(5);
    expect(calls.every(({ values }) => values.some((value) => Buffer.isBuffer(value)))).toBe(true);
    expect(JSON.stringify(calls.map(({ values }) => values.map((value) => typeof value === "string" ? value : null))))
      .toContain("9007199254740993");
    expect(calls.map(({ sql }) => sql).join("\n")).not.toMatch(/BEGIN|COMMIT|ROLLBACK/iu);
  });

  it("locks economy accounts, server, and bindings in deterministic binary order on the supplied connection", async () => {
    const sourceCharacterId = "01987056-0000-7000-8000-000000000093";
    const targetCharacterId = "01987056-0000-7000-8000-000000000092";
    const sourceBindingId = "01987056-0000-7000-8000-000000000091";
    const targetBindingId = "01987056-0000-7000-8000-000000000090";
    const serverId = "01987056-0000-7000-8000-000000000094";
    const at = new Date("2026-08-05T00:00:00.000Z");
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const eligible = (id: string) => ({
      id: binaryUuid(id), state: "active", game_ready: 1, whitelist_state: "approved", email_verified_at: at,
    });
    const binding = (id: string, characterId: string, actorReference: string) => ({
      id: binaryUuid(id), server_id: binaryUuid(serverId), account_id: binaryUuid(characterId),
      character_id: binaryUuid(characterId), actor_reference: actorReference, state: "active",
      expires_at: new Date("2026-08-05T00:05:00.000Z"),
    });
    const connection = {
      execute: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes("FROM accounts")) return [[eligible(targetCharacterId), eligible(sourceCharacterId)]];
        if (sql.includes("FROM skymp_servers")) return [[{ id: binaryUuid(serverId), status: "active" }]];
        return [[binding(targetBindingId, targetCharacterId, "actor:target"), binding(sourceBindingId, sourceCharacterId, "actor:source")]];
      },
    };
    await expect(lockEconomyTransferAuthority(connection as never, {
      serverId,
      sourceCharacterId,
      sourceBindingId,
      hint: {
        sourceActorReference: "actor:source",
        targetActorReference: "actor:target",
        targetBindingId,
        targetAccountId: targetCharacterId,
        targetCharacterId,
      },
      clock: { now: () => at },
    })).resolves.toMatchObject({ sourceCharacterId, targetCharacterId });
    expect(calls.map(({ sql }) => sql.match(/FROM (accounts|skymp_servers|game_connections)/u)?.[1])).toEqual([
      "accounts", "skymp_servers", "game_connections",
    ]);
    expect(calls[0]?.values).toEqual([binaryUuid(targetCharacterId), binaryUuid(sourceCharacterId)]);
    expect(calls[2]?.values).toEqual([binaryUuid(targetBindingId), binaryUuid(sourceBindingId)]);
    expect(calls.map(({ sql }) => sql).join("\n")).not.toMatch(/BEGIN|COMMIT|ROLLBACK/iu);
  });

  it("fails closed when action JSON is malformed without exposing database details", async () => {
    const privateSql = "SELECT * FROM action_requests WHERE id = 'private'";
    const connection = {
      execute: async () => [
        [
          {
            id: binaryUuid("01987056-0000-7000-8000-000000000000"),
            server_id: binaryUuid("01987056-0000-7000-8000-000000000001"),
            character_id: binaryUuid("01987056-0000-7000-8000-000000000002"),
            idempotency_key: binaryUuid("01987056-0000-7000-8000-000000000004"),
            request_digest: "a".repeat(64),
            action_type: "grant_reward",
            action_version: 1,
            state: "completed",
            response_code: "ok",
            response_payload: "{invalid-json",
            correlation_id: binaryUuid("01987056-0000-7000-8000-000000000003"),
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
      idempotencyKey: "01987056-0000-7000-8000-000000000004",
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

  it("converts every bridge writer UUID while preserving non-UUID entity references", async () => {
    const writes: unknown[][] = [];
    const connection = {
      execute: async (sql: string, values: unknown[]) => {
        writes.push(values);
        if (sql.includes("SELECT owner_id")) {
          return [[{
            owner_id: binaryUuid("01987056-0000-7000-8000-000000000070"),
            expires_at: new Date("2026-08-03T00:01:00.000Z"),
          }]];
        }
        return [{ affectedRows: 1 }];
      },
    };
    const at = new Date("2026-08-03T00:00:00.000Z");
    await createGameConnection(connection as never, {
      id: "01987056-0000-7000-8000-000000000060",
      serverId: "01987056-0000-7000-8000-000000000061",
      accountId: "01987056-0000-7000-8000-000000000062",
      characterId: "01987056-0000-7000-8000-000000000062",
      gameTicketId: "01987056-0000-7000-8000-000000000063",
      actorReference: "skymp-actor-17",
      state: "active",
      version: 1n,
      createdAt: at,
      expiresAt: new Date("2026-08-03T00:01:00.000Z"),
      closedAt: null,
    });
    await recordGameplayAudit(connection as never, {
      id: "01987056-0000-7000-8000-000000000064",
      serverId: "01987056-0000-7000-8000-000000000061",
      accountId: "01987056-0000-7000-8000-000000000062",
      characterId: "01987056-0000-7000-8000-000000000062",
      actionType: "grant_reward",
      aggregateType: "inventory-item",
      aggregateId: "iron-sword:17",
      beforeVersion: 1n,
      afterVersion: 2n,
      outcome: "accepted",
      correlationId: "01987056-0000-7000-8000-000000000065",
      createdAt: at,
    });
    const storedNonce = await createSecurityNonce(connection as never, {
      id: "01987056-0000-7000-8000-000000000066",
      serverId: "01987056-0000-7000-8000-000000000061",
      nonceDigest: new Uint8Array(32),
      expiresAt: new Date("2026-08-03T00:01:00.000Z"),
      createdAt: at,
    });
    expect(storedNonce).toEqual({
      id: "01987056-0000-7000-8000-000000000066",
      serverId: "01987056-0000-7000-8000-000000000061",
      expiresAt: new Date("2026-08-03T00:01:00.000Z"),
      createdAt: at,
    });
    expect(storedNonce).not.toHaveProperty("nonceDigest");
    await expect(acquireWorkerLease(
      connection as never,
      "delivery",
      "01987056-0000-7000-8000-000000000070",
      new Date("2026-08-03T00:01:00.000Z"),
      at,
    )).resolves.toBe(true);

    expect(writes[0]?.slice(0, 5).every((value) => Buffer.isBuffer(value))).toBe(true);
    expect(writes[0]?.[5]).toBe("skymp-actor-17");
    expect(writes[1]?.slice(0, 4).every((value) => Buffer.isBuffer(value))).toBe(true);
    expect(writes[1]?.[6]).toBe("iron-sword:17");
    expect(writes[1]?.[10]).toEqual(binaryUuid("01987056-0000-7000-8000-000000000065"));
    expect(writes[2]?.slice(0, 2).every((value) => Buffer.isBuffer(value))).toBe(true);
    expect(writes[3]?.[1]).toEqual(binaryUuid("01987056-0000-7000-8000-000000000070"));
  });
});
