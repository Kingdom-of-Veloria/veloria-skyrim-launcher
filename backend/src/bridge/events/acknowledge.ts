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
      const [access] = await connection.execute<RowDataPacket[]>(
        `SELECT 1 AS allowed
         FROM character_event_streams stream
         JOIN game_connections binding ON binding.character_id = stream.character_id
         WHERE stream.id = ? AND binding.server_id = ? AND binding.state = 'active'
           AND binding.expires_at > UTC_TIMESTAMP(6)
         LIMIT 1 FOR UPDATE`,
        [uuidToBuffer(input.streamId), uuidToBuffer(input.serverId)],
      );
      if (!access[0]) throw new AcknowledgementError();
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
