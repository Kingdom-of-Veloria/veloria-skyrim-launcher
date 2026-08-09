import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { bufferToUuid } from "../../db/uuid.js";
import { redactedConnection, repositoryOperation, uuidBuffer } from "./boundary.js";

const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

export class InventoryRepositoryError extends Error {
  constructor(readonly code: "request_invalid" | "permission_denied" | "deployment_invariant_broken") {
    super(code);
    this.name = "InventoryRepositoryError";
  }
}

export interface InventoryStackHint { stackId: string }
export interface WorldDropHint { dropId: string }

export interface LockedCharacterInventory {
  characterId: string;
  version: bigint;
}

export interface LockedInventoryStack {
  stackId: string;
  characterId: string;
  itemDefinitionId: string;
  quantity: bigint;
}

export interface LockedWorldDrop {
  dropId: string;
  serverId: string;
  worldInstance: string;
  itemDefinitionId: string;
  quantity: bigint;
  state: "available" | "claimed";
  droppedByCharacterId: string;
  claimedByCharacterId: string | null;
  claimedAt: Date | null;
  version: bigint;
}

interface LockedActingAuthority {
  serverId: string;
  characterId: string;
  bindingId: string;
  actorReference: string;
  worldInstance: string;
}

export interface InventoryWorldStream {
  streamId: string;
  characterId: string;
}

export interface LockedInventoryDropAuthority extends LockedActingAuthority {
  inventory: LockedCharacterInventory;
  stack: LockedInventoryStack | null;
}

export interface LockedWorldDropClaimAuthority extends LockedActingAuthority {
  inventory: LockedCharacterInventory;
  drop: LockedWorldDrop | null;
  stack: LockedInventoryStack | null;
}

export interface PersistInventoryDropInput {
  mutationId: string;
  actionRequestId: string;
  characterId: string;
  stackId: string;
  dropId: string;
  serverId: string;
  itemDefinitionId: string;
  worldInstance: string;
  quantity: bigint;
  stackBeforeQuantity: bigint;
  stackAfterQuantity: bigint;
  inventoryBeforeVersion: bigint;
  inventoryAfterVersion: bigint;
  correlationId: string;
  createdAt: Date;
}

export interface PersistWorldDropClaimInput {
  mutationId: string;
  actionRequestId: string;
  characterId: string;
  dropId: string;
  stackId: string;
  itemDefinitionId: string;
  quantity: bigint;
  stackBeforeQuantity: bigint | null;
  stackAfterQuantity: bigint;
  inventoryBeforeVersion: bigint;
  inventoryAfterVersion: bigint;
  dropBeforeVersion: bigint;
  dropAfterVersion: bigint;
  correlationId: string;
  claimedAt: Date;
}

export interface InventorySnapshotRecord {
  characterId: string;
  inventoryVersion: bigint;
  stacks: Array<{ stackId: string; itemDefinitionId: string; quantity: bigint }>;
}

function permissionDenied(): never {
  throw new InventoryRepositoryError("permission_denied");
}

function deploymentInvariantBroken(): never {
  throw new InventoryRepositoryError("deployment_invariant_broken");
}

function requestInvalid(): never {
  throw new InventoryRepositoryError("request_invalid");
}

function binaryId(value: unknown): string {
  try {
    if (!(value instanceof Uint8Array)) return deploymentInvariantBroken();
    return bufferToUuid(value);
  } catch {
    return deploymentInvariantBroken();
  }
}

function decimal(value: unknown, maximum: bigint, allowZero = false): bigint {
  if ((typeof value !== "string" && typeof value !== "bigint" && typeof value !== "number") || !/^[0-9]+$/u.test(String(value))) {
    return deploymentInvariantBroken();
  }
  const parsed = BigInt(value);
  if (parsed > maximum || (!allowZero && parsed < 1n)) return deploymentInvariantBroken();
  return parsed;
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function eligibleAccount(row: RowDataPacket | undefined): boolean {
  return row !== undefined && row.state === "active" && Number(row.game_ready) === 1 &&
    row.whitelist_state === "approved" && row.email_verified_at instanceof Date;
}

export async function discoverInventoryStack(
  pool: Pick<Pool, "execute">,
  input: { stackId: string },
): Promise<InventoryStackHint> {
  const stackId = input.stackId;
  const [rows] = await repositoryOperation(() => pool.execute<RowDataPacket[]>(
    "SELECT id FROM character_inventory_stacks WHERE id = ? LIMIT 1",
    [uuidBuffer(stackId)],
  ));
  if (rows[0] && binaryId(rows[0].id) !== stackId) return deploymentInvariantBroken();
  return { stackId };
}

export async function discoverWorldDrop(
  pool: Pick<Pool, "execute">,
  input: { dropId: string },
): Promise<WorldDropHint> {
  const dropId = input.dropId;
  const [rows] = await repositoryOperation(() => pool.execute<RowDataPacket[]>(
    "SELECT id FROM world_drops WHERE id = ? LIMIT 1",
    [uuidBuffer(dropId)],
  ));
  if (rows[0] && binaryId(rows[0].id) !== dropId) return deploymentInvariantBroken();
  return { dropId };
}

async function lockActingAuthority(
  suppliedConnection: PoolConnection,
  input: {
    serverId: string;
    characterId: string;
    bindingId: string;
    actorReference: string;
    worldInstance: string;
    clock: { now(): Date };
  },
): Promise<LockedActingAuthority> {
  const connection = redactedConnection(suppliedConnection);
  const [accountRows] = await connection.execute<RowDataPacket[]>(
    "SELECT id, state, game_ready, whitelist_state, email_verified_at FROM accounts WHERE id = ? LIMIT 1 FOR UPDATE",
    [uuidBuffer(input.characterId)],
  );
  if (accountRows.length !== 1 || !eligibleAccount(accountRows[0]) || binaryId(accountRows[0]?.id) !== input.characterId) {
    return permissionDenied();
  }
  const [serverRows] = await connection.execute<RowDataPacket[]>(
    "SELECT id, status FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE",
    [uuidBuffer(input.serverId)],
  );
  if (serverRows.length !== 1 || serverRows[0]?.status !== "active" || binaryId(serverRows[0]?.id) !== input.serverId) {
    return permissionDenied();
  }
  const [bindingRows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, server_id, account_id, character_id, actor_reference, state, expires_at
     FROM game_connections WHERE id = ? LIMIT 1 FOR UPDATE`,
    [uuidBuffer(input.bindingId)],
  );
  const binding = bindingRows[0];
  const now = input.clock.now();
  if (!validDate(now) || bindingRows.length !== 1 || !binding || binding.state !== "active" ||
    !(binding.expires_at instanceof Date) || binding.expires_at.getTime() <= now.getTime() ||
    binaryId(binding.id) !== input.bindingId || binaryId(binding.server_id) !== input.serverId ||
    binaryId(binding.account_id) !== input.characterId || binaryId(binding.character_id) !== input.characterId ||
    binding.actor_reference !== input.actorReference) return permissionDenied();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.worldInstance)) return permissionDenied();
  return {
    serverId: input.serverId,
    characterId: input.characterId,
    bindingId: input.bindingId,
    actorReference: input.actorReference,
    worldInstance: input.worldInstance,
  };
}

async function lockInventory(
  connection: PoolConnection,
  characterId: string,
): Promise<LockedCharacterInventory> {
  const [rows] = await redactedConnection(connection).execute<RowDataPacket[]>(
    "SELECT character_id, version FROM character_inventories WHERE character_id = ? LIMIT 1 FOR UPDATE",
    [uuidBuffer(characterId)],
  );
  const row = rows[0];
  if (!row || binaryId(row.character_id) !== characterId) return deploymentInvariantBroken();
  return { characterId, version: decimal(row.version, maximumUnsignedBigInt) };
}

function stackFromRow(row: RowDataPacket): LockedInventoryStack {
  return {
    stackId: binaryId(row.id),
    characterId: binaryId(row.character_id),
    itemDefinitionId: binaryId(row.item_definition_id),
    quantity: decimal(row.quantity, maximumSignedBigInt),
  };
}

function dropFromRow(row: RowDataPacket): LockedWorldDrop {
  if ((row.state !== "available" && row.state !== "claimed") ||
    (row.claimed_at !== null && !validDate(row.claimed_at))) return deploymentInvariantBroken();
  const claimedByCharacterId = row.claimed_by_character_id === null ? null : binaryId(row.claimed_by_character_id);
  if ((row.state === "available" && (claimedByCharacterId !== null || row.claimed_at !== null)) ||
    (row.state === "claimed" && (claimedByCharacterId === null || !validDate(row.claimed_at)))) return deploymentInvariantBroken();
  return {
    dropId: binaryId(row.id),
    serverId: binaryId(row.server_id),
    worldInstance: String(row.world_instance),
    itemDefinitionId: binaryId(row.item_definition_id),
    quantity: decimal(row.quantity, maximumSignedBigInt),
    state: row.state,
    droppedByCharacterId: binaryId(row.dropped_by_character_id),
    claimedByCharacterId,
    claimedAt: row.claimed_at as Date | null,
    version: decimal(row.version, maximumUnsignedBigInt),
  };
}

export async function lockInventoryDropAuthority(
  suppliedConnection: PoolConnection,
  input: {
    serverId: string;
    characterId: string;
    bindingId: string;
    actorReference: string;
    worldInstance: string;
    hint: InventoryStackHint;
    clock: { now(): Date };
  },
): Promise<LockedInventoryDropAuthority> {
  const authority = await lockActingAuthority(suppliedConnection, input);
  const inventory = await lockInventory(suppliedConnection, input.characterId);
  const [rows] = await redactedConnection(suppliedConnection).execute<RowDataPacket[]>(
    `SELECT id, character_id, item_definition_id, quantity
     FROM character_inventory_stacks WHERE id = ? LIMIT 1 FOR UPDATE`,
    [uuidBuffer(input.hint.stackId)],
  );
  const decoded = rows[0] ? stackFromRow(rows[0]) : null;
  const stack = decoded?.stackId === input.hint.stackId && decoded.characterId === input.characterId ? decoded : null;
  return { ...authority, inventory, stack };
}

export async function lockWorldDropClaimAuthority(
  suppliedConnection: PoolConnection,
  input: {
    serverId: string;
    characterId: string;
    bindingId: string;
    actorReference: string;
    worldInstance: string;
    hint: WorldDropHint;
    clock: { now(): Date };
  },
): Promise<LockedWorldDropClaimAuthority> {
  const authority = await lockActingAuthority(suppliedConnection, input);
  const inventory = await lockInventory(suppliedConnection, input.characterId);
  const connection = redactedConnection(suppliedConnection);
  const [dropRows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, server_id, world_instance, item_definition_id, quantity, state,
       dropped_by_character_id, claimed_by_character_id, claimed_at, version
     FROM world_drops WHERE id = ? LIMIT 1 FOR UPDATE`,
    [uuidBuffer(input.hint.dropId)],
  );
  const decodedDrop = dropRows[0] ? dropFromRow(dropRows[0]) : null;
  const drop = decodedDrop?.dropId === input.hint.dropId && decodedDrop.serverId === input.serverId &&
    decodedDrop.worldInstance === input.worldInstance && decodedDrop.state === "available" ? decodedDrop : null;
  if (!drop) return { ...authority, inventory, drop: null, stack: null };
  const [stackRows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, character_id, item_definition_id, quantity
     FROM character_inventory_stacks
     WHERE character_id = ? AND item_definition_id = ? ORDER BY id LIMIT 1 FOR UPDATE`,
    [uuidBuffer(input.characterId), uuidBuffer(drop.itemDefinitionId)],
  );
  const stack = stackRows[0] ? stackFromRow(stackRows[0]) : null;
  if (stack && (stack.characterId !== input.characterId || stack.itemDefinitionId !== drop.itemDefinitionId)) {
    return deploymentInvariantBroken();
  }
  return { ...authority, inventory, drop, stack };
}

function assertAffected(result: ResultSetHeader): void {
  if (result.affectedRows !== 1) deploymentInvariantBroken();
}

function validDropPersistence(input: PersistInventoryDropInput): boolean {
  return input.quantity > 0n && input.quantity <= maximumSignedBigInt &&
    input.stackBeforeQuantity >= input.quantity && input.stackBeforeQuantity <= maximumSignedBigInt &&
    input.stackAfterQuantity === input.stackBeforeQuantity - input.quantity && input.stackAfterQuantity >= 0n &&
    input.inventoryBeforeVersion >= 1n && input.inventoryAfterVersion === input.inventoryBeforeVersion + 1n &&
    input.inventoryAfterVersion <= maximumUnsignedBigInt && validDate(input.createdAt) &&
    typeof input.worldInstance === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.worldInstance);
}

export async function persistInventoryDrop(
  suppliedConnection: PoolConnection,
  input: PersistInventoryDropInput,
): Promise<PersistInventoryDropInput> {
  if (!validDropPersistence(input)) return requestInvalid();
  const connection = redactedConnection(suppliedConnection);
  if (input.stackAfterQuantity === 0n) {
    const [deleted] = await connection.execute<ResultSetHeader>(
      "DELETE FROM character_inventory_stacks WHERE id = ? AND character_id = ? AND item_definition_id = ? AND quantity = ?",
      [uuidBuffer(input.stackId), uuidBuffer(input.characterId), uuidBuffer(input.itemDefinitionId), input.stackBeforeQuantity.toString()],
    );
    assertAffected(deleted);
  } else {
    const [updated] = await connection.execute<ResultSetHeader>(
      `UPDATE character_inventory_stacks SET quantity = ?, updated_at = ?
       WHERE id = ? AND character_id = ? AND item_definition_id = ? AND quantity = ?`,
      [input.stackAfterQuantity.toString(), input.createdAt, uuidBuffer(input.stackId), uuidBuffer(input.characterId),
        uuidBuffer(input.itemDefinitionId), input.stackBeforeQuantity.toString()],
    );
    assertAffected(updated);
  }
  const [inventoryUpdated] = await connection.execute<ResultSetHeader>(
    "UPDATE character_inventories SET version = ?, updated_at = ? WHERE character_id = ? AND version = ?",
    [input.inventoryAfterVersion.toString(), input.createdAt, uuidBuffer(input.characterId), input.inventoryBeforeVersion.toString()],
  );
  assertAffected(inventoryUpdated);
  await connection.execute(
    `INSERT INTO world_drops (
       id, server_id, world_instance, item_definition_id, quantity, state,
       dropped_by_character_id, claimed_by_character_id, created_at, claimed_at, updated_at, version
     ) VALUES (?, ?, ?, ?, ?, 'available', ?, NULL, ?, NULL, ?, 1)`,
    [uuidBuffer(input.dropId), uuidBuffer(input.serverId), input.worldInstance, uuidBuffer(input.itemDefinitionId),
      input.quantity.toString(), uuidBuffer(input.characterId), input.createdAt, input.createdAt],
  );
  await connection.execute(
    `INSERT INTO inventory_mutations (
       id, action_request_id, mutation_kind, character_id, item_definition_id,
       drop_id, quantity, correlation_id, created_at
     ) VALUES (?, ?, 'DROP', ?, ?, ?, ?, ?, ?)`,
    [uuidBuffer(input.mutationId), uuidBuffer(input.actionRequestId), uuidBuffer(input.characterId),
      uuidBuffer(input.itemDefinitionId), uuidBuffer(input.dropId), input.quantity.toString(),
      uuidBuffer(input.correlationId), input.createdAt],
  );
  const entries = [
    { entryNumber: 1, kind: "character_inventory", id: input.characterId, delta: -input.quantity, after: input.stackAfterQuantity, version: input.inventoryAfterVersion },
    { entryNumber: 2, kind: "world_drop", id: input.dropId, delta: input.quantity, after: input.quantity, version: 1n },
  ] as const;
  if (entries[0].delta + entries[1].delta !== 0n) return requestInvalid();
  for (const entry of entries) {
    await connection.execute(
      `INSERT INTO inventory_ledger_entries (
         mutation_id, entry_number, aggregate_kind, aggregate_id,
         quantity_delta, quantity_after, aggregate_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [uuidBuffer(input.mutationId), entry.entryNumber, entry.kind, uuidBuffer(entry.id),
        entry.delta.toString(), entry.after.toString(), entry.version.toString()],
    );
  }
  return input;
}

function validClaimPersistence(input: PersistWorldDropClaimInput): boolean {
  return input.quantity > 0n && input.quantity <= maximumSignedBigInt &&
    (input.stackBeforeQuantity === null || (input.stackBeforeQuantity >= 1n && input.stackBeforeQuantity <= maximumSignedBigInt)) &&
    input.stackAfterQuantity === (input.stackBeforeQuantity ?? 0n) + input.quantity &&
    input.stackAfterQuantity <= maximumSignedBigInt && input.inventoryBeforeVersion >= 1n &&
    input.inventoryAfterVersion === input.inventoryBeforeVersion + 1n && input.inventoryAfterVersion <= maximumUnsignedBigInt &&
    input.dropBeforeVersion >= 1n && input.dropAfterVersion === input.dropBeforeVersion + 1n &&
    input.dropAfterVersion <= maximumUnsignedBigInt && validDate(input.claimedAt);
}

export async function persistWorldDropClaim(
  suppliedConnection: PoolConnection,
  input: PersistWorldDropClaimInput,
): Promise<PersistWorldDropClaimInput> {
  if (!validClaimPersistence(input)) return requestInvalid();
  const connection = redactedConnection(suppliedConnection);
  const [dropUpdated] = await connection.execute<ResultSetHeader>(
    `UPDATE world_drops SET state = 'claimed', claimed_by_character_id = ?, claimed_at = ?, updated_at = ?, version = ?
     WHERE id = ? AND item_definition_id = ? AND quantity = ? AND state = 'available' AND version = ?`,
    [uuidBuffer(input.characterId), input.claimedAt, input.claimedAt, input.dropAfterVersion.toString(),
      uuidBuffer(input.dropId), uuidBuffer(input.itemDefinitionId), input.quantity.toString(), input.dropBeforeVersion.toString()],
  );
  assertAffected(dropUpdated);
  if (input.stackBeforeQuantity === null) {
    await connection.execute(
      `INSERT INTO character_inventory_stacks (
         id, character_id, item_definition_id, quantity, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuidBuffer(input.stackId), uuidBuffer(input.characterId), uuidBuffer(input.itemDefinitionId),
        input.stackAfterQuantity.toString(), input.claimedAt, input.claimedAt],
    );
  } else {
    const [stackUpdated] = await connection.execute<ResultSetHeader>(
      `UPDATE character_inventory_stacks SET quantity = ?, updated_at = ?
       WHERE id = ? AND character_id = ? AND item_definition_id = ? AND quantity = ?`,
      [input.stackAfterQuantity.toString(), input.claimedAt, uuidBuffer(input.stackId), uuidBuffer(input.characterId),
        uuidBuffer(input.itemDefinitionId), input.stackBeforeQuantity.toString()],
    );
    assertAffected(stackUpdated);
  }
  const [inventoryUpdated] = await connection.execute<ResultSetHeader>(
    "UPDATE character_inventories SET version = ?, updated_at = ? WHERE character_id = ? AND version = ?",
    [input.inventoryAfterVersion.toString(), input.claimedAt, uuidBuffer(input.characterId), input.inventoryBeforeVersion.toString()],
  );
  assertAffected(inventoryUpdated);
  await connection.execute(
    `INSERT INTO inventory_mutations (
       id, action_request_id, mutation_kind, character_id, item_definition_id,
       drop_id, quantity, correlation_id, created_at
     ) VALUES (?, ?, 'CLAIM', ?, ?, ?, ?, ?, ?)`,
    [uuidBuffer(input.mutationId), uuidBuffer(input.actionRequestId), uuidBuffer(input.characterId),
      uuidBuffer(input.itemDefinitionId), uuidBuffer(input.dropId), input.quantity.toString(),
      uuidBuffer(input.correlationId), input.claimedAt],
  );
  const entries = [
    { entryNumber: 1, kind: "world_drop", id: input.dropId, delta: -input.quantity, after: 0n, version: input.dropAfterVersion },
    { entryNumber: 2, kind: "character_inventory", id: input.characterId, delta: input.quantity, after: input.stackAfterQuantity, version: input.inventoryAfterVersion },
  ] as const;
  if (entries[0].delta + entries[1].delta !== 0n) return requestInvalid();
  for (const entry of entries) {
    await connection.execute(
      `INSERT INTO inventory_ledger_entries (
         mutation_id, entry_number, aggregate_kind, aggregate_id,
         quantity_delta, quantity_after, aggregate_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [uuidBuffer(input.mutationId), entry.entryNumber, entry.kind, uuidBuffer(entry.id),
        entry.delta.toString(), entry.after.toString(), entry.version.toString()],
    );
  }
  return input;
}

export async function findInventoryActionRequestId(
  suppliedConnection: PoolConnection,
  input: { serverId: string; characterId: string; idempotencyKey: string; actionType: "inventory.drop.v1" | "inventory.claim-drop.v1" },
): Promise<string> {
  const [rows] = await redactedConnection(suppliedConnection).execute<RowDataPacket[]>(
    `SELECT id, character_id, action_type, action_version, state FROM action_requests
     WHERE server_id = ? AND idempotency_key = ? LIMIT 1`,
    [uuidBuffer(input.serverId), uuidBuffer(input.idempotencyKey)],
  );
  const row = rows[0];
  if (!row || rows.length !== 1 || binaryId(row.character_id) !== input.characterId || row.action_type !== input.actionType ||
    Number(row.action_version) !== 1 || (row.state !== "received" && row.state !== "processing")) {
    return deploymentInvariantBroken();
  }
  return binaryId(row.id);
}

export async function findInventoryCharacterStream(
  suppliedConnection: PoolConnection,
  characterId: string,
): Promise<string> {
  const [rows] = await redactedConnection(suppliedConnection).execute<RowDataPacket[]>(
    "SELECT id, character_id FROM character_event_streams WHERE character_id = ? AND stream_kind = 'character' LIMIT 1",
    [uuidBuffer(characterId)],
  );
  if (rows.length !== 1 || !rows[0] || binaryId(rows[0].character_id) !== characterId) return deploymentInvariantBroken();
  return binaryId(rows[0].id);
}

export async function findActiveInventoryWorldStreams(
  suppliedConnection: PoolConnection,
  input: { serverId: string; worldInstance: string; at: Date },
): Promise<InventoryWorldStream[]> {
  if (!validDate(input.at) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.worldInstance)) {
    return requestInvalid();
  }
  const [rows] = await redactedConnection(suppliedConnection).execute<RowDataPacket[]>(
    `SELECT DISTINCT stream.id, stream.character_id
     FROM game_connections binding
     JOIN character_event_streams stream
       ON stream.character_id = binding.character_id AND stream.stream_kind = 'character'
     WHERE binding.server_id = ? AND binding.world_instance = ?
       AND binding.state = 'active' AND binding.expires_at > ?
     ORDER BY stream.id`,
    [uuidBuffer(input.serverId), input.worldInstance, input.at],
  );
  const streams = rows.map((row) => ({
    streamId: binaryId(row.id),
    characterId: binaryId(row.character_id),
  }));
  if (new Set(streams.map((stream) => stream.streamId)).size !== streams.length
    || new Set(streams.map((stream) => stream.characterId)).size !== streams.length) {
    return deploymentInvariantBroken();
  }
  return streams;
}

export async function readInventorySnapshot(
  pool: Pick<Pool, "execute">,
  characterId: string,
): Promise<InventorySnapshotRecord> {
  const [inventoryRows] = await repositoryOperation(() => pool.execute<RowDataPacket[]>(
    "SELECT character_id, version FROM character_inventories WHERE character_id = ? LIMIT 1",
    [uuidBuffer(characterId)],
  ));
  const inventory = inventoryRows[0];
  if (!inventory || binaryId(inventory.character_id) !== characterId) return deploymentInvariantBroken();
  const [stackRows] = await repositoryOperation(() => pool.execute<RowDataPacket[]>(
    `SELECT id, character_id, item_definition_id, quantity FROM character_inventory_stacks
     WHERE character_id = ? ORDER BY id`,
    [uuidBuffer(characterId)],
  ));
  const stacks = stackRows.map(stackFromRow);
  if (stacks.some((stack) => stack.characterId !== characterId)) return deploymentInvariantBroken();
  return {
    characterId,
    inventoryVersion: decimal(inventory.version, maximumUnsignedBigInt),
    stacks: stacks.map((stack) => ({
      stackId: stack.stackId,
      itemDefinitionId: stack.itemDefinitionId,
      quantity: stack.quantity,
    })),
  };
}

export async function createMissingInventories(connection: PoolConnection, at: Date): Promise<number> {
  if (!validDate(at)) return requestInvalid();
  const [result] = await redactedConnection(connection).execute<ResultSetHeader>(
    `INSERT INTO character_inventories (character_id, version, created_at, updated_at)
     SELECT account.id, 1, ?, ? FROM accounts AS account
     LEFT JOIN character_inventories AS inventory ON inventory.character_id = account.id
     WHERE inventory.character_id IS NULL`,
    [at, at],
  );
  return result.affectedRows;
}

export async function countMissingInventories(pool: Pick<Pool, "execute">): Promise<number> {
  const [rows] = await repositoryOperation(() => pool.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS missing_inventories FROM accounts AS account
     LEFT JOIN character_inventories AS inventory ON inventory.character_id = account.id
     WHERE inventory.character_id IS NULL`,
  ));
  const count = Number(rows[0]?.missing_inventories);
  if (!Number.isSafeInteger(count) || count < 0) return deploymentInvariantBroken();
  return count;
}
