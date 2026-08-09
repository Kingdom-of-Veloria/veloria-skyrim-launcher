import { createHmac, randomBytes } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { v7 as uuidV7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, createAuthoritativeActionRegistry } from "../../../src/app.js";
import { MySqlSkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import { appendEvent } from "../../../src/bridge/events/append-event.js";
import { AcknowledgementService, MySqlAcknowledgementRepository } from "../../../src/bridge/events/acknowledge.js";
import type { AuthoritativeEvent } from "../../../src/bridge/events/event-contract.js";
import type { ChannelKeyProvider } from "../../../src/bridge/events/event-mac.js";
import { MySqlReplayRepository, ReplayService } from "../../../src/bridge/events/replay.js";
import { acknowledgeEventSequence } from "../../../src/bridge/repositories/events.js";
import { MySqlSkyMpServerMetadataProvider } from "../../../src/bridge/repositories/servers.js";
import { BridgeChannelCredentialService, MySqlChannelCredentialRepository } from "../../../src/bridge/security/channel-credentials.js";
import type { ServerKeyProvider } from "../../../src/bridge/security/server-keys.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { withTransaction } from "../../../src/db/transaction.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import {
  createReferenceSkyMpAdapter,
  ReferenceHttpSigner,
  type DurableSequenceStore,
  type DurableStreamPosition,
  type PendingActionRecord,
  type PendingActionStore,
  type ReferenceEventConnection,
  type ReferenceEventTransport,
  type ReferenceHttpRequest,
  type ReferenceHttpResponse,
  type ReferenceHttpTransport,
} from "../../../src/reference-skymp-adapter/index.js";
import { IoredisStore } from "../../../src/redis/ioredis-store.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date();
const serverId = "01989ca0-0000-7000-8000-000000000001";
const accountId = "01989ca0-0000-7000-8000-000000000101";
const targetAccountId = "01989ca0-0000-7000-8000-000000000102";
const targetBindingId = "01989ca0-0000-7000-8000-000000000103";
const targetStreamId = "01989ca0-0000-7000-8000-000000000104";
const ticketId = "01989ca0-0000-7000-8000-000000000201";
const requestSecret = Buffer.alloc(32, 0x71);
const ticketDigestKey = Buffer.alloc(32, 0x72);
const ticket = Buffer.alloc(32, 0x73).toString("base64url");
const channelKeys: ChannelKeyProvider = {
  async getChannelKeys() {
    return { current: { version: "channel-v1", secret: Buffer.alloc(32, 0x74) } };
  },
};

let database: TestMariaDb;
let redisContainer: StartedTestContainer;
let redis: IoredisStore;

class FastifyHttpTransport implements ReferenceHttpTransport {
  readonly actionBodies: Buffer[] = [];
  readonly actionNonces: string[] = [];
  #lostActionResponses = 0;

  constructor(private readonly app: Awaited<ReturnType<typeof buildApp>>) {}

  async request(request: ReferenceHttpRequest): Promise<ReferenceHttpResponse> {
    const response = await this.app.inject({
      method: request.method as "GET" | "POST",
      url: request.target,
      headers: { ...request.headers, ...(request.method === "GET" ? { "x-forwarded-proto": "https" } : {}) },
      ...(request.method === "GET" ? {} : { payload: request.body }),
    });
    if (request.target === "/internal/skymp/v1/actions") {
      this.actionBodies.push(Buffer.from(request.body));
      this.actionNonces.push(request.headers["x-kov-nonce"]!);
      if (this.#lostActionResponses < 2) {
        this.#lostActionResponses += 1;
        expect(response.statusCode).toBe(200);
        throw new Error("synthetic_response_lost_after_commit");
      }
    }
    return { statusCode: response.statusCode, body: Buffer.from(response.rawPayload) };
  }
}

class ReplayBackedEventTransport implements ReferenceEventTransport {
  readonly connections: Array<{
    onFrame(frame: string | Uint8Array): void | Promise<void>;
    sent: string[];
    closed: boolean;
  }> = [];

  constructor(private readonly onSend?: (frame: string) => void | Promise<void>) {}

  async connect(input: {
    target: string;
    headers: Readonly<Record<string, string>>;
    onFrame(frame: string | Uint8Array): void | Promise<void>;
  }): Promise<ReferenceEventConnection> {
    expect(input.target).toBe("/internal/skymp/v1/events/socket");
    expect(input.headers["x-kov-server-id"]).toBe(serverId);
    expect(input.headers.authorization).toMatch(/^BridgeChannel [A-Za-z0-9_-]{43}$/u);
    const retained = { onFrame: input.onFrame, sent: [] as string[], closed: false };
    this.connections.push(retained);
    return {
      send: async (frame) => {
        retained.sent.push(frame);
        await this.onSend?.(frame);
      },
      close: async () => { retained.closed = true; },
    };
  }

  async deliver(connection: number, event: AuthoritativeEvent): Promise<void> {
    await this.connections[connection]!.onFrame(JSON.stringify({ type: "event", version: 1, event }));
  }
}

class MySqlAdapterSequenceStore implements DurableSequenceStore<PoolConnection> {
  constructor(private readonly pool: Pool) {}

  async load(streamId: string): Promise<DurableStreamPosition | undefined> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT last_sequence, last_identity_sha256 FROM reference_adapter_cursors WHERE stream_id = ?",
      [uuidToBuffer(streamId)],
    );
    const row = rows[0];
    return row ? {
      sequence: String(row.last_sequence),
      ...(row.last_identity_sha256
        ? { identitySha256: Buffer.from(row.last_identity_sha256 as Uint8Array).toString("hex") }
        : {}),
    } : undefined;
  }

  async transact<TResult>(
    streamId: string,
    operation: (
      transaction: PoolConnection,
      currentPosition: DurableStreamPosition,
    ) => Promise<{ result: TResult; appliedPosition?: DurableStreamPosition }>,
  ): Promise<TResult> {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        "INSERT IGNORE INTO reference_adapter_cursors (stream_id, last_sequence) VALUES (?, 0)",
        [uuidToBuffer(streamId)],
      );
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT last_sequence, last_identity_sha256 FROM reference_adapter_cursors WHERE stream_id = ? FOR UPDATE",
        [uuidToBuffer(streamId)],
      );
      const row = rows[0]!;
      const outcome = await operation(connection, {
        sequence: String(row.last_sequence),
        ...(row.last_identity_sha256
          ? { identitySha256: Buffer.from(row.last_identity_sha256 as Uint8Array).toString("hex") }
          : {}),
      });
      if (outcome.appliedPosition !== undefined) {
        await connection.execute(
          "UPDATE reference_adapter_cursors SET last_sequence = ?, last_identity_sha256 = UNHEX(?) WHERE stream_id = ?",
          [outcome.appliedPosition.sequence, outcome.appliedPosition.identitySha256, uuidToBuffer(streamId)],
        );
      }
      await connection.commit();
      return outcome.result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}

class MySqlPendingActionStore implements PendingActionStore {
  constructor(private readonly pool: Pool) {}

  async save(record: PendingActionRecord): Promise<void> {
    await this.pool.execute(
      `INSERT INTO reference_adapter_pending_actions
         (handle_id, binding_id, correlation_id, exact_body)
       VALUES (?, ?, ?, ?)`,
      [uuidToBuffer(record.handle), uuidToBuffer(record.bindingId),
        uuidToBuffer(record.correlationId), Buffer.from(record.exactBody)],
    );
  }

  async load(handle: string): Promise<PendingActionRecord | undefined> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT LOWER(CONCAT(
          HEX(SUBSTR(handle_id, 1, 4)), '-', HEX(SUBSTR(handle_id, 5, 2)), '-',
          HEX(SUBSTR(handle_id, 7, 2)), '-', HEX(SUBSTR(handle_id, 9, 2)), '-',
          HEX(SUBSTR(handle_id, 11, 6)))) AS handle,
        LOWER(CONCAT(
          HEX(SUBSTR(binding_id, 1, 4)), '-', HEX(SUBSTR(binding_id, 5, 2)), '-',
          HEX(SUBSTR(binding_id, 7, 2)), '-', HEX(SUBSTR(binding_id, 9, 2)), '-',
          HEX(SUBSTR(binding_id, 11, 6)))) AS binding_id,
        LOWER(CONCAT(
          HEX(SUBSTR(correlation_id, 1, 4)), '-', HEX(SUBSTR(correlation_id, 5, 2)), '-',
          HEX(SUBSTR(correlation_id, 7, 2)), '-', HEX(SUBSTR(correlation_id, 9, 2)), '-',
          HEX(SUBSTR(correlation_id, 11, 6)))) AS correlation_id,
        exact_body
       FROM reference_adapter_pending_actions WHERE handle_id = ?`,
      [uuidToBuffer(handle)],
    );
    const row = rows[0];
    return row ? {
      handle: String(row.handle),
      bindingId: String(row.binding_id),
      correlationId: String(row.correlation_id),
      exactBody: Buffer.from(row.exact_body as Uint8Array),
    } : undefined;
  }

  async delete(handle: string): Promise<void> {
    await this.pool.execute(
      "DELETE FROM reference_adapter_pending_actions WHERE handle_id = ?",
      [uuidToBuffer(handle)],
    );
  }
}

async function seedAuthority(): Promise<void> {
  await database.pool.execute(
    `INSERT INTO skymp_servers (
       id, environment, status, public_name, current_key_version, next_key_version,
       capabilities, created_at, updated_at
     ) VALUES (?, 'test', 'active', 'Task Nine Synthetic', 'v1', NULL,
       '{"version":1,"allowed":["admission","actions","economy.transfer","events"]}', ?, ?)`,
    [uuidToBuffer(serverId), now, now],
  );
  await database.pool.execute(
    `CREATE TABLE reference_adapter_pending_actions (
       handle_id BINARY(16) NOT NULL PRIMARY KEY,
       binding_id BINARY(16) NOT NULL,
       correlation_id BINARY(16) NOT NULL,
       exact_body BLOB NOT NULL
     )`,
  );
  await database.pool.execute(
    `INSERT INTO accounts (
       id, email_display, email_normalized, character_name_display, character_name_normalized,
       password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
       whitelist_state, version, auth_version, created_at, updated_at
     ) VALUES (?, 'task9@example.test', 'task9@example.test', 'Task Nine Hero', 'task nine hero',
       '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(accountId), now, now, now, now],
  );
  await database.pool.execute(
    `INSERT INTO accounts (
       id, email_display, email_normalized, character_name_display, character_name_normalized,
       password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
       whitelist_state, version, auth_version, created_at, updated_at
     ) VALUES (?, 'task9-target@example.test', 'task9-target@example.test', 'Task Nine Target', 'task nine target',
       '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(targetAccountId), now, now, now, now],
  );
  await database.pool.execute(
    `INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at)
     VALUES (?, 500, 1, ?, ?), (?, 0, 1, ?, ?)`,
    [uuidToBuffer(accountId), now, now, uuidToBuffer(targetAccountId), now, now],
  );
  await database.pool.execute(
    `INSERT INTO character_event_streams
       (id, character_id, stream_kind, next_sequence, created_at, updated_at)
     VALUES (?, ?, 'character', 1, ?, ?)`,
    [uuidToBuffer(targetStreamId), uuidToBuffer(targetAccountId), now, now],
  );
  await database.pool.execute(
    `INSERT INTO game_connections (
       id, server_id, account_id, character_id, game_ticket_id, actor_reference,
       state, version, created_at, expires_at, closed_at
     ) VALUES (?, ?, ?, ?, NULL, 'actor:task-nine-target', 'active', 1, ?, ?, NULL)`,
    [uuidToBuffer(targetBindingId), uuidToBuffer(serverId), uuidToBuffer(targetAccountId),
      uuidToBuffer(targetAccountId), now, new Date(now.getTime() + 50_000)],
  );
  const ticketDigest = createHmac("sha256", ticketDigestKey)
    .update("veloria:game-ticket:v1\0", "utf8").update(ticket, "utf8").digest();
  await database.pool.execute(
    `INSERT INTO game_tickets (
       id, ticket_digest, account_id, auth_version, purpose, audience, environment,
       expires_at, consumed_at, created_at
     ) VALUES (?, ?, ?, 1, 'admission', 'skymp:test:veloria-one', 'test', ?, NULL, ?)`,
    [uuidToBuffer(ticketId), ticketDigest, uuidToBuffer(accountId), new Date(now.getTime() + 50_000), new Date(now.getTime() - 10_000)],
  );
  await database.pool.execute(
    `CREATE TABLE reference_adapter_cursors (
       stream_id BINARY(16) NOT NULL PRIMARY KEY,
       last_sequence BIGINT UNSIGNED NOT NULL,
       last_identity_sha256 BINARY(32) NULL
     )`,
  );
  await database.pool.execute(
    `CREATE TABLE reference_adapter_aggregate (
       character_id BINARY(16) NOT NULL PRIMARY KEY,
       mutations BIGINT UNSIGNED NOT NULL DEFAULT 0
     )`,
  );
  await database.pool.execute(
    "INSERT INTO reference_adapter_aggregate (character_id, mutations) VALUES (?, 0)",
    [uuidToBuffer(accountId)],
  );
}

beforeAll(async () => {
  database = await startMariaDb();
  redisContainer = await new GenericContainer("redis:7.4-alpine")
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/u))
    .start();
  const redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  const connectedRedis = new Redis(redisUrl, {
    enableOfflineQueue: false,
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  await connectedRedis.connect();
  redis = new IoredisStore(redisUrl, () => connectedRedis);
  await runMigrations(database.pool);
  await seedAuthority();
}, 180_000);

afterAll(async () => {
  await redis?.close().catch(() => {});
  await redisContainer?.stop();
  await database?.stop();
});

describe("reference adapter against disposable authority services", () => {
  it("survives response loss and reconnect without duplicate aggregate mutation", async () => {
    expect(await redis.ping()).toBe(true);
    const servers = new MySqlSkyMpServerMetadataProvider(database.pool);
    const serverKeys: ServerKeyProvider = {
      async getServerKeys(requestedServerId) {
        return requestedServerId === serverId
          ? { serverId, current: { version: "v1", secret: requestSecret } }
          : null;
      },
    };
    const clock = { now: () => new Date(now) };
    const random = { bytes: (length: number) => randomBytes(length), uuidV7 };
    const credentials = new BridgeChannelCredentialService({
      repository: new MySqlChannelCredentialRepository(database.pool), servers, clock, random,
    });
    const replay = new ReplayService(new MySqlReplayRepository(database.pool));
    const registry = createAuthoritativeActionRegistry({ pool: database.pool, clock, random, channelKeys });
    const actionService = new MySqlSkyMpActionService({
      pool: database.pool,
      redis,
      rateLimitStore: redis,
      clock,
      random,
      channelKeys,
      registry,
    });
    const app = await buildApp({
      mode: "test",
      dependencies: { redis, clock, random },
      skyMpAuthentication: { serverKeys, servers },
      authoritativeSkyMpAdmission: {
        databasePool: database.pool,
        ticketDigestKey,
        audience: "skymp:test:veloria-one",
      },
      skyMpActions: actionService,
      skyMpEventChannels: {
        issue: credentials,
        credentials,
        acknowledgements: new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool)),
        replay,
      },
    });
    const http = new FastifyHttpTransport(app);
    const events = new ReplayBackedEventTransport(async (frame) => {
      const parsed = JSON.parse(frame) as { type?: unknown; streamId?: unknown; sequence?: unknown };
      if (parsed.type !== "ack" || typeof parsed.streamId !== "string" || typeof parsed.sequence !== "string") return;
      await withTransaction(database.pool, async (connection) => await acknowledgeEventSequence(
        connection, serverId, parsed.streamId as string, BigInt(parsed.sequence as string), now,
      ));
    });
    const pendingActions = new MySqlPendingActionStore(database.pool);
    const adapter = createReferenceSkyMpAdapter<PoolConnection>({
      serverId,
      keyVersion: "v1",
      requestSecret,
      channelKeys,
      http,
      events,
      durableStore: new MySqlAdapterSequenceStore(database.pool),
      pendingActions,
      clock,
      random: { nonce: () => randomBytes(24).toString("base64url"), uuidV7 },
    });

    try {
      const binding = await adapter.admit(ticket, "actor:task-nine");
      const prepared = await adapter.prepare(binding.bindingId, {
        actionType: "bridge.observation.v1",
        actionVersion: 1,
        targets: [{ type: "world", reference: "world:task-nine" }],
        worldInstance: "world:task-nine",
        observedAt: now.toISOString(),
        intent: { observationKind: "presence" },
      });
      await expect(adapter.submit(binding.bindingId, prepared))
        .rejects.toThrow("synthetic_response_lost_after_commit");
      const action = await adapter.submit(binding.bindingId, prepared);
      expect(action).toMatchObject({ code: "accepted", result: { observed: true, aggregateVersion: "1" } });
      expect(http.actionBodies).toHaveLength(3);
      expect(http.actionBodies[1]).toEqual(http.actionBodies[0]);
      expect(http.actionBodies[2]).toEqual(http.actionBodies[0]);
      expect(http.actionNonces[1]).not.toBe(http.actionNonces[0]);
      expect(new Set(http.actionNonces).size).toBe(3);

      const authoritative = await replay.loadPage({
        serverId,
        streamId: binding.eventStreamId,
        expectedSequence: "1",
        limit: 100,
      });
      expect(authoritative).toHaveLength(1);
      const crashingHandler = {
        async applyEvent(_event: AuthoritativeEvent, transaction: PoolConnection) {
          await transaction.execute(
            "UPDATE reference_adapter_aggregate SET mutations = mutations + 1 WHERE character_id = ?",
            [uuidToBuffer(accountId)],
          );
          throw new Error("synthetic_crash_before_cursor_commit");
        },
        async applySnapshot() { throw new Error("unexpected_snapshot"); },
      };
      await adapter.connectEvents(binding, crashingHandler);
      await events.deliver(0, authoritative[0]!);
      expect(events.connections[0]!.closed).toBe(true);
      const handler = {
        async applyEvent(_event: AuthoritativeEvent, transaction: PoolConnection) {
          await transaction.execute(
            "UPDATE reference_adapter_aggregate SET mutations = mutations + 1 WHERE character_id = ?",
            [uuidToBuffer(accountId)],
          );
        },
        async applySnapshot() { throw new Error("unexpected_snapshot"); },
      };
      await adapter.connectEvents(binding, handler);
      await events.deliver(1, authoritative[0]!);
      await adapter.connectEvents(binding, handler);
      await events.deliver(2, authoritative[0]!);

      const [state] = await database.pool.execute<RowDataPacket[]>(
        `SELECT aggregate.mutations, adapter_cursor.last_sequence,
           LOWER(HEX(adapter_cursor.last_identity_sha256)) AS last_identity_sha256, ticket.consumed_at,
           binding.state AS binding_state,
           (SELECT COUNT(*) FROM action_requests) AS actions,
           (SELECT COUNT(*) FROM outbox_events) AS events,
           (SELECT COUNT(*) FROM reference_adapter_pending_actions) AS pending_actions
         FROM reference_adapter_aggregate aggregate
         JOIN reference_adapter_cursors adapter_cursor ON adapter_cursor.stream_id = ?
         JOIN game_tickets ticket ON ticket.id = ?
         JOIN game_connections binding ON binding.id = ?
         WHERE aggregate.character_id = ?`,
        [uuidToBuffer(binding.eventStreamId), uuidToBuffer(ticketId), uuidToBuffer(binding.bindingId), uuidToBuffer(accountId)],
      );
      expect(state[0]).toMatchObject({
        mutations: "1",
        last_sequence: "1",
        last_identity_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        consumed_at: now,
        binding_state: "active",
        actions: "1",
        events: "1",
        pending_actions: "0",
      });

      await withTransaction(database.pool, async (connection) => {
        for (let sequence = 2; sequence <= 105; sequence += 1) {
          await appendEvent(connection, {
            streamId: binding.eventStreamId,
            eventType: "bridge.observation.accepted.v1",
            correlationId: uuidV7(),
            payload: {
              version: 1,
              actionType: "bridge.observation.v1",
              bindingId: binding.bindingId,
              characterId: binding.character.id,
              observationKind: "presence",
            },
          }, { clock, random, channelKeys });
        }
      });
      await events.connections[2]!.onFrame(JSON.stringify({ type: "error", version: 1, code: "replay_gap" }));
      const firstReplayPage = await replay.loadPage({
        serverId, streamId: binding.eventStreamId, expectedSequence: "2", limit: 100,
      });
      expect(firstReplayPage).toHaveLength(100);
      for (const event of firstReplayPage) await events.deliver(2, event);
      const remainder = await replay.loadPage({
        serverId, streamId: binding.eventStreamId, expectedSequence: "102", limit: 100,
      });
      expect(remainder).toHaveLength(4);
      for (const event of remainder) await events.deliver(2, event);
      const replayRequests = events.connections[2]!.sent
        .map((frame) => JSON.parse(frame) as { type: string; expectedSequence?: string })
        .filter((frame) => frame.type === "replay_request");
      expect(replayRequests).toEqual([
        { type: "replay_request", version: 1, streamId: binding.eventStreamId, expectedSequence: "2" },
        { type: "replay_request", version: 1, streamId: binding.eventStreamId, expectedSequence: "102" },
      ]);
      const [pagedState] = await database.pool.execute<RowDataPacket[]>(
        `SELECT aggregate.mutations, adapter_cursor.last_sequence,
           LOWER(HEX(adapter_cursor.last_identity_sha256)) AS last_identity_sha256
         FROM reference_adapter_aggregate aggregate
         JOIN reference_adapter_cursors adapter_cursor ON adapter_cursor.stream_id = ?
         WHERE aggregate.character_id = ?`,
        [uuidToBuffer(binding.eventStreamId), uuidToBuffer(accountId)],
      );
      expect(pagedState).toEqual([{
        mutations: "105",
        last_sequence: "105",
        last_identity_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      }]);

      const economy = adapter.economy(binding);
      expect(() => adapter.economy({ ...binding })).toThrow("binding_not_found");
      const economyPrepared = await economy.createTransfer({
        targetActorReference: "actor:task-nine-target",
        worldInstance: "world:task-nine",
        amountMinor: "100",
      });
      const economyResult = await economy.submitTransfer(economyPrepared);
      expect(economyResult).toMatchObject({
        code: "accepted",
        actionType: "economy.transfer.v1",
        result: { amountMinor: "100", balanceMinor: "400", walletVersion: "2" },
      });
      expect(adapter.walletState(binding.bindingId)).toEqual({
        characterId: accountId, balanceMinor: "400", walletVersion: "2",
      });
      const economyEnvelope = JSON.parse(http.actionBodies.at(-1)!.toString("utf8")) as Record<string, unknown>;
      expect(economyEnvelope).toMatchObject({
        bindingId: binding.bindingId,
        actionType: "economy.transfer.v1",
        targets: [{ type: "actor", reference: "actor:task-nine-target" }],
        observation: {
          actorReference: "actor:task-nine",
          worldInstance: "world:task-nine",
          observedAt: now.toISOString(),
        },
        intent: { amountMinor: "100" },
      });
      for (const forbidden of ["sourceCharacterId", "targetCharacterId", "balanceMinor"]) {
        expect(JSON.stringify(economyEnvelope)).not.toContain(forbidden);
      }
      await expect(economy.createTransfer({
        targetActorReference: "actor:task-nine-target",
        worldInstance: "world:task-nine",
        amountMinor: "1",
        sourceCharacterId: accountId,
      } as unknown as { targetActorReference: string; worldInstance: string; amountMinor: string }))
        .rejects.toThrow("action_invalid");

      const insufficient = await economy.submitTransfer(await economy.createTransfer({
        targetActorReference: "actor:task-nine-target",
        worldInstance: "world:task-nine",
        amountMinor: "401",
      }));
      expect(insufficient.code).toBe("insufficient_funds");
      if (insufficient.code !== "insufficient_funds") throw new Error("economy_rejection_expected");
      const insufficientAmount: string = insufficient.result.amountMinor;
      expect(insufficientAmount).toBe("401");
      // @ts-expect-error Durable economy rejections never disclose a balance.
      void insufficient.result.balanceMinor;

      await database.pool.execute(
        "UPDATE character_wallets SET balance_minor = 9223372036854775807 WHERE character_id = ?",
        [uuidToBuffer(targetAccountId)],
      );
      const limitExceeded = await economy.submitTransfer(await economy.createTransfer({
        targetActorReference: "actor:task-nine-target",
        worldInstance: "world:task-nine",
        amountMinor: "1",
      }));
      expect(limitExceeded.code).toBe("balance_limit_exceeded");
      if (limitExceeded.code !== "balance_limit_exceeded") throw new Error("economy_rejection_expected");
      const limitedAmount: string = limitExceeded.result.amountMinor;
      expect(limitedAmount).toBe("1");
      // @ts-expect-error Durable economy rejections never disclose a wallet version.
      void limitExceeded.result.walletVersion;
      const [economyState] = await database.pool.execute<RowDataPacket[]>(
        `SELECT
           (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS source_balance,
           (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS target_balance,
           (SELECT COUNT(*) FROM economy_transactions) AS transfers,
           (SELECT COUNT(*) FROM economy_ledger_entries) AS ledger_entries`,
        [uuidToBuffer(accountId), uuidToBuffer(targetAccountId)],
      );
      expect(economyState).toEqual([{
        source_balance: "400", target_balance: "9223372036854775807", transfers: "1", ledger_entries: "2",
      }]);

      const [sourceEconomyEvent] = await replay.loadPage({
        serverId, streamId: binding.eventStreamId, expectedSequence: "106", limit: 100,
      });
      expect(sourceEconomyEvent?.eventType).toBe("economy.transfer.committed.v1");
      await events.deliver(2, sourceEconomyEvent!);
      expect(adapter.walletState(binding.bindingId)).toEqual({
        characterId: accountId, balanceMinor: "400", walletVersion: "2",
      });

      await adapter.close(binding.bindingId);
      const [closed] = await database.pool.execute<RowDataPacket[]>(
        "SELECT state FROM game_connections WHERE id = ?",
        [uuidToBuffer(binding.bindingId)],
      );
      expect(closed).toEqual([{ state: "closed" }]);
    } finally {
      await app.close();
    }
  }, 180_000);
});
