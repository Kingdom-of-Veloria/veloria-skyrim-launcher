import type { Pool, RowDataPacket } from "mysql2/promise";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { isAuthoritativeEvent, type AuthoritativeEvent } from "./event-contract.js";
import type { BridgeTelemetry } from "../observability/metrics.js";

const positiveSequencePattern = /^[1-9][0-9]{0,19}$/u;
const maxUint64 = 18_446_744_073_709_551_615n;

export interface ReplayRepository {
  canConsume(input: { serverId: string; streamId: string }): Promise<boolean>;
  getCursor(input: { serverId: string; streamId: string }): Promise<bigint>;
  getRecoveryState?(streamId: string): Promise<"quarantined" | "closed" | null>;
  hasActiveSnapshotRecovery?(input: { serverId: string; streamId: string }): Promise<boolean>;
  readPage(input: {
    serverId: string;
    streamId: string;
    expectedSequence: bigint;
    limit: number;
  }): Promise<{ events: AuthoritativeEvent[]; nextSequence: bigint }>;
  listConsumerStreams(serverId: string): Promise<Array<{ streamId: string; acknowledgedSequence: bigint }>>;
}

export class ReplayError extends Error {
  readonly code: "replay_denied" | "replay_gap" | "replay_invalid";

  constructor(code: ReplayError["code"]) {
    super(code);
    this.name = "ReplayError";
    this.code = code;
  }
}

function parseSequence(value: string): bigint {
  try {
    const parsed = BigInt(value);
    if (!positiveSequencePattern.test(value) || parsed > maxUint64 || parsed.toString() !== value) throw new Error();
    return parsed;
  } catch {
    throw new ReplayError("replay_invalid");
  }
}

export class ReplayService {
  constructor(private readonly repository: ReplayRepository, private readonly instrumentation?: {
    telemetry: BridgeTelemetry; environment: "development" | "test" | "production";
  }) {}

  async loadPage(input: {
    serverId: string;
    streamId: string;
    expectedSequence: string;
    limit?: number;
  }): Promise<AuthoritativeEvent[]> {
    const expected = parseSequence(input.expectedSequence);
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new ReplayError("replay_invalid");
    if (!await this.repository.canConsume(input)) throw new ReplayError("replay_denied");
    if (await this.repository.getRecoveryState?.(input.streamId)) throw new ReplayError("replay_gap");
    if (await this.repository.hasActiveSnapshotRecovery?.(input)) throw new ReplayError("replay_gap");
    const cursor = await this.repository.getCursor(input);
    if (expected > cursor + 1n) throw new ReplayError("replay_gap");
    const page = await this.repository.readPage({ ...input, expectedSequence: expected, limit });
    let sequence = expected;
    for (const event of page.events) {
      if (event.streamId !== input.streamId || BigInt(event.sequence) !== sequence || !isAuthoritativeEvent(event)) {
        throw new ReplayError("replay_gap");
      }
      sequence += 1n;
    }
    if (page.events.length === 0 && expected < page.nextSequence) throw new ReplayError("replay_gap");
    this.instrumentation?.telemetry.observe("replay_total", 1, { environment: this.instrumentation.environment });
    return page.events;
  }

  async resume(serverId: string): Promise<Array<{
    streamId: string;
    expectedSequence: string;
    events: AuthoritativeEvent[];
  }>> {
    const streams = await this.repository.listConsumerStreams(serverId);
    const pages = [];
    for (const stream of streams) {
      const expectedSequence = (stream.acknowledgedSequence + 1n).toString();
      pages.push({
        streamId: stream.streamId,
        expectedSequence,
        events: await this.loadPage({ serverId, streamId: stream.streamId, expectedSequence, limit: 100 }),
      });
    }
    return pages;
  }
}

export function authoritativeEventFromRow(row: RowDataPacket): AuthoritativeEvent {
  const payload = typeof row.payload === "string" ? JSON.parse(row.payload) as unknown : row.payload;
  const event = {
    eventId: bufferToUuid(row.id as Uint8Array),
    streamId: bufferToUuid(row.stream_id as Uint8Array),
    sequence: String(row.sequence_number),
    schemaVersion: Number(row.schema_version),
    eventType: row.event_type,
    createdAt: (row.created_at as Date).toISOString(),
    payload,
    payloadSha256: Buffer.from(row.payload_digest as Uint8Array).toString("hex"),
    keyVersion: row.event_key_version,
    mac: Buffer.from(row.event_mac as Uint8Array).toString("base64url"),
  };
  if (!isAuthoritativeEvent(event)) throw new ReplayError("replay_gap");
  return event;
}

export class MySqlReplayRepository implements ReplayRepository {
  constructor(private readonly pool: Pick<Pool, "execute">) {}

  async canConsume(input: { serverId: string; streamId: string }): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 AS allowed
       FROM character_event_streams stream
       JOIN game_connections binding ON binding.character_id = stream.character_id
       JOIN skymp_servers server ON server.id = binding.server_id
       WHERE stream.id = ? AND binding.server_id = ? AND binding.state = 'active'
         AND binding.expires_at > UTC_TIMESTAMP(6) AND server.status = 'active'
       LIMIT 1`,
      [uuidToBuffer(input.streamId), uuidToBuffer(input.serverId)],
    );
    return rows.length === 1;
  }

  async getCursor(input: { serverId: string; streamId: string }): Promise<bigint> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
    );
    return rows[0] ? BigInt(String(rows[0].acknowledged_sequence)) : 0n;
  }

  async getRecoveryState(streamId: string): Promise<"quarantined" | "closed" | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT recovery_state FROM bridge_stream_recovery WHERE stream_id = ? LIMIT 1",
      [uuidToBuffer(streamId)],
    );
    const state = rows[0]?.recovery_state;
    if (state === undefined) return null;
    if (state !== "quarantined" && state !== "closed") throw new ReplayError("replay_gap");
    return state;
  }

  async hasActiveSnapshotRecovery(input: { serverId: string; streamId: string }): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 AS active FROM bridge_snapshot_recoveries
       WHERE server_id = ? AND stream_id = ? AND expires_at > UTC_TIMESTAMP(6) LIMIT 1`,
      [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
    );
    return rows.length === 1;
  }

  async readPage(input: {
    serverId: string;
    streamId: string;
    expectedSequence: bigint;
    limit: number;
  }): Promise<{ events: AuthoritativeEvent[]; nextSequence: bigint }> {
    const [streamRows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT next_sequence FROM character_event_streams WHERE id = ?",
      [uuidToBuffer(input.streamId)],
    );
    if (!streamRows[0]) throw new ReplayError("replay_denied");
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT event.id, event.stream_id, event.sequence_number, event.event_type, event.schema_version,
         event.payload, event.payload_digest, event.event_key_version, event.event_mac, event.created_at
       FROM outbox_events event
       LEFT JOIN bridge_stream_recovery recovery ON recovery.stream_id = event.stream_id
       WHERE event.stream_id = ? AND event.sequence_number >= ?
         AND event.event_key_version IS NOT NULL AND event.event_mac IS NOT NULL
         AND recovery.stream_id IS NULL
       ORDER BY sequence_number LIMIT ?`,
      [uuidToBuffer(input.streamId), input.expectedSequence.toString(), input.limit],
    );
    return { events: rows.map(authoritativeEventFromRow), nextSequence: BigInt(String(streamRows[0].next_sequence)) };
  }

  async listConsumerStreams(serverId: string): Promise<Array<{ streamId: string; acknowledgedSequence: bigint }>> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT DISTINCT stream.id AS stream_id, COALESCE(consumer_cursor.acknowledged_sequence, 0) AS acknowledged_sequence
       FROM game_connections binding
       JOIN character_event_streams stream ON stream.character_id = binding.character_id
       LEFT JOIN event_consumer_cursors consumer_cursor
         ON consumer_cursor.server_id = binding.server_id AND consumer_cursor.stream_id = stream.id
       WHERE binding.server_id = ? AND binding.state = 'active' AND binding.expires_at > UTC_TIMESTAMP(6)
       ORDER BY stream.id`,
      [uuidToBuffer(serverId)],
    );
    return rows.map((row) => ({
      streamId: bufferToUuid(row.stream_id as Uint8Array),
      acknowledgedSequence: BigInt(String(row.acknowledged_sequence)),
    }));
  }
}
