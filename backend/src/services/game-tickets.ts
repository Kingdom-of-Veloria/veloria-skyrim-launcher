import { createHmac } from "node:crypto";
import type { BridgeClock, BridgeRandom } from "../bridge/types.js";
import type {
  TicketEnvironment,
  TicketRepository,
  TicketClaims,
} from "../repositories/tickets.js";
import { reduceAuditSource } from "./audit.js";
import { approvedGameTicketAudience } from "../security/game-ticket-policy.js";

const accessDomain = "veloria:launcher-access:v1\0";
const ticketDomain = "veloria:game-ticket:v1\0";
const credentialPattern = /^[A-Za-z0-9_-]{43}$/u;

export interface GameTicketView {
  readonly ticket: string;
  readonly expiresIn: number;
}

export class GameTicketError extends Error {
  constructor(readonly code:
    | "authentication_failed"
    | "account_not_ready"
    | "ticket_unavailable"
  ) {
    super(code);
    this.name = "GameTicketError";
  }
}

function configurationInvalid(): never {
  throw new Error("game_ticket_configuration_invalid");
}

function digest(value: string, key: Uint8Array, domain: string): Buffer {
  return createHmac("sha256", key).update(domain, "utf8").update(value, "utf8").digest();
}

function credential(random: BridgeRandom): string {
  const bytes = random.bytes(32);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) {
    throw new GameTicketError("ticket_unavailable");
  }
  return Buffer.from(bytes).toString("base64url");
}

export class GameTicketService {
  readonly #accessDigestKey: Buffer;
  readonly #ticketDigestKey: Buffer;
  readonly #auditSourceDigestKey: Buffer;

  constructor(private readonly options: {
    tickets: TicketRepository;
    clock: BridgeClock;
    random: BridgeRandom;
    accessDigestKey: Uint8Array;
    ticketDigestKey: Uint8Array;
    auditSourceDigestKey: Uint8Array;
    audience: string;
    environment: TicketEnvironment;
    lifetimeSeconds: number;
  }) {
    if (
      !(options.accessDigestKey instanceof Uint8Array) || options.accessDigestKey.byteLength !== 32 ||
      !(options.ticketDigestKey instanceof Uint8Array) || options.ticketDigestKey.byteLength !== 32 ||
      !(options.auditSourceDigestKey instanceof Uint8Array) || options.auditSourceDigestKey.byteLength !== 32 ||
      options.audience !== approvedGameTicketAudience(options.environment) ||
      !Number.isSafeInteger(options.lifetimeSeconds) || options.lifetimeSeconds < 1 || options.lifetimeSeconds > 60 ||
      !["development", "test", "production"].includes(options.environment)
    ) configurationInvalid();
    this.#accessDigestKey = Buffer.from(options.accessDigestKey);
    this.#ticketDigestKey = Buffer.from(options.ticketDigestKey);
    this.#auditSourceDigestKey = Buffer.from(options.auditSourceDigestKey);
  }

  async issue(accessToken: string, source: string): Promise<GameTicketView> {
    if (typeof accessToken !== "string" || !credentialPattern.test(accessToken)) {
      throw new GameTicketError("authentication_failed");
    }
    try {
      const now = this.options.clock.now();
      if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("clock_invalid");
      const ticket = credential(this.options.random);
      if (ticket === accessToken) throw new GameTicketError("ticket_unavailable");
      const result = await this.options.tickets.issue({
        id: this.options.random.uuidV7(),
        accessDigest: digest(accessToken, this.#accessDigestKey, accessDomain),
        ticketDigest: digest(ticket, this.#ticketDigestKey, ticketDomain),
        purpose: "admission",
        audience: this.options.audience,
        environment: this.options.environment,
        expiresAt: new Date(now.getTime() + this.options.lifetimeSeconds * 1_000),
        createdAt: now,
        audit: {
          id: this.options.random.uuidV7(),
          correlationId: this.options.random.uuidV7(),
          sourceHash: reduceAuditSource(source, this.#auditSourceDigestKey),
        },
      });
      if (result === "invalid_access") throw new GameTicketError("authentication_failed");
      if (result === "not_ready") throw new GameTicketError("account_not_ready");
      if (result !== "issued") throw new GameTicketError("ticket_unavailable");
      return Object.freeze({ ticket, expiresIn: this.options.lifetimeSeconds });
    } catch (error) {
      if (error instanceof GameTicketError) throw error;
      throw new GameTicketError("ticket_unavailable");
    }
  }

  async consumeGameTicket(ticket: string, audience: string, now: Date): Promise<TicketClaims | null> {
    if (
      typeof ticket !== "string" || !credentialPattern.test(ticket) ||
      audience !== this.options.audience || !(now instanceof Date) || Number.isNaN(now.getTime())
    ) return null;
    try {
      return await this.options.tickets.consume({
        ticketDigest: digest(ticket, this.#ticketDigestKey, ticketDomain),
        audience,
        environment: this.options.environment,
        now,
        audit: {
          id: this.options.random.uuidV7(),
          correlationId: this.options.random.uuidV7(),
          sourceHash: null,
        },
      });
    } catch {
      throw new GameTicketError("ticket_unavailable");
    }
  }
}
