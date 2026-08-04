import { createHmac } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { consumeGameTicketInTransaction } from "../../repositories/tickets.js";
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
        let transactionNow = startedAt;
        const ticket = await consumeGameTicketInTransaction(connection, {
          ticketDigest: digest,
          audience: this.options.audience,
          environment: this.options.environment,
          now: startedAt,
          consumedByServerId: input.server.id,
          actorReference: input.actorReference,
          audit: () => ({
            id: this.options.random.uuidV7(),
            correlationId: this.options.random.uuidV7(),
            sourceHash: null,
          }),
          prepare: async () => {
            const [serverRows] = await connection.execute<RowDataPacket[]>(
              `SELECT environment, status, capabilities
               FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE`,
              [uuidToBuffer(input.server.id)],
            );
            const server = serverRows[0];
            if (serverRows.length !== 1 || !server) throw new SkyMpAdmissionError("admission_denied");

            transactionNow = this.options.clock.now();
            if (!(transactionNow instanceof Date) || Number.isNaN(transactionNow.getTime())) {
              throw new SkyMpAdmissionError("admission_unavailable");
            }
            requireTrustedContext(input, transactionNow);
            const capabilities = parseCapabilities(server.capabilities);
            if (
              input.server.environment !== this.options.environment ||
              server.environment !== this.options.environment || server.status !== "active" ||
              !capabilities.includes("admission")
            ) throw new SkyMpAdmissionError("admission_denied");
            return transactionNow;
          },
          beforeConsume: async (now) => {
            await createSecurityNonce(connection, {
              id: this.options.random.uuidV7(),
              serverId: input.server.id,
              nonceDigest: input.server.nonceDigest,
              expiresAt: input.server.nonceExpiresAt,
              createdAt: now,
            });
          },
        });
        if (!ticket) throw new SkyMpAdmissionError("admission_denied");

        const accountId = ticket.accountId;
        const ticketId = ticket.ticketId;
        const accountIdBytes = uuidToBuffer(accountId);
        const expiresAt = ticket.expiresAt;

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
        return {
          bindingId,
          character: { id: accountId, displayName: ticket.displayName },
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
