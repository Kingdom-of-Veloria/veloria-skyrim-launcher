import { createHmac } from "node:crypto";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { approvedGameTicketAudience } from "../../security/game-ticket-policy.js";
import { createGameConnection } from "../repositories/connections.js";
import { createCharacterEventStream } from "../repositories/events.js";
import { createSecurityNonce } from "../repositories/nonces.js";
import type { AuthenticatedSkyMpServer } from "../security/hmac.js";
import type { BridgeClock, BridgeRandom } from "../types.js";
import {
  closeOwnedSkyMpConnection,
  ConnectionBindingError,
  type CloseSkyMpConnectionInput,
} from "./connection-binding.js";

const credentialPattern = /^[A-Za-z0-9_-]{43}$/u;
const ticketDomain = "veloria:game-ticket:v1\0";

export class SkyMpAdmissionError extends Error {
  constructor(readonly code: "admission_denied" | "admission_unavailable" | "connection_not_found") {
    super(code);
    this.name = "SkyMpAdmissionError";
  }
}

export interface ConsumeSkyMpTicketInput {
  ticket: string;
  actorReference: string;
  server: AuthenticatedSkyMpServer;
}

export interface SkyMpAdmissionView {
  bindingId: string;
  character: { id: string; displayName: string };
  expiresAt: string;
  eventStreamId: string;
}

export interface SkyMpAdmissionService {
  consume(input: ConsumeSkyMpTicketInput): Promise<SkyMpAdmissionView>;
  close(input: CloseSkyMpConnectionInput): Promise<void>;
}

function databaseCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function dateValue(value: unknown): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new SkyMpAdmissionError("admission_unavailable");
  }
  return value;
}

function bigintValue(value: unknown): bigint {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    throw new SkyMpAdmissionError("admission_unavailable");
  }
  try {
    return BigInt(value);
  } catch {
    throw new SkyMpAdmissionError("admission_unavailable");
  }
}

function audienceValue(value: unknown): Buffer {
  if (!(value instanceof Uint8Array)) throw new SkyMpAdmissionError("admission_unavailable");
  return Buffer.from(value);
}

function ticketDigest(ticket: string, key: Uint8Array): Buffer {
  return createHmac("sha256", key).update(ticketDomain, "utf8").update(ticket, "utf8").digest();
}

function parseCapabilities(value: unknown): readonly string[] {
  let parsed: unknown;
  try {
    parsed = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    throw new SkyMpAdmissionError("admission_unavailable");
  }
  if (
    typeof parsed !== "object" || parsed === null || Array.isArray(parsed) ||
    (parsed as { version?: unknown }).version !== 1 ||
    !Array.isArray((parsed as { allowed?: unknown }).allowed)
  ) throw new SkyMpAdmissionError("admission_unavailable");
  return (parsed as { allowed: unknown[] }).allowed.filter((item): item is string => typeof item === "string");
}

function requireTrustedContext(input: ConsumeSkyMpTicketInput, now: Date): void {
  if (
    !input.server.capabilities.includes("admission") ||
    !(input.server.requestDigest instanceof Uint8Array) || input.server.requestDigest.byteLength !== 32 ||
    !(input.server.nonceDigest instanceof Uint8Array) || input.server.nonceDigest.byteLength !== 32 ||
    !(input.server.requestTimestamp instanceof Date) || Number.isNaN(input.server.requestTimestamp.getTime()) ||
    !(input.server.nonceExpiresAt instanceof Date) || Number.isNaN(input.server.nonceExpiresAt.getTime()) ||
    input.server.nonceExpiresAt.getTime() <= now.getTime()
  ) throw new SkyMpAdmissionError("admission_denied");
}

export class MySqlSkyMpAdmissionService implements SkyMpAdmissionService {
  readonly #ticketDigestKey: Buffer;

  constructor(private readonly options: {
    pool: Pool;
    clock: BridgeClock;
    random: BridgeRandom;
    ticketDigestKey: Uint8Array;
    audience: string;
    environment: "development" | "test" | "production";
  }) {
    if (
      !(options.ticketDigestKey instanceof Uint8Array) || options.ticketDigestKey.byteLength !== 32 ||
      approvedGameTicketAudience(options.environment) !== options.audience
    ) throw new Error("skymp_admission_configuration_invalid");
    this.#ticketDigestKey = Buffer.from(options.ticketDigestKey);
  }

  async consume(input: ConsumeSkyMpTicketInput): Promise<SkyMpAdmissionView> {
    if (!credentialPattern.test(input.ticket)) throw new SkyMpAdmissionError("admission_denied");
    const startedAt = this.options.clock.now();
    if (!(startedAt instanceof Date) || Number.isNaN(startedAt.getTime())) {
      throw new SkyMpAdmissionError("admission_unavailable");
    }
    requireTrustedContext(input, startedAt);
    const digest = ticketDigest(input.ticket, this.#ticketDigestKey);
    try {
      return await withTransaction(this.options.pool, async (connection) => {
        const [candidateRows] = await connection.execute<RowDataPacket[]>(
          "SELECT account_id FROM game_tickets WHERE ticket_digest = ? LIMIT 2",
          [digest],
        );
        if (candidateRows.length !== 1 || !candidateRows[0] || !(candidateRows[0].account_id instanceof Uint8Array)) {
          throw new SkyMpAdmissionError("admission_denied");
        }
        const accountIdBytes = Buffer.from(candidateRows[0].account_id);

        const [accountRows] = await connection.execute<RowDataPacket[]>(
          `SELECT id, character_name_display, auth_version, state, email_verified_at,
                  game_ready, whitelist_state
           FROM accounts WHERE id = ? LIMIT 1 FOR UPDATE`,
          [accountIdBytes],
        );
        const account = accountRows[0];
        if (accountRows.length !== 1 || !account) throw new SkyMpAdmissionError("admission_denied");

        const [ticketRows] = await connection.execute<RowDataPacket[]>(
          `SELECT id, account_id, auth_version, purpose, audience, environment,
                  expires_at, consumed_at, created_at
           FROM game_tickets
           WHERE ticket_digest = ? AND account_id = ? LIMIT 1 FOR UPDATE`,
          [digest, accountIdBytes],
        );
        const ticket = ticketRows[0];
        if (ticketRows.length !== 1 || !ticket) throw new SkyMpAdmissionError("admission_denied");

        const [serverRows] = await connection.execute<RowDataPacket[]>(
          `SELECT environment, status, capabilities
           FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE`,
          [uuidToBuffer(input.server.id)],
        );
        const server = serverRows[0];
        if (serverRows.length !== 1 || !server) throw new SkyMpAdmissionError("admission_denied");

        const transactionNow = this.options.clock.now();
        if (!(transactionNow instanceof Date) || Number.isNaN(transactionNow.getTime())) {
          throw new SkyMpAdmissionError("admission_unavailable");
        }
        requireTrustedContext(input, transactionNow);

        const expiresAt = dateValue(ticket.expires_at);
        const createdAt = dateValue(ticket.created_at);
        const expectedAudience = Buffer.from(this.options.audience, "utf8");
        const capabilities = parseCapabilities(server.capabilities);
        if (
          ticket.consumed_at !== null || ticket.purpose !== "admission" ||
          !audienceValue(ticket.audience).equals(expectedAudience) ||
          ticket.environment !== this.options.environment || input.server.environment !== this.options.environment ||
          server.environment !== this.options.environment || server.status !== "active" ||
          !capabilities.includes("admission") ||
          expiresAt.getTime() <= transactionNow.getTime() ||
          expiresAt.getTime() - createdAt.getTime() < 1_000 ||
          expiresAt.getTime() - createdAt.getTime() > 60_000 ||
          account.state !== "active" || !(account.email_verified_at instanceof Date) ||
          account.game_ready !== 1 || account.whitelist_state !== "approved" ||
          bigintValue(ticket.auth_version) !== bigintValue(account.auth_version)
        ) throw new SkyMpAdmissionError("admission_denied");

        const accountId = bufferToUuid(accountIdBytes);
        const ticketId = bufferToUuid(ticket.id);
        await createSecurityNonce(connection, {
          id: this.options.random.uuidV7(),
          serverId: input.server.id,
          nonceDigest: input.server.nonceDigest,
          expiresAt: input.server.nonceExpiresAt,
          createdAt: transactionNow,
        });
        const [consumeResult] = await connection.execute<ResultSetHeader>(
          `UPDATE game_tickets
           SET consumed_at = ?, consumed_by_server_id = ?, consumed_actor_reference = ?
           WHERE id = ? AND consumed_at IS NULL`,
          [transactionNow, uuidToBuffer(input.server.id), input.actorReference, uuidToBuffer(ticketId)],
        );
        if (consumeResult.affectedRows !== 1) throw new SkyMpAdmissionError("admission_denied");

        const [streamRows] = await connection.execute<RowDataPacket[]>(
          `SELECT id FROM character_event_streams
           WHERE character_id = ? AND stream_kind = 'character' LIMIT 1 FOR UPDATE`,
          [accountIdBytes],
        );
        let eventStreamId: string;
        if (streamRows.length === 0) {
          eventStreamId = this.options.random.uuidV7();
          await createCharacterEventStream(connection, {
            id: eventStreamId,
            characterId: accountId,
            streamKind: "character",
            nextSequence: 1n,
            createdAt: transactionNow,
            updatedAt: transactionNow,
          });
        } else if (streamRows.length === 1 && streamRows[0]?.id instanceof Uint8Array) {
          eventStreamId = bufferToUuid(streamRows[0].id);
        } else {
          throw new SkyMpAdmissionError("admission_unavailable");
        }

        const bindingId = this.options.random.uuidV7();
        await createGameConnection(connection, {
          id: bindingId,
          serverId: input.server.id,
          accountId,
          characterId: accountId,
          gameTicketId: ticketId,
          actorReference: input.actorReference,
          state: "active",
          version: 1n,
          createdAt: transactionNow,
          expiresAt,
          closedAt: null,
        });
        if (typeof account.character_name_display !== "string") {
          throw new SkyMpAdmissionError("admission_unavailable");
        }
        return {
          bindingId,
          character: { id: accountId, displayName: account.character_name_display },
          expiresAt: expiresAt.toISOString(),
          eventStreamId,
        };
      });
    } catch (error) {
      if (error instanceof SkyMpAdmissionError) throw error;
      if (databaseCode(error) === "ER_DUP_ENTRY") throw new SkyMpAdmissionError("admission_denied");
      throw new SkyMpAdmissionError("admission_unavailable");
    }
  }

  async close(input: CloseSkyMpConnectionInput): Promise<void> {
    try {
      await closeOwnedSkyMpConnection(this.options, input);
    } catch (error) {
      if (error instanceof ConnectionBindingError && error.code === "connection_not_found") {
        throw new SkyMpAdmissionError("connection_not_found");
      }
      throw new SkyMpAdmissionError("admission_unavailable");
    }
  }
}
