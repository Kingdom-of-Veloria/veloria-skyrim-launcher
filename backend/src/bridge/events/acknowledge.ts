import type { Pool, RowDataPacket } from "mysql2/promise";
import { uuidToBuffer } from "../../db/uuid.js";
import { withTransaction } from "../../db/transaction.js";
import { acknowledgeEventSequence } from "../repositories/events.js";
import {
  completeEventLease,
  releaseEventLease,
  type ClaimedAuthoritativeEvent,
} from "./claim-events.js";

const uint64Pattern = /^(0|[1-9][0-9]{0,19})$/u;
const maxUint64 = 18_446_744_073_709_551_615n;

export interface AcknowledgementRepository {
  getCursor(input: { serverId: string; streamId: string }): Promise<bigint>;
  advanceCursor(input: {
    serverId: string;
    streamId: string;
    acknowledgedSequence: bigint;
    updatedAt: Date;
    claims?: readonly ClaimedAuthoritativeEvent[];
  }): Promise<void>;
  releaseClaims?(input: { claims: readonly ClaimedAuthoritativeEvent[] }): Promise<void>;
}

export class AcknowledgementError extends Error {
  readonly code = "acknowledgement_invalid";

  constructor() {
    super("acknowledgement_invalid");
    this.name = "AcknowledgementError";
  }
}

function sequence(value: string): bigint {
  try {
    const parsed = BigInt(value);
    if (!uint64Pattern.test(value) || parsed > maxUint64 || parsed.toString() !== value) throw new Error();
    return parsed;
  } catch {
    throw new AcknowledgementError();
  }
}

export class AcknowledgementService {
  constructor(private readonly repository: AcknowledgementRepository) {}

  async acknowledge(input: {
    serverId: string;
    streamId: string;
    sequence: string;
    deliveredThrough: string;
    deliveredFrom: string;
    updatedAt: Date;
    claims?: readonly ClaimedAuthoritativeEvent[];
  }): Promise<string> {
    const acknowledged = sequence(input.sequence);
    const deliveredThrough = sequence(input.deliveredThrough);
    const deliveredFrom = sequence(input.deliveredFrom);
    const current = await this.repository.getCursor(input);
    if (acknowledged <= current) {
      if (input.claims && input.claims.length > 0) {
        await this.repository.advanceCursor({ ...input, acknowledgedSequence: current });
      }
      return current.toString();
    }
    if (deliveredFrom > current + 1n || acknowledged > deliveredThrough) throw new AcknowledgementError();
    await this.repository.advanceCursor({ ...input, acknowledgedSequence: acknowledged });
    return acknowledged.toString();
  }

  async getCursor(input: { serverId: string; streamId: string }): Promise<string> {
    return (await this.repository.getCursor(input)).toString();
  }

  async release(claims: readonly ClaimedAuthoritativeEvent[]): Promise<void> {
    if (claims.length > 0) await this.repository.releaseClaims?.({ claims });
  }
}

export class MySqlAcknowledgementRepository implements AcknowledgementRepository {
  constructor(private readonly pool: Pool) {}

  async getCursor(input: { serverId: string; streamId: string }): Promise<bigint> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
    );
    return rows[0] ? BigInt(String(rows[0].acknowledged_sequence)) : 0n;
  }

  async advanceCursor(input: {
    serverId: string;
    streamId: string;
    acknowledgedSequence: bigint;
    updatedAt: Date;
    claims?: readonly ClaimedAuthoritativeEvent[];
  }): Promise<void> {
    await withTransaction(this.pool, async (connection) => {
      const [servers] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE",
        [uuidToBuffer(input.serverId)],
      );
      if (!servers[0]) throw new AcknowledgementError();
      const [bindings] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM game_connections
         WHERE character_id = (SELECT character_id FROM character_event_streams WHERE id = ?)
           AND server_id = ? AND state = 'active' AND expires_at > UTC_TIMESTAMP(6)
         LIMIT 1 FOR UPDATE`,
        [uuidToBuffer(input.streamId), uuidToBuffer(input.serverId)],
      );
      if (!bindings[0]) throw new AcknowledgementError();
      const [streams] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM character_event_streams WHERE id = ? LIMIT 1 FOR UPDATE",
        [uuidToBuffer(input.streamId)],
      );
      if (!streams[0]) throw new AcknowledgementError();
      await connection.execute(
        `DELETE FROM bridge_snapshot_recoveries
         WHERE server_id = ? AND stream_id = ? AND expires_at <= ?`,
        [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId), input.updatedAt],
      );
      const [snapshotRecovery] = await connection.execute<RowDataPacket[]>(
        `SELECT 1 AS active FROM bridge_snapshot_recoveries
         WHERE server_id = ? AND stream_id = ? LIMIT 1 FOR UPDATE`,
        [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
      );
      if (snapshotRecovery[0]) throw new AcknowledgementError();
      for (const claim of input.claims ?? []) {
        if (
          claim.event.streamId !== input.streamId ||
          BigInt(claim.event.sequence) > input.acknowledgedSequence ||
          !await completeEventLease(connection, {
            eventId: claim.event.eventId,
            leaseOwner: claim.leaseOwner,
            leaseToken: claim.leaseToken,
            deliveryAttempts: claim.deliveryAttempts,
          })
        ) throw new AcknowledgementError();
      }
      await acknowledgeEventSequence(
        connection,
        input.serverId,
        input.streamId,
        input.acknowledgedSequence,
        input.updatedAt,
      );
    });
  }

  async releaseClaims(input: { claims: readonly ClaimedAuthoritativeEvent[] }): Promise<void> {
    await withTransaction(this.pool, async (connection) => {
      for (const claim of input.claims) {
        await releaseEventLease(connection, {
          eventId: claim.event.eventId,
          leaseOwner: claim.leaseOwner,
          leaseToken: claim.leaseToken,
          deliveryAttempts: claim.deliveryAttempts,
          retryDelaySeconds: 0,
        });
      }
    });
  }
}
