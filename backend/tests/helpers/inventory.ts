import { createHash } from "node:crypto";
import type { Pool } from "mysql2/promise";
import { ActionRegistry } from "../../src/bridge/actions/action-registry.js";
import { MySqlSkyMpActionService } from "../../src/bridge/actions/execute-action.js";
import { createInventoryDropRegistration } from "../../src/bridge/actions/inventory-drop.js";
import { createWorldDropClaimRegistration } from "../../src/bridge/actions/world-drop-claim.js";
import { createNoopObservationRegistration } from "../../src/bridge/actions/noop-observation.js";
import type { ActionEnvelopeV1 } from "../../src/bridge/protocol/action-envelope.js";
import type { ActionRateLimitStore } from "../../src/bridge/security/action-rate-limit.js";
import type { AuthenticatedSkyMpServer } from "../../src/bridge/security/hmac.js";
import { uuidToBuffer } from "../../src/db/uuid.js";
import type { RedisStore } from "../../src/redis/redis-store.js";

export const inventoryNow = new Date("2026-08-05T12:00:00.000Z");
export const inventoryChannelKeys = {
  getChannelKeys: async () => ({ current: { version: "inventory-test-v1", secret: Buffer.alloc(32, 0x49) } }),
};

let idCounter = 1_000;
export function inventoryUuid(): string {
  return `019b2000-0000-7000-8000-${String(idCounter++).padStart(12, "0")}`;
}

export interface InventoryActorFixture {
  id: string;
  bindingId: string;
  streamId: string;
  actorReference: string;
}

export interface InventoryFixture {
  serverId: string;
  wrongServerId: string;
  worldInstance: string;
  itemDefinitionId: string;
  stackId: string;
  initialQuantity: bigint;
  source: InventoryActorFixture;
  claimants: InventoryActorFixture[];
}

async function createAccount(pool: Pool, serverId: string, label: string): Promise<InventoryActorFixture> {
  const id = inventoryUuid();
  const bindingId = inventoryUuid();
  const streamId = inventoryUuid();
  const actorReference = `actor:${label}:${id}`;
  const email = `${label}-${id.slice(-6)}@example.test`;
  const characterName = `${label}-${id.slice(-6)}`;
  await pool.execute(
    `INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
      whitelist_state, version, auth_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1,
      'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(id), email, Buffer.from(email), characterName, Buffer.from(characterName.toLowerCase()),
      inventoryNow, inventoryNow, inventoryNow, inventoryNow],
  );
  await pool.execute(
    "INSERT INTO character_inventories (character_id, version, created_at, updated_at) VALUES (?, 1, ?, ?)",
    [uuidToBuffer(id), inventoryNow, inventoryNow],
  );
  await pool.execute(
    "INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)",
    [uuidToBuffer(streamId), uuidToBuffer(id), inventoryNow, inventoryNow],
  );
  await pool.execute(
    `INSERT INTO game_connections (
      id, server_id, account_id, character_id, game_ticket_id, actor_reference,
      state, version, created_at, expires_at, closed_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, ?, NULL)`,
    [uuidToBuffer(bindingId), uuidToBuffer(serverId), uuidToBuffer(id), uuidToBuffer(id), actorReference,
      inventoryNow, new Date("2027-08-05T12:05:00.000Z")],
  );
  return { id, bindingId, streamId, actorReference };
}

export async function createInventoryFixture(pool: Pool, options: {
  initialQuantity?: bigint;
  claimantCount?: number;
} = {}): Promise<InventoryFixture> {
  const serverId = inventoryUuid();
  const wrongServerId = inventoryUuid();
  const capabilities = JSON.stringify({ version: 1, allowed: ["actions", "inventory.mutate", "world-drop.claim"] });
  for (const [id, name] of [[serverId, "Inventory"], [wrongServerId, "Wrong inventory"]] as const) {
    await pool.execute(
      `INSERT INTO skymp_servers (
        id, environment, status, public_name, current_key_version, next_key_version,
        capabilities, created_at, updated_at
      ) VALUES (?, 'test', 'active', ?, 'v1', NULL, ?, ?, ?)`,
      [uuidToBuffer(id), `${name} ${id.slice(-4)}`, capabilities, inventoryNow, inventoryNow],
    );
  }
  const source = await createAccount(pool, serverId, "inventory-source");
  const claimants: InventoryActorFixture[] = [];
  for (let index = 0; index < (options.claimantCount ?? 1); index += 1) {
    claimants.push(await createAccount(pool, serverId, `inventory-claimant-${index}`));
  }
  const worldInstance = "world:test:inventory";
  const actors = [source, ...claimants];
  await pool.execute(
    `UPDATE game_connections SET world_instance = ? WHERE id IN (${actors.map(() => "?").join(",")})`,
    [worldInstance, ...actors.map((actor) => uuidToBuffer(actor.bindingId))],
  );
  const itemDefinitionId = inventoryUuid();
  const stackId = inventoryUuid();
  const metadata = JSON.stringify({ displayName: "Iron Ingot", weight: "1" });
  await pool.execute(
    `INSERT INTO item_definitions (id, form_key, metadata_json, metadata_sha256, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [uuidToBuffer(itemDefinitionId), `item.iron.${itemDefinitionId.slice(-6)}`, metadata,
      createHash("sha256").update(metadata).digest(), inventoryNow, inventoryNow],
  );
  const initialQuantity = options.initialQuantity ?? 10n;
  await pool.execute(
    `INSERT INTO character_inventory_stacks (id, character_id, item_definition_id, quantity, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [uuidToBuffer(stackId), uuidToBuffer(source.id), uuidToBuffer(itemDefinitionId), initialQuantity.toString(), inventoryNow, inventoryNow],
  );
  return {
    serverId, wrongServerId, worldInstance, itemDefinitionId, stackId,
    initialQuantity, source, claimants,
  };
}

export class InventoryRedis implements RedisStore {
  readonly values = new Map<string, string>();
  unavailable = false;
  async setIfAbsent(key: string, value: string) {
    if (this.unavailable) throw new Error("redis_unavailable");
    if (this.values.has(key)) return false;
    this.values.set(key, value);
    return true;
  }
  async get(key: string) {
    if (this.unavailable) throw new Error("redis_unavailable");
    return this.values.get(key) ?? null;
  }
  async delete(key: string) { this.values.delete(key); }
  async ping() { return !this.unavailable; }
  async close() {}
}

export class InventoryRateStore implements ActionRateLimitStore {
  mutationCalls = 0;
  replayCalls = 0;
  async consume(input: Parameters<ActionRateLimitStore["consume"]>[0]) {
    if (input.key.includes(":replay-query:")) this.replayCalls += 1;
    else this.mutationCalls += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export function inventoryService(pool: Pool, redis = new InventoryRedis(), rateLimitStore = new InventoryRateStore()) {
  const dependencies = {
    pool,
    clock: { now: () => new Date(inventoryNow) },
    random: { bytes: (length: number) => Buffer.alloc(length, 0x49), uuidV7: inventoryUuid },
    channelKeys: inventoryChannelKeys,
  };
  return {
    redis,
    rateLimitStore,
    service: new MySqlSkyMpActionService({
      ...dependencies,
      redis,
      rateLimitStore,
      registry: new ActionRegistry([
        createNoopObservationRegistration(dependencies),
        createInventoryDropRegistration(dependencies),
        createWorldDropClaimRegistration(dependencies),
      ]),
    }),
  };
}

export function inventoryEnvelope(
  fixture: InventoryFixture,
  actor: InventoryActorFixture,
  input: { actionType: "inventory.drop.v1"; stackId: string; quantity: string }
    | { actionType: "inventory.claim-drop.v1"; dropId: string },
  overrides: Partial<{ idempotencyKey: string; correlationId: string; worldInstance: string; actorReference: string; bindingId: string }> = {},
): ActionEnvelopeV1 {
  const common = {
    contractVersion: 1 as const,
    actionVersion: 1 as const,
    bindingId: overrides.bindingId ?? actor.bindingId,
    idempotencyKey: overrides.idempotencyKey ?? inventoryUuid(),
    correlationId: overrides.correlationId ?? inventoryUuid(),
    observation: {
      actorReference: overrides.actorReference ?? actor.actorReference,
      worldInstance: overrides.worldInstance ?? fixture.worldInstance,
      observedAt: inventoryNow.toISOString(),
    },
  };
  return input.actionType === "inventory.drop.v1"
    ? { ...common, actionType: input.actionType, targets: [{ type: "entity", reference: input.stackId }], intent: { quantity: input.quantity } }
    : { ...common, actionType: input.actionType, targets: [{ type: "world", reference: input.dropId }], intent: {} };
}

export function inventoryServer(
  fixture: InventoryFixture,
  envelope: ActionEnvelopeV1,
  nonce: string,
  capabilities: readonly string[] = ["actions", "inventory.mutate", "world-drop.claim"],
  authenticatedServerId = fixture.serverId,
): AuthenticatedSkyMpServer {
  const rawBody = Buffer.from(JSON.stringify(envelope));
  const server = {
    id: authenticatedServerId,
    environment: "test",
    publicName: "Inventory",
    capabilities,
    keyVersion: "v1",
  } as AuthenticatedSkyMpServer;
  Object.defineProperties(server, {
    requestDigest: { value: createHash("sha256").update(rawBody).digest() },
    requestTimestamp: { value: inventoryNow },
    nonceDigest: { value: createHash("sha256").update(nonce).digest() },
    nonceExpiresAt: { value: new Date("2026-08-05T12:02:00.000Z") },
  });
  return Object.freeze(server);
}
