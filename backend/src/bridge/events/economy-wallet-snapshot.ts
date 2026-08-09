import { isProxy } from "node:util/types";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import type { SnapshotEnvelopeV1 } from "./snapshot-provider.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const canonicalSignedPattern = /^(0|[1-9][0-9]{0,18})$/u;
const canonicalUnsignedPattern = /^(0|[1-9][0-9]{0,19})$/u;
const canonicalPositiveUnsignedPattern = /^[1-9][0-9]{0,19}$/u;
const maximumSigned = 9_223_372_036_854_775_807n;
const maximumUnsigned = 18_446_744_073_709_551_615n;
const payloadKeys = [
  "version", "snapshotType", "characterId", "balanceMinor", "walletVersion", "streamSequence", "generatedAt",
] as const;

export interface EconomyWalletSnapshotV1 {
  version: 1;
  snapshotType: "economy.wallet.snapshot.v1";
  characterId: string;
  balanceMinor: string;
  walletVersion: string;
  streamSequence: string;
  generatedAt: string;
}

export interface EconomyWalletSnapshotRepository {
  store<T>(input: {
    id: string;
    streamId: string;
    throughSequence: string;
    aggregateVersion: string;
    payload: T;
    createdAt: Date;
  }, connection?: PoolConnection): Promise<SnapshotEnvelopeV1<T>>;
}

function exactPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === "object" && value !== null && !Array.isArray(value) && !isProxy(value)
      && Object.getPrototypeOf(value) === Object.prototype
      && Reflect.ownKeys(value).length === payloadKeys.length
      && payloadKeys.every((key) => {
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

export function isEconomyWalletSnapshotV1(value: unknown): value is EconomyWalletSnapshotV1 {
  return exactPlainObject(value)
    && value.version === 1
    && value.snapshotType === "economy.wallet.snapshot.v1"
    && typeof value.characterId === "string" && uuidPattern.test(value.characterId)
    && canonicalDecimal(value.balanceMinor, canonicalSignedPattern, maximumSigned, true)
    && canonicalDecimal(value.walletVersion, canonicalPositiveUnsignedPattern, maximumUnsigned, false)
    && canonicalDecimal(value.streamSequence, canonicalUnsignedPattern, maximumUnsigned, true)
    && canonicalGeneratedAt(value.generatedAt);
}

export function createEconomyWalletSnapshotV1(input: Omit<EconomyWalletSnapshotV1, "version" | "snapshotType">): EconomyWalletSnapshotV1 {
  const payload: EconomyWalletSnapshotV1 = {
    version: 1,
    snapshotType: "economy.wallet.snapshot.v1",
    characterId: input.characterId,
    balanceMinor: input.balanceMinor,
    walletVersion: input.walletVersion,
    streamSequence: input.streamSequence,
    generatedAt: input.generatedAt,
  };
  if (!isEconomyWalletSnapshotV1(payload)) throw new Error("snapshot_invalid");
  return Object.freeze(payload);
}

export class MySqlEconomyWalletSnapshotMaterializer {
  constructor(private readonly dependencies: {
    pool: Pool;
    repository: EconomyWalletSnapshotRepository;
    clock: { now(): Date };
    random: { uuidV7(): string };
  }) {}

  async materialize(input: { streamId: string }): Promise<SnapshotEnvelopeV1<EconomyWalletSnapshotV1>> {
    return await withTransaction(this.dependencies.pool, async (connection) => {
      const [discovered] = await connection.execute<RowDataPacket[]>(
        "SELECT character_id FROM character_event_streams WHERE id = ? LIMIT 1",
        [uuidToBuffer(input.streamId)],
      );
      const discoveredCharacter = discovered[0]?.character_id;
      if (!(discoveredCharacter instanceof Uint8Array)) throw new Error("snapshot_unavailable");
      const [wallets] = await connection.execute<RowDataPacket[]>(
        "SELECT balance_minor, version FROM character_wallets WHERE character_id = ? FOR UPDATE",
        [discoveredCharacter],
      );
      const [streams] = await connection.execute<RowDataPacket[]>(
        "SELECT character_id, next_sequence FROM character_event_streams WHERE id = ? FOR UPDATE",
        [uuidToBuffer(input.streamId)],
      );
      const wallet = wallets[0];
      const stream = streams[0];
      if (!wallet || !stream || !(stream.character_id instanceof Uint8Array)
        || !Buffer.from(stream.character_id).equals(Buffer.from(discoveredCharacter))) {
        throw new Error("snapshot_unavailable");
      }
      const nextSequence = BigInt(String(stream.next_sequence));
      if (nextSequence < 1n || nextSequence > maximumUnsigned) throw new Error("snapshot_invalid");
      const createdAt = this.dependencies.clock.now();
      if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) throw new Error("snapshot_invalid");
      const payload = createEconomyWalletSnapshotV1({
        characterId: bufferToUuid(discoveredCharacter),
        balanceMinor: String(wallet.balance_minor),
        walletVersion: String(wallet.version),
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
}
