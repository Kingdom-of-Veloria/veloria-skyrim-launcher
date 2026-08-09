import { createHash, createHmac, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { AddressInfo } from "node:net";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { Redis } from "ioredis";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { v7 as uuidV7 } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildApp,
  createAuthoritativeActionRegistry,
  createAuthoritativeSnapshotProvider,
  createAuthoritativeWorldCellService,
} from "../../../src/app.js";
import { MySqlSkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import { AcknowledgementService, MySqlAcknowledgementRepository } from "../../../src/bridge/events/acknowledge.js";
import { appendEvent } from "../../../src/bridge/events/append-event.js";
import type { AuthoritativeEvent } from "../../../src/bridge/events/event-contract.js";
import type { ChannelKeyProvider } from "../../../src/bridge/events/event-mac.js";
import { MySqlReplayRepository, ReplayService } from "../../../src/bridge/events/replay.js";
import { MySqlSkyMpServerMetadataProvider } from "../../../src/bridge/repositories/servers.js";
import { BridgeChannelCredentialService, MySqlChannelCredentialRepository } from "../../../src/bridge/security/channel-credentials.js";
import type { ServerKeyProvider } from "../../../src/bridge/security/server-keys.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { withTransaction } from "../../../src/db/transaction.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import {
  createReferenceSkyMpAdapter,
  ReferenceHttpSigner,
  WorldCellClient,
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

const serverId = "019b5000-0000-7000-8000-000000000001";
const sourceId = "019b5000-0000-7000-8000-000000000002";
const targetId = "019b5000-0000-7000-8000-000000000003";
const targetBindingId = "019b5000-0000-7000-8000-000000000004";
const targetStreamId = "019b5000-0000-7000-8000-000000000005";
const ticketId = "019b5000-0000-7000-8000-000000000006";
const itemId = "019b5000-0000-7000-8000-000000000007";
const stackId = "019b5000-0000-7000-8000-000000000008";
const zoneId = "019b5000-0000-7000-8000-000000000009";
const cellId = "019b5000-0000-7000-8000-000000000010";
const objectId = "019b5000-0000-7000-8000-000000000011";
const requestSecret = Buffer.alloc(32, 0x51);
const ticketDigestKey = Buffer.alloc(32, 0x52);
const ticket = Buffer.alloc(32, 0x53).toString("base64url");
const clock = { now: () => new Date() };
const random = { bytes: (length: number) => randomBytes(length), uuidV7 };
const channelKeys: ChannelKeyProvider = {
  async getChannelKeys() { return { current: { version: "closed-alpha-v1", secret: Buffer.alloc(32, 0x54) } }; },
};

let database: TestMariaDb;
let redisContainer: StartedTestContainer;
let redis: IoredisStore;

class InjectedHttp implements ReferenceHttpTransport {
  loseNextActionResponse = false;
  constructor(private readonly app: Awaited<ReturnType<typeof buildApp>>) {}
  async request(request: ReferenceHttpRequest): Promise<ReferenceHttpResponse> {
    const response = await this.app.inject({
      method: request.method as "GET" | "POST",
      url: request.target,
      headers: { ...request.headers, ...(request.method === "GET" ? { "x-forwarded-proto": "https" } : {}) },
      ...(request.method === "GET" ? {} : { payload: request.body }),
    });
    if (this.loseNextActionResponse && request.target === "/internal/skymp/v1/actions") {
      this.loseNextActionResponse = false;
      expect(response.statusCode).toBe(200);
      throw new Error("synthetic_response_lost_after_commit");
    }
    return { statusCode: response.statusCode, body: Buffer.from(response.rawPayload) };
  }
}

const require = createRequire(import.meta.url);
const websocketModule = require.resolve("ws", { paths: [dirname(require.resolve("@fastify/websocket"))] });
const WebSocketClient = require(websocketModule) as new (address: string, options: { headers: Record<string, string> }) => {
  once(event: string, listener: (...args: any[]) => void): void;
  on(event: string, listener: (...args: any[]) => void): void;
  send(frame: string): void;
  close(code?: number, reason?: string): void;
};

class RealWebSocketTransport implements ReferenceEventTransport {
  connections = 0;
  readonly frames: string[] = [];
  constructor(private readonly port: number) {}
  async connect(input: { target: string; headers: Readonly<Record<string, string>>; onFrame(frame: string | Uint8Array): void | Promise<void> }): Promise<ReferenceEventConnection> {
    const socket = new WebSocketClient(`ws://127.0.0.1:${this.port}${input.target}`, { headers: { ...input.headers } });
    socket.on("message", (frame: Buffer) => { this.frames.push(frame.toString()); void input.onFrame(frame); });
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    this.connections += 1;
    return {
      send: async (frame) => { socket.send(frame); },
      close: async (code, reason) => { socket.close(code, reason); },
    };
  }
}

class MariaDbSequenceStore implements DurableSequenceStore<PoolConnection> {
  async load(streamId: string): Promise<DurableStreamPosition | undefined> {
    const [rows] = await database.pool.execute<RowDataPacket[]>(
      "SELECT last_sequence, last_identity_sha256 FROM closed_alpha_adapter_cursors WHERE stream_id = ?", [uuidToBuffer(streamId)],
    );
    const row = rows[0];
    return row ? { sequence: String(row.last_sequence), ...(row.last_identity_sha256 ? { identitySha256: Buffer.from(row.last_identity_sha256 as Uint8Array).toString("hex") } : {}) } : undefined;
  }
  async transact<TResult>(streamId: string, operation: (transaction: PoolConnection, currentPosition: DurableStreamPosition) => Promise<{ result: TResult; appliedPosition?: DurableStreamPosition }>): Promise<TResult> {
    const connection = await database.pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute("INSERT IGNORE INTO closed_alpha_adapter_cursors (stream_id, last_sequence) VALUES (?, 0)", [uuidToBuffer(streamId)]);
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT last_sequence, last_identity_sha256 FROM closed_alpha_adapter_cursors WHERE stream_id = ? FOR UPDATE", [uuidToBuffer(streamId)]);
      const row = rows[0]!;
      const outcome = await operation(connection, { sequence: String(row.last_sequence), ...(row.last_identity_sha256 ? { identitySha256: Buffer.from(row.last_identity_sha256 as Uint8Array).toString("hex") } : {}) });
      if (outcome.appliedPosition) await connection.execute(
        "UPDATE closed_alpha_adapter_cursors SET last_sequence = ?, last_identity_sha256 = UNHEX(?) WHERE stream_id = ?",
        [outcome.appliedPosition.sequence, outcome.appliedPosition.identitySha256, uuidToBuffer(streamId)],
      );
      await connection.commit();
      return outcome.result;
    } catch (error) { await connection.rollback(); throw error; } finally { connection.release(); }
  }
}

class MemoryPendingActions implements PendingActionStore {
  readonly values = new Map<string, PendingActionRecord>();
  async save(record: PendingActionRecord) { this.values.set(record.handle, { ...record, exactBody: Buffer.from(record.exactBody) }); }
  async load(handle: string) { return this.values.get(handle); }
  async delete(handle: string) { this.values.delete(handle); }
}

beforeAll(async () => {
  database = await startMariaDb();
  redisContainer = await new GenericContainer("redis:7.4-alpine").withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/u)).start();
  const client = new Redis(`redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`, { enableOfflineQueue: false, lazyConnect: true, maxRetriesPerRequest: 1 });
  await client.connect();
  redis = new IoredisStore("closed-alpha", () => client);
  await runMigrations(database.pool);
  await seedAuthority();
}, 180_000);

afterAll(async () => { await redis?.close().catch(() => {}); await redisContainer?.stop(); await database?.stop(); });

describe("closed-alpha vertical slice", () => {
  it("reconciles admission, actions, real signed WebSocket ACK/reconnect, snapshot recovery, inventory, economy, and world cells exactly once", async () => {
    const servers = new MySqlSkyMpServerMetadataProvider(database.pool);
    const serverKeys: ServerKeyProvider = { async getServerKeys(id) { return id === serverId ? { serverId, current: { version: "v1", secret: requestSecret } } : null; } };
    const credentials = new BridgeChannelCredentialService({ repository: new MySqlChannelCredentialRepository(database.pool), servers, clock, random });
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));
    const replay = new ReplayService(new MySqlReplayRepository(database.pool));
    const actionService = new MySqlSkyMpActionService({
      pool: database.pool, redis, rateLimitStore: redis, clock, random, channelKeys,
      registry: createAuthoritativeActionRegistry({ pool: database.pool, clock, random, channelKeys }),
    });
    const app = await buildApp({
      mode: "test", dependencies: { redis, clock, random }, skyMpAuthentication: { serverKeys, servers },
      authoritativeSkyMpAdmission: { databasePool: database.pool, ticketDigestKey, audience: "skymp:test:veloria-one" },
      skyMpActions: actionService,
      skyMpWorldCells: createAuthoritativeWorldCellService({ pool: database.pool, random }),
      skyMpEventChannels: {
        issue: credentials, credentials, acknowledgements, replay,
        snapshots: createAuthoritativeSnapshotProvider({ pool: database.pool, clock, random, channelKeys }),
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const http = new InjectedHttp(app);
    const socketTransport = new RealWebSocketTransport(port);
    const adapter = createReferenceSkyMpAdapter<PoolConnection>({
      serverId, keyVersion: "v1", requestSecret, channelKeys, http, events: socketTransport,
      durableStore: new MariaDbSequenceStore(), pendingActions: new MemoryPendingActions(), clock,
      random: { nonce: () => randomBytes(24).toString("base64url"), uuidV7 },
    });
    try {
      const binding = await adapter.admit(ticket, "actor:closed-alpha-source");
      expect(binding.character.id).toBe(sourceId);

      const economy = adapter.economy(binding);
      const transfer = await economy.createTransfer({ targetActorReference: "actor:closed-alpha-target", worldInstance: "world:closed-alpha", amountMinor: "100" });
      http.loseNextActionResponse = true;
      expect((await economy.submitTransfer(transfer)).code).toBe("accepted");

      const inventory = adapter.inventory(binding);
      const drop = await inventory.prepareDrop({ stackId, worldInstance: "world:closed-alpha", quantity: "2" });
      http.loseNextActionResponse = true;
      const dropped = await inventory.submitDrop(drop);
      expect(dropped.code).toBe("accepted");
      const dropId = (dropped as { result: { dropId: string } }).result.dropId;
      const claimed = await inventory.submitClaimDrop(await inventory.prepareClaimDrop({ dropId, worldInstance: "world:closed-alpha" }));
      expect(claimed.code).toBe("accepted");

      const signer = new ReferenceHttpSigner({ serverId, keyVersion: "v1", secret: requestSecret, clock, random: { nonce: () => randomBytes(24).toString("base64url"), uuidV7 } });
      let worldSnapshotRevision = "unset"; let objectVersion = "unset";
      const world = new WorldCellClient({ signer, random: { uuidV7 }, transport: (request) => http.request(request),
        applySnapshot: async (snapshot) => { worldSnapshotRevision = snapshot.cellRevision; },
        applyObjectState: async (mutation) => { objectVersion = mutation.objectVersion; },
      });
      const lease = await world.acquireLease({ zoneKey: "zone:closed-alpha", cellKey: "cell:closed-alpha" });
      if (lease.outcome !== "accepted" || lease.commandType !== "world-cell.acquire-lease.v1") throw new Error("lease_expected");
      const mutation = await world.mutateObjectState({ cellId, leaseId: lease.leaseId, fencingToken: lease.fencingToken, objectDefinitionId: objectId, expectedObjectVersion: "1", targetStateKey: "open" });
      expect(mutation.outcome).toBe("accepted");
      expect(worldSnapshotRevision).toBe("0");
      expect(objectVersion).toBe("2");

      // The target participated in the economy transaction but is not part of this
      // binding-scoped adapter's event channel.
      await database.pool.execute("UPDATE game_connections SET state = 'closed', closed_at = UTC_TIMESTAMP(6) WHERE id = ?", [uuidToBuffer(targetBindingId)]);

      const [beforeDelivery] = await database.pool.execute<RowDataPacket[]>("SELECT callbacks, snapshots FROM closed_alpha_adapter_state WHERE character_id = ?", [uuidToBuffer(sourceId)]);
      expect(beforeDelivery).toEqual([{ callbacks: "0", snapshots: "0" }]);
      const handler = {
        async applyEvent(_event: AuthoritativeEvent, transaction: PoolConnection) { await transaction.execute("UPDATE closed_alpha_adapter_state SET callbacks = callbacks + 1 WHERE character_id = ?", [uuidToBuffer(sourceId)]); },
        async applySnapshot(_snapshot: unknown, transaction: PoolConnection) { await transaction.execute("UPDATE closed_alpha_adapter_state SET snapshots = snapshots + 1 WHERE character_id = ?", [uuidToBuffer(sourceId)]); },
      };
      const firstChannel = await adapter.connectEvents(binding, handler);
      const deliveredThrough = await waitForReconciledCursor(binding.eventStreamId);
      await firstChannel.close();

      let removedSequence = 0n;
      await withTransaction(database.pool, async (connection) => {
        for (let index = 0; index < 2; index += 1) {
          const event = await appendEvent(connection, {
            streamId: binding.eventStreamId, eventType: "bridge.observation.accepted.v1", correlationId: uuidV7(),
            payload: { version: 1, actionType: "bridge.observation.v1", bindingId: binding.bindingId, characterId: sourceId, observationKind: "presence" },
          }, { clock, random, channelKeys });
          if (index === 0) removedSequence = BigInt(event.sequence);
        }
      });
      await database.pool.execute("DELETE FROM outbox_events WHERE stream_id = ? AND sequence_number = ?", [uuidToBuffer(binding.eventStreamId), removedSequence.toString()]);
      const recoveredChannel = await adapter.connectEvents(binding, handler);
      const recoveredThrough = await waitForSnapshot(binding.eventStreamId, deliveredThrough + 2n);
      await recoveredChannel.close();
      const finalChannel = await adapter.connectEvents(binding, handler);
      await waitForReconciledCursor(binding.eventStreamId, recoveredThrough);
      await finalChannel.close();

      const [state] = await database.pool.execute<RowDataPacket[]>(
        `SELECT
          (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS source_balance,
          (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS target_balance,
          (SELECT quantity FROM character_inventory_stacks WHERE character_id = ? AND item_definition_id = ?) AS quantity,
          (SELECT version FROM character_inventories WHERE character_id = ?) AS inventory_version,
          (SELECT state FROM world_drops WHERE id = ?) AS drop_state,
          (SELECT object_version FROM world_object_states WHERE object_definition_id = ?) AS object_version,
          (SELECT revision FROM world_cell_states WHERE cell_id = ?) AS cell_revision,
          (SELECT COUNT(*) FROM economy_transactions) AS transfers,
          (SELECT COUNT(*) FROM inventory_mutations) AS inventory_mutations,
          (SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?) AS server_cursor,
          (SELECT last_sequence FROM closed_alpha_adapter_cursors WHERE stream_id = ?) AS adapter_cursor,
          (SELECT COUNT(*) FROM bridge_snapshots WHERE stream_id = ?) AS durable_snapshots,
          callbacks, snapshots
         FROM closed_alpha_adapter_state WHERE character_id = ?`,
        [uuidToBuffer(sourceId), uuidToBuffer(targetId), uuidToBuffer(sourceId), uuidToBuffer(itemId), uuidToBuffer(sourceId),
          uuidToBuffer(dropId), uuidToBuffer(objectId), uuidToBuffer(cellId), uuidToBuffer(serverId), uuidToBuffer(binding.eventStreamId),
          uuidToBuffer(binding.eventStreamId), uuidToBuffer(binding.eventStreamId), uuidToBuffer(sourceId)],
      );
      expect(state[0]).toMatchObject({ source_balance: "400", target_balance: "100", quantity: "10", inventory_version: "3",
        drop_state: "claimed", object_version: "2", cell_revision: "1", transfers: "1", inventory_mutations: "2",
        server_cursor: recoveredThrough.toString(), adapter_cursor: recoveredThrough.toString(), durable_snapshots: "1", snapshots: "1" });
      expect(Number(state[0]?.callbacks)).toBe(Number(deliveredThrough));
      expect(socketTransport.connections).toBe(3);
      expect(socketTransport.frames.some((frame) => frame.includes('"type":"event"'))).toBe(true);
      await adapter.close(binding.bindingId);
    } finally { await app.close(); }
  }, 180_000);
});

async function waitForReconciledCursor(streamId: string, expected?: bigint): Promise<bigint> {
  const deadline = Date.now() + 10_000;
  let last: unknown = null;
  while (Date.now() < deadline) {
    const [rows] = await database.pool.execute<RowDataPacket[]>(
      `SELECT c.last_sequence, a.acknowledged_sequence,
        (SELECT next_sequence - 1 FROM character_event_streams WHERE id = ?) AS latest
       FROM closed_alpha_adapter_cursors c LEFT JOIN event_consumer_cursors a ON a.stream_id = c.stream_id AND a.server_id = ?
       WHERE c.stream_id = ?`, [uuidToBuffer(streamId), uuidToBuffer(serverId), uuidToBuffer(streamId)],
    );
    const row = rows[0];
    last = rows;
    if (row && row.acknowledged_sequence !== null && String(row.last_sequence) === String(row.acknowledged_sequence)
      && (expected === undefined ? String(row.last_sequence) === String(row.latest) : BigInt(String(row.last_sequence)) >= expected)) return BigInt(String(row.last_sequence));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`cursor_not_reconciled:${JSON.stringify(last)}`);
}

async function waitForSnapshot(streamId: string, expected: bigint): Promise<bigint> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [rows] = await database.pool.execute<RowDataPacket[]>(
      "SELECT last_sequence FROM closed_alpha_adapter_cursors WHERE stream_id = ?", [uuidToBuffer(streamId)],
    );
    if (rows[0] && BigInt(String(rows[0].last_sequence)) >= expected) return BigInt(String(rows[0].last_sequence));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("snapshot_not_recovered");
}

async function seedAuthority(): Promise<void> {
  const now = new Date(); const expires = new Date(now.getTime() + 50_000);
  const capabilities = JSON.stringify({ version: 1, allowed: ["admission", "actions", "economy.transfer", "events", "inventory.mutate", "world-drop.claim", "world-cells.lease", "world-cells.mutate"] });
  await database.pool.execute(`INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at)
    VALUES (?, 'test', 'active', 'Closed Alpha', 'v1', ?, ?, ?)`, [uuidToBuffer(serverId), capabilities, now, now]);
  for (const [id, label] of [[sourceId, "source"], [targetId, "target"]] as const) {
    await database.pool.execute(`INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state, version, auth_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(id), `${label}@closed-alpha.test`, `${label}@closed-alpha.test`, `Closed Alpha ${label}`, `closed alpha ${label}`, now, now, now, now]);
    await database.pool.execute("INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, ?, 1, ?, ?)", [uuidToBuffer(id), label === "source" ? 500 : 0, now, now]);
    await database.pool.execute("INSERT INTO character_inventories (character_id, version, created_at, updated_at) VALUES (?, 1, ?, ?)", [uuidToBuffer(id), now, now]);
  }
  await database.pool.execute("INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)", [uuidToBuffer(targetStreamId), uuidToBuffer(targetId), now, now]);
  await database.pool.execute(`INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference, world_instance, state, version, created_at, expires_at, closed_at)
    VALUES (?, ?, ?, ?, NULL, 'actor:closed-alpha-target', 'world:closed-alpha', 'active', 1, ?, ?, NULL)`, [uuidToBuffer(targetBindingId), uuidToBuffer(serverId), uuidToBuffer(targetId), uuidToBuffer(targetId), now, expires]);
  const digest = createHmac("sha256", ticketDigestKey).update("veloria:game-ticket:v1\0", "utf8").update(ticket, "utf8").digest();
  await database.pool.execute(`INSERT INTO game_tickets (id, ticket_digest, account_id, auth_version, purpose, audience, environment, expires_at, consumed_at, created_at)
    VALUES (?, ?, ?, 1, 'admission', 'skymp:test:veloria-one', 'test', ?, NULL, ?)`, [uuidToBuffer(ticketId), digest, uuidToBuffer(sourceId), expires, now]);
  const metadata = "{}";
  await database.pool.execute("INSERT INTO item_definitions (id, form_key, metadata_json, metadata_sha256, created_at, updated_at) VALUES (?, 'item.closed-alpha', ?, ?, ?, ?)", [uuidToBuffer(itemId), metadata, createHash("sha256").update(metadata).digest(), now, now]);
  await database.pool.execute("INSERT INTO character_inventory_stacks (id, character_id, item_definition_id, quantity, created_at, updated_at) VALUES (?, ?, ?, 10, ?, ?)", [uuidToBuffer(stackId), uuidToBuffer(sourceId), uuidToBuffer(itemId), now, now]);
  await database.pool.execute("INSERT INTO world_zones (id, zone_key, definition_version, status, created_at, updated_at) VALUES (?, 'zone:closed-alpha', 1, 'active', ?, ?)", [uuidToBuffer(zoneId), now, now]);
  await database.pool.execute("INSERT INTO world_cells (id, zone_id, cell_key, definition_version, status, created_at, updated_at) VALUES (?, ?, 'cell:closed-alpha', 1, 'active', ?, ?)", [uuidToBuffer(cellId), uuidToBuffer(zoneId), now, now]);
  await database.pool.execute("INSERT INTO world_zone_server_memberships (zone_id, server_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)", [uuidToBuffer(zoneId), uuidToBuffer(serverId), now, now]);
  await database.pool.execute("INSERT INTO world_cell_states (cell_id, revision, created_at, updated_at) VALUES (?, 0, ?, ?)", [uuidToBuffer(cellId), now, now]);
  await database.pool.execute("INSERT INTO world_object_definitions (id, cell_id, object_key, definition_version, status, created_at, updated_at) VALUES (?, ?, 'door', 1, 'active', ?, ?)", [uuidToBuffer(objectId), uuidToBuffer(cellId), now, now]);
  await database.pool.execute("INSERT INTO world_object_allowed_states (object_definition_id, state_key, created_at) VALUES (?, 'closed', ?), (?, 'open', ?)", [uuidToBuffer(objectId), now, uuidToBuffer(objectId), now]);
  await database.pool.execute("INSERT INTO world_object_states (object_definition_id, cell_id, state_key, object_version, created_at, updated_at) VALUES (?, ?, 'closed', 1, ?, ?)", [uuidToBuffer(objectId), uuidToBuffer(cellId), now, now]);
  await database.pool.execute("CREATE TABLE closed_alpha_adapter_cursors (stream_id BINARY(16) PRIMARY KEY, last_sequence BIGINT UNSIGNED NOT NULL, last_identity_sha256 BINARY(32) NULL)");
  await database.pool.execute("CREATE TABLE closed_alpha_adapter_state (character_id BINARY(16) PRIMARY KEY, callbacks BIGINT UNSIGNED NOT NULL, snapshots BIGINT UNSIGNED NOT NULL)");
  await database.pool.execute("INSERT INTO closed_alpha_adapter_state VALUES (?, 0, 0)", [uuidToBuffer(sourceId)]);
}
