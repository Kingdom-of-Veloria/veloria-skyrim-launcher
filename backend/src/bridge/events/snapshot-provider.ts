import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { stableJsonBytes } from "../protocol/action-result.js";
import type { ChannelKeyProvider } from "./event-mac.js";
import { MySqlReplayRepository } from "./replay.js";
import type { AuthoritativeEvent } from "./event-contract.js";
import { isAuthoritativeEvent } from "./event-contract.js";

const sequencePattern = /^(0|[1-9][0-9]{0,19})$/u;
const maxUint64 = 18_446_744_073_709_551_615n;

export interface SnapshotEnvelopeV1<T = unknown> {
  schemaVersion: 1;
  streamId: string;
  throughSequence: string;
  aggregateVersion: string;
  payload: T;
  payloadSha256: string;
  mac: string;
}

export interface SnapshotRepository {
  canConsume(input: { serverId: string; streamId: string }): Promise<boolean>;
  getRecoveryState?(streamId: string): Promise<"quarantined" | "closed" | null>;
  loadLatest(input: { streamId: string }): Promise<SnapshotEnvelopeV1 | null>;
}

export interface SnapshotProvider {
  recover(input: { serverId: string; streamId: string; expectedSequence: string; limit?: number }): Promise<{
    snapshot: SnapshotEnvelopeV1;
    events: AuthoritativeEvent[];
  }>;
}

interface SnapshotReplay {
  loadAfterSnapshot(input: {
    serverId: string;
    streamId: string;
    afterSequence: string;
    limit: number;
  }): Promise<AuthoritativeEvent[]>;
}

interface SnapshotVerifier {
  verify(snapshot: SnapshotEnvelopeV1): boolean | Promise<boolean>;
}

function payloadDigest(payload: unknown): string {
  return createHash("sha256").update(stableJsonBytes(payload)).digest("hex");
}

function canonicalSnapshot(snapshot: Omit<SnapshotEnvelopeV1, "mac">): string {
  return ["KOV-SNAPSHOT-V1", snapshot.streamId, snapshot.throughSequence,
    snapshot.aggregateVersion, snapshot.payloadSha256].join("\n");
}

export async function signSnapshotV1<T>(
  input: Omit<SnapshotEnvelopeV1<T>, "payloadSha256" | "mac">,
  keys: ChannelKeyProvider,
): Promise<SnapshotEnvelopeV1<T>> {
  if (input.schemaVersion !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.streamId)
    || sequence(input.throughSequence, true) !== sequence(input.aggregateVersion, true)
    || typeof input.payload !== "object" || input.payload === null || Array.isArray(input.payload)) {
    throw new SnapshotRecoveryError("snapshot_invalid");
  }
  const payloadSha256 = payloadDigest(input.payload);
  const current = (await keys.getChannelKeys()).current;
  if (!(current.secret instanceof Uint8Array) || current.secret.byteLength < 32) {
    throw new SnapshotRecoveryError("snapshot_invalid");
  }
  const unsigned = { ...input, payloadSha256 };
  return { ...unsigned, mac: createHmac("sha256", current.secret).update(canonicalSnapshot(unsigned)).digest("base64url") };
}

export class SnapshotMacVerifier implements SnapshotVerifier {
  constructor(private readonly keys: ChannelKeyProvider) {}

  async verify(snapshot: SnapshotEnvelopeV1): Promise<boolean> {
    try {
      const supplied = Buffer.from(snapshot.mac, "base64url");
      if (supplied.byteLength !== 32 || supplied.toString("base64url") !== snapshot.mac) return false;
      const keys = await this.keys.getChannelKeys();
      return [keys.current, keys.next].filter((key) => key !== undefined).some((key) => {
        if (!(key.secret instanceof Uint8Array) || key.secret.byteLength < 32) return false;
        const expected = createHmac("sha256", key.secret)
          .update(canonicalSnapshot(snapshot)).digest();
        return timingSafeEqual(expected, supplied);
      });
    } catch { return false; }
  }
}

export class MySqlSnapshotRepository implements SnapshotRepository {
  constructor(private readonly pool: Pick<Pool, "execute">, private readonly keys?: ChannelKeyProvider) {}

  async canConsume(input: { serverId: string; streamId: string }): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 AS allowed FROM character_event_streams stream
       JOIN game_connections binding ON binding.character_id = stream.character_id
       JOIN skymp_servers server ON server.id = binding.server_id
       WHERE stream.id = ? AND binding.server_id = ? AND binding.state = 'active'
         AND binding.expires_at > UTC_TIMESTAMP(6) AND server.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM bridge_stream_recovery recovery WHERE recovery.stream_id = stream.id)
       LIMIT 1`,
      [uuidToBuffer(input.streamId), uuidToBuffer(input.serverId)],
    );
    return rows.length === 1;
  }

  async getRecoveryState(streamId: string): Promise<"quarantined" | "closed" | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT recovery_state FROM bridge_stream_recovery WHERE stream_id = ? LIMIT 1",
      [uuidToBuffer(streamId)],
    );
    const state = rows[0]?.recovery_state;
    if (state === undefined) return null;
    if (state !== "quarantined" && state !== "closed") throw new SnapshotRecoveryError("snapshot_invalid");
    return state;
  }

  async loadLatest(input: { streamId: string }): Promise<SnapshotEnvelopeV1 | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT stream_id, schema_version, through_sequence, aggregate_version,
          payload, payload_digest, snapshot_mac
       FROM bridge_snapshots snapshot WHERE stream_id = ? AND schema_version = 1
         AND through_sequence IS NOT NULL AND aggregate_version IS NOT NULL AND snapshot_mac IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM bridge_stream_recovery recovery WHERE recovery.stream_id = snapshot.stream_id)
       ORDER BY through_sequence DESC, created_at DESC LIMIT 1`,
      [uuidToBuffer(input.streamId)],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      schemaVersion: 1,
      streamId: bufferToUuid(row.stream_id as Uint8Array),
      throughSequence: String(row.through_sequence),
      aggregateVersion: String(row.aggregate_version),
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) as unknown : row.payload,
      payloadSha256: Buffer.from(row.payload_digest as Uint8Array).toString("hex"),
      mac: Buffer.from(row.snapshot_mac as Uint8Array).toString("base64url"),
    };
  }

  async store<T>(input: {
    id: string;
    streamId: string;
    throughSequence: string;
    aggregateVersion: string;
    payload: T;
    createdAt: Date;
  }): Promise<SnapshotEnvelopeV1<T>> {
    if (!this.keys || !(input.createdAt instanceof Date) || !Number.isFinite(input.createdAt.getTime())) {
      throw new SnapshotRecoveryError("snapshot_invalid");
    }
    const snapshot = await signSnapshotV1({
      schemaVersion: 1,
      streamId: input.streamId,
      throughSequence: input.throughSequence,
      aggregateVersion: input.aggregateVersion,
      payload: input.payload,
    }, this.keys);
    await this.pool.execute(
      `INSERT INTO bridge_snapshots (
         id, stream_id, snapshot_version, schema_version, through_sequence, aggregate_version,
         payload, payload_digest, snapshot_mac, created_at
       ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      [uuidToBuffer(input.id), uuidToBuffer(input.streamId), input.aggregateVersion,
        input.throughSequence, input.aggregateVersion, JSON.stringify(snapshot.payload),
        Buffer.from(snapshot.payloadSha256, "hex"), Buffer.from(snapshot.mac, "base64url"), input.createdAt],
    );
    return snapshot;
  }
}

export class MySqlSnapshotReplay implements SnapshotReplay {
  readonly #replay: MySqlReplayRepository;
  constructor(pool: Pool) { this.#replay = new MySqlReplayRepository(pool); }
  async loadAfterSnapshot(input: { serverId: string; streamId: string; afterSequence: string; limit: number }) {
    return (await this.#replay.readPage({
      serverId: input.serverId,
      streamId: input.streamId,
      expectedSequence: BigInt(input.afterSequence) + 1n,
      limit: input.limit,
    })).events;
  }
}

export class SnapshotRecoveryError extends Error {
  constructor(readonly code: "snapshot_denied" | "snapshot_unavailable" | "snapshot_stale" | "snapshot_invalid") {
    super(code);
    this.name = "SnapshotRecoveryError";
  }
}

function sequence(value: string, allowZero: boolean): bigint {
  try {
    const parsed = BigInt(value);
    if (!sequencePattern.test(value) || parsed > maxUint64 || (!allowZero && parsed === 0n) || parsed.toString() !== value) {
      throw new Error();
    }
    return parsed;
  } catch {
    throw new SnapshotRecoveryError("snapshot_invalid");
  }
}

function validSnapshotShape(value: SnapshotEnvelopeV1, streamId: string): boolean {
  if (
    value.schemaVersion !== 1 || value.streamId !== streamId ||
    typeof value.payloadSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(value.payloadSha256) ||
    typeof value.mac !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(value.mac) ||
    typeof value.payload !== "object" || value.payload === null || Array.isArray(value.payload)
  ) return false;
  const actualDigest = payloadDigest(value.payload);
  return actualDigest === value.payloadSha256;
}

export class AuthoritativeSnapshotProvider implements SnapshotProvider {
  constructor(private readonly dependencies: {
    repository: SnapshotRepository;
    replay: SnapshotReplay;
    verifier: SnapshotVerifier;
  }) {}

  async recover(input: { serverId: string; streamId: string; expectedSequence: string; limit?: number }): Promise<{
    snapshot: SnapshotEnvelopeV1;
    events: AuthoritativeEvent[];
  }> {
    const expected = sequence(input.expectedSequence, false);
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new SnapshotRecoveryError("snapshot_invalid");
    if (!await this.dependencies.repository.canConsume(input)) throw new SnapshotRecoveryError("snapshot_denied");
    if (await this.dependencies.repository.getRecoveryState?.(input.streamId)) {
      throw new SnapshotRecoveryError("snapshot_denied");
    }
    const snapshot = await this.dependencies.repository.loadLatest({ streamId: input.streamId });
    if (!snapshot) throw new SnapshotRecoveryError("snapshot_unavailable");
    if (!validSnapshotShape(snapshot, input.streamId) || !await this.dependencies.verifier.verify(snapshot)) {
      throw new SnapshotRecoveryError("snapshot_invalid");
    }
    const through = sequence(snapshot.throughSequence, true);
    sequence(snapshot.aggregateVersion, true);
    if (through < expected) throw new SnapshotRecoveryError("snapshot_stale");
    const events = await this.dependencies.replay.loadAfterSnapshot({
      serverId: input.serverId,
      streamId: input.streamId,
      afterSequence: snapshot.throughSequence,
      limit,
    });
    let next = through + 1n;
    for (const event of events) {
      if (!isAuthoritativeEvent(event) || event.streamId !== input.streamId || BigInt(event.sequence) !== next) {
        throw new SnapshotRecoveryError("snapshot_invalid");
      }
      next += 1n;
    }
    return { snapshot, events };
  }
}
