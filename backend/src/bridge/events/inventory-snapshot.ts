import { isProxy } from "node:util/types";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import type { SnapshotEnvelopeV1 } from "./snapshot-provider.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const canonicalPositiveUnsignedPattern = /^[1-9][0-9]{0,19}$/u;
const canonicalUnsignedPattern = /^(0|[1-9][0-9]{0,19})$/u;
const canonicalPositiveSignedPattern = /^[1-9][0-9]{0,18}$/u;
const maximumUnsigned = 18_446_744_073_709_551_615n;
const maximumSigned = 9_223_372_036_854_775_807n;
const inventoryPayloadKeys = [
  "version", "snapshotType", "characterId", "inventoryVersion", "stacks", "streamSequence", "generatedAt",
] as const;
const stackKeys = ["stackId", "itemDefinitionId", "quantity"] as const;
const characterStatePayloadKeys = [
  "version", "snapshotType", "characterId", "wallet", "inventory", "streamSequence", "generatedAt",
] as const;
const walletStateKeys = ["balanceMinor", "walletVersion"] as const;
const inventoryStateKeys = ["inventoryVersion", "stacks"] as const;

export interface InventorySnapshotStackV1 {
  stackId: string;
  itemDefinitionId: string;
  quantity: string;
}

export interface InventorySnapshotV1 {
  version: 1;
  snapshotType: "inventory.snapshot.v1";
  characterId: string;
  inventoryVersion: string;
  stacks: readonly InventorySnapshotStackV1[];
  streamSequence: string;
  generatedAt: string;
}

export interface CharacterStateSnapshotV1 {
  version: 1;
  snapshotType: "character.state.snapshot.v1";
  characterId: string;
  wallet: Readonly<{ balanceMinor: string; walletVersion: string }>;
  inventory: Readonly<{
    inventoryVersion: string;
    stacks: readonly InventorySnapshotStackV1[];
  }>;
  streamSequence: string;
  generatedAt: string;
}

export interface InventorySnapshotRepository {
  store<T>(input: {
    id: string;
    streamId: string;
    throughSequence: string;
    aggregateVersion: string;
    payload: T;
    createdAt: Date;
  }, connection?: PoolConnection): Promise<SnapshotEnvelopeV1<T>>;
}

function exactPlainObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  try {
    return typeof value === "object" && value !== null && !Array.isArray(value) && !isProxy(value)
      && Object.getPrototypeOf(value) === Object.prototype
      && Reflect.ownKeys(value).length === keys.length
      && keys.every((key) => {
        const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
        return descriptor !== undefined && descriptor.enumerable && "value" in descriptor;
      });
  } catch { return false; }
}

function canonicalDecimal(value: unknown, pattern: RegExp, maximum: bigint, allowZero: boolean): value is string {
  if (typeof value !== "string" || !pattern.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed <= maximum && (allowZero || parsed > 0n) && parsed.toString() === value;
  } catch { return false; }
}

function canonicalGeneratedAt(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function binaryOrder(left: string, right: string): number {
  try { return Buffer.compare(uuidToBuffer(left), uuidToBuffer(right)); } catch { return 1; }
}

function validStacks(value: unknown): value is readonly InventorySnapshotStackV1[] {
  if (!Array.isArray(value)) return false;
  const seenStacks = new Set<string>();
  const seenItems = new Set<string>();
  let previous: string | undefined;
  for (const candidate of value) {
    if (!exactPlainObject(candidate, stackKeys)
      || typeof candidate.stackId !== "string" || !uuidPattern.test(candidate.stackId)
      || typeof candidate.itemDefinitionId !== "string" || !uuidPattern.test(candidate.itemDefinitionId)
      || !canonicalDecimal(candidate.quantity, canonicalPositiveSignedPattern, maximumSigned, false)
      || seenStacks.has(candidate.stackId) || seenItems.has(candidate.itemDefinitionId)
      || (previous !== undefined && binaryOrder(previous, candidate.stackId) >= 0)) return false;
    seenStacks.add(candidate.stackId);
    seenItems.add(candidate.itemDefinitionId);
    previous = candidate.stackId;
  }
  return true;
}

export function isInventorySnapshotV1(value: unknown): value is InventorySnapshotV1 {
  if (!exactPlainObject(value, inventoryPayloadKeys) || value.version !== 1 || value.snapshotType !== "inventory.snapshot.v1"
    || typeof value.characterId !== "string" || !uuidPattern.test(value.characterId)
    || !canonicalDecimal(value.inventoryVersion, canonicalPositiveUnsignedPattern, maximumUnsigned, false)
    || !canonicalDecimal(value.streamSequence, canonicalUnsignedPattern, maximumUnsigned, true)
    || !canonicalGeneratedAt(value.generatedAt) || !validStacks(value.stacks)) return false;
  return true;
}

export function isCharacterStateSnapshotV1(value: unknown): value is CharacterStateSnapshotV1 {
  if (!exactPlainObject(value, characterStatePayloadKeys) || value.version !== 1
    || value.snapshotType !== "character.state.snapshot.v1"
    || typeof value.characterId !== "string" || !uuidPattern.test(value.characterId)
    || !exactPlainObject(value.wallet, walletStateKeys)
    || !canonicalDecimal(value.wallet.balanceMinor, canonicalUnsignedPattern, maximumSigned, true)
    || !canonicalDecimal(value.wallet.walletVersion, canonicalPositiveUnsignedPattern, maximumUnsigned, false)
    || !exactPlainObject(value.inventory, inventoryStateKeys)
    || !canonicalDecimal(value.inventory.inventoryVersion, canonicalPositiveUnsignedPattern, maximumUnsigned, false)
    || !validStacks(value.inventory.stacks)
    || !canonicalDecimal(value.streamSequence, canonicalUnsignedPattern, maximumUnsigned, true)
    || !canonicalGeneratedAt(value.generatedAt)) return false;
  return true;
}

export function createCharacterStateSnapshotV1(
  input: Omit<CharacterStateSnapshotV1, "version" | "snapshotType">,
): CharacterStateSnapshotV1 {
  const stacks = input.inventory.stacks.map((stack) => Object.freeze({ ...stack }));
  const payload: CharacterStateSnapshotV1 = {
    version: 1,
    snapshotType: "character.state.snapshot.v1",
    characterId: input.characterId,
    wallet: Object.freeze({ ...input.wallet }),
    inventory: Object.freeze({
      inventoryVersion: input.inventory.inventoryVersion,
      stacks: Object.freeze(stacks),
    }),
    streamSequence: input.streamSequence,
    generatedAt: input.generatedAt,
  };
  if (!isCharacterStateSnapshotV1(payload)) throw new Error("snapshot_invalid");
  return Object.freeze(payload);
}

export function createInventorySnapshotV1(input: Omit<InventorySnapshotV1, "version" | "snapshotType">): InventorySnapshotV1 {
  const stacks = input.stacks.map((stack) => Object.freeze({
    stackId: stack.stackId,
    itemDefinitionId: stack.itemDefinitionId,
    quantity: stack.quantity,
  }));
  const payload: InventorySnapshotV1 = {
    version: 1,
    snapshotType: "inventory.snapshot.v1",
    characterId: input.characterId,
    inventoryVersion: input.inventoryVersion,
    stacks: Object.freeze(stacks),
    streamSequence: input.streamSequence,
    generatedAt: input.generatedAt,
  };
  if (!isInventorySnapshotV1(payload)) throw new Error("snapshot_invalid");
  return Object.freeze(payload);
}

function binaryId(value: unknown): string {
  if (!(value instanceof Uint8Array)) throw new Error("snapshot_unavailable");
  try { return bufferToUuid(value); } catch { throw new Error("snapshot_unavailable"); }
}

function databaseDecimal(value: unknown, maximum: bigint, allowZero: boolean): string {
  const text = String(value);
  if (!/^(0|[1-9][0-9]{0,19})$/u.test(text)) throw new Error("snapshot_invalid");
  const parsed = BigInt(text);
  if (parsed > maximum || (!allowZero && parsed === 0n) || parsed.toString() !== text) throw new Error("snapshot_invalid");
  return text;
}

export class MySqlInventorySnapshotMaterializer {
  constructor(private readonly dependencies: {
    pool: Pool;
    repository: InventorySnapshotRepository;
    clock: { now(): Date };
    random: { uuidV7(): string };
  }) {}

  async materialize(input: { streamId: string }): Promise<SnapshotEnvelopeV1<InventorySnapshotV1>> {
    return await withTransaction(this.dependencies.pool, async (connection) => {
      const [discovered] = await connection.execute<RowDataPacket[]>(
        "SELECT character_id FROM character_event_streams WHERE id = ? LIMIT 1",
        [uuidToBuffer(input.streamId)],
      );
      const discoveredCharacter = discovered[0]?.character_id;
      if (!(discoveredCharacter instanceof Uint8Array)) throw new Error("snapshot_unavailable");
      const [inventories] = await connection.execute<RowDataPacket[]>(
        "SELECT character_id, version FROM character_inventories WHERE character_id = ? FOR UPDATE",
        [discoveredCharacter],
      );
      const [streams] = await connection.execute<RowDataPacket[]>(
        "SELECT character_id, next_sequence FROM character_event_streams WHERE id = ? FOR UPDATE",
        [uuidToBuffer(input.streamId)],
      );
      const inventory = inventories[0];
      const stream = streams[0];
      if (!inventory || !stream || !(inventory.character_id instanceof Uint8Array)
        || !(stream.character_id instanceof Uint8Array)
        || !Buffer.from(inventory.character_id).equals(Buffer.from(discoveredCharacter))
        || !Buffer.from(stream.character_id).equals(Buffer.from(discoveredCharacter))) {
        throw new Error("snapshot_unavailable");
      }
      const [stackRows] = await connection.execute<RowDataPacket[]>(
        `SELECT id, character_id, item_definition_id, quantity FROM character_inventory_stacks
         WHERE character_id = ? ORDER BY id FOR UPDATE`,
        [discoveredCharacter],
      );
      const characterId = binaryId(discoveredCharacter);
      const stacks = stackRows.map((row) => {
        if (binaryId(row.character_id) !== characterId) throw new Error("snapshot_unavailable");
        return {
          stackId: binaryId(row.id),
          itemDefinitionId: binaryId(row.item_definition_id),
          quantity: databaseDecimal(row.quantity, maximumSigned, false),
        };
      });
      const nextSequence = BigInt(databaseDecimal(stream.next_sequence, maximumUnsigned, false));
      const createdAt = this.dependencies.clock.now();
      if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) throw new Error("snapshot_invalid");
      const payload = createInventorySnapshotV1({
        characterId,
        inventoryVersion: databaseDecimal(inventory.version, maximumUnsigned, false),
        stacks,
        streamSequence: (nextSequence - 1n).toString(),
        generatedAt: createdAt.toISOString(),
      });
      return await this.dependencies.repository.store({
        id: this.dependencies.random.uuidV7(),
        streamId: input.streamId,
        throughSequence: payload.streamSequence,
        aggregateVersion: payload.streamSequence,
        payload,
        createdAt,
      }, connection);
    });
  }

  async materializeRecovery(
    input: { streamId: string },
    suppliedConnection?: PoolConnection,
  ): Promise<SnapshotEnvelopeV1<CharacterStateSnapshotV1>> {
    if (!suppliedConnection) {
      return await withTransaction(this.dependencies.pool, async (connection) =>
        await this.materializeRecovery(input, connection));
    }
    const connection = suppliedConnection;
    const [discovered] = await connection.execute<RowDataPacket[]>(
      "SELECT character_id FROM character_event_streams WHERE id = ? LIMIT 1",
      [uuidToBuffer(input.streamId)],
    );
    const discoveredCharacter = discovered[0]?.character_id;
    if (!(discoveredCharacter instanceof Uint8Array)) throw new Error("snapshot_unavailable");
    const [wallets] = await connection.execute<RowDataPacket[]>(
      "SELECT character_id, balance_minor, version FROM character_wallets WHERE character_id = ? FOR UPDATE",
      [discoveredCharacter],
    );
    const [inventories] = await connection.execute<RowDataPacket[]>(
      "SELECT character_id, version FROM character_inventories WHERE character_id = ? FOR UPDATE",
      [discoveredCharacter],
    );
    const [stackRows] = await connection.execute<RowDataPacket[]>(
      `SELECT id, character_id, item_definition_id, quantity FROM character_inventory_stacks
       WHERE character_id = ? ORDER BY id FOR UPDATE`,
      [discoveredCharacter],
    );
    const [streams] = await connection.execute<RowDataPacket[]>(
      "SELECT character_id, next_sequence FROM character_event_streams WHERE id = ? FOR UPDATE",
      [uuidToBuffer(input.streamId)],
    );
    const inventory = inventories[0];
    const wallet = wallets[0];
    const stream = streams[0];
    if (!inventory || !wallet || !stream || !(inventory.character_id instanceof Uint8Array)
      || !(wallet.character_id instanceof Uint8Array) || !(stream.character_id instanceof Uint8Array)
      || !Buffer.from(inventory.character_id).equals(Buffer.from(discoveredCharacter))
      || !Buffer.from(wallet.character_id).equals(Buffer.from(discoveredCharacter))
      || !Buffer.from(stream.character_id).equals(Buffer.from(discoveredCharacter))) {
      throw new Error("snapshot_unavailable");
    }
    const characterId = binaryId(discoveredCharacter);
    const stacks = stackRows.map((row) => {
      if (binaryId(row.character_id) !== characterId) throw new Error("snapshot_unavailable");
      return {
        stackId: binaryId(row.id),
        itemDefinitionId: binaryId(row.item_definition_id),
        quantity: databaseDecimal(row.quantity, maximumSigned, false),
      };
    });
    const nextSequence = BigInt(databaseDecimal(stream.next_sequence, maximumUnsigned, false));
    const createdAt = this.dependencies.clock.now();
    if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) throw new Error("snapshot_invalid");
    const payload = createCharacterStateSnapshotV1({
      characterId,
      wallet: {
        balanceMinor: databaseDecimal(wallet.balance_minor, maximumSigned, true),
        walletVersion: databaseDecimal(wallet.version, maximumUnsigned, false),
      },
      inventory: {
        inventoryVersion: databaseDecimal(inventory.version, maximumUnsigned, false),
        stacks,
      },
      streamSequence: (nextSequence - 1n).toString(),
      generatedAt: createdAt.toISOString(),
    });
    return await this.dependencies.repository.store({
      id: this.dependencies.random.uuidV7(),
      streamId: input.streamId,
      throughSequence: payload.streamSequence,
      aggregateVersion: payload.streamSequence,
      payload,
      createdAt,
    }, connection);
  }
}
