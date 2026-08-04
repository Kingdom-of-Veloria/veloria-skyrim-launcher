import { createHash } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import type { RedisStore } from "../../redis/redis-store.js";
import { createActionRequest, completeActionRequest } from "../repositories/actions.js";
import { writeGameplayAudit } from "../audit/write-gameplay-audit.js";
import type { ChannelKeyProvider } from "../events/event-mac.js";
import { BridgeRepositoryError } from "../repositories/boundary.js";
import { createSecurityNonce } from "../repositories/nonces.js";
import type { AuthenticatedSkyMpServer } from "../security/hmac.js";
import { ActionRateLimiter, type ActionRateLimitStore } from "../security/action-rate-limit.js";
import type { BridgeClock, BridgeRandom } from "../types.js";
import type { ActionEnvelopeV1 } from "../protocol/action-envelope.js";
import { stableJsonBytes, type ActionResultV1 } from "../protocol/action-result.js";
import { ActionRegistry, ActionRegistryError, type RegisteredAction } from "./action-registry.js";
import { createNoopObservationRegistration, type BridgeObservationResultV1 } from "./noop-observation.js";

export class SkyMpActionError extends Error {
  constructor(
    readonly code: "conflict" | "invalid_action" | "permission_denied" | "rate_limited" | "request_invalid" | "temporarily_unavailable",
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = "SkyMpActionError";
  }
}

export interface SkyMpActionService {
  execute(input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer }): Promise<{
    body: Buffer;
    replayed: boolean;
  }>;
}

interface BindingIdentity { accountId: string; characterId: string; actorReference: string }
interface StoredOutcome { conflict: boolean; body?: Buffer; replayed?: true }

class StaleRedisHintError extends Error {}

function capabilities(value: unknown): readonly string[] {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
    if (
      parsed === null || Array.isArray(parsed) || typeof parsed !== "object" ||
      (parsed as { version?: unknown }).version !== 1 ||
      !Array.isArray((parsed as { allowed?: unknown }).allowed) ||
      !(parsed as { allowed: unknown[] }).allowed.every((item) => typeof item === "string")
    ) throw new Error("invalid");
    return (parsed as { allowed: string[] }).allowed;
  } catch {
    throw new SkyMpActionError("temporarily_unavailable");
  }
}

function validSecurityContext(server: AuthenticatedSkyMpServer, now: Date): boolean {
  return server.requestDigest instanceof Uint8Array && server.requestDigest.byteLength === 32 &&
    server.nonceDigest instanceof Uint8Array && server.nonceDigest.byteLength === 32 &&
    server.nonceExpiresAt instanceof Date && server.nonceExpiresAt.getTime() > now.getTime();
}

function storedPayload(value: unknown): unknown {
  if (typeof value === "string") return JSON.parse(value) as unknown;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
  throw new SkyMpActionError("temporarily_unavailable");
}

export class MySqlSkyMpActionService implements SkyMpActionService {
  readonly #registry: ActionRegistry;
  readonly #limiter: ActionRateLimiter;

  constructor(private readonly options: {
    pool: Pool;
    redis: RedisStore;
    rateLimitStore: ActionRateLimitStore;
    clock: BridgeClock;
    random: BridgeRandom;
    channelKeys: ChannelKeyProvider;
    maximumEmergencyScopes?: number;
    registry?: ActionRegistry;
  }) {
    this.#registry = options.registry ?? new ActionRegistry([createNoopObservationRegistration(options)]);
    this.#limiter = new ActionRateLimiter(options.rateLimitStore, {
      maximumEmergencyScopes: options.maximumEmergencyScopes ?? 1_024,
      emergencyTtlSeconds: 120,
    });
  }

  async execute(input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer }) {
    const startedAt = this.options.clock.now();
    if (!(startedAt instanceof Date) || Number.isNaN(startedAt.getTime()) || !validSecurityContext(input.server, startedAt)) {
      throw new SkyMpActionError("temporarily_unavailable");
    }
    if (!input.server.capabilities.includes("actions")) throw new SkyMpActionError("permission_denied");
    const registration = this.registration(input.envelope);
    const identity = await this.readActiveIdentity(input.server, input.envelope.bindingId, startedAt);
    if (identity.accountId !== identity.characterId || identity.actorReference !== input.envelope.observation.actorReference) {
      throw new SkyMpActionError("permission_denied");
    }

    const digest = Buffer.from(input.server.requestDigest).toString("hex");
    const rateMember = createHash("sha256")
      .update(input.envelope.idempotencyKey, "utf8").update("\0", "utf8").update(digest, "ascii").digest("hex");
    try {
      await this.#limiter.consume(
        { serverId: input.server.id, characterId: identity.characterId, actionType: registration.type },
        { ...registration.rateLimit, risk: registration.risk },
        startedAt.getTime(),
        rateMember,
      );
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error) {
        const code = (error as { code?: unknown }).code;
        if (code === "rate_limited" || code === "temporarily_unavailable") {
          throw new SkyMpActionError(code, (error as { retryAfterSeconds?: number }).retryAfterSeconds);
        }
      }
      throw new SkyMpActionError("temporarily_unavailable");
    }

    const hintKey = `bridge:action:complete:${input.server.id}:${input.envelope.idempotencyKey}`;
    let hint: string | null = null;
    try { hint = await this.options.redis.get(hintKey); } catch { /* MySQL remains authoritative. */ }
    if (hint !== null) {
      try {
        const hinted = await this.replayTransaction(input, identity, registration, digest, true);
        if (hinted.conflict) throw new SkyMpActionError("conflict");
        return { body: hinted.body!, replayed: true };
      } catch (error) {
        if (!(error instanceof StaleRedisHintError)) throw this.safeError(error);
      }
    }

    try {
      const fresh = await this.freshTransaction(input, identity, registration, digest);
      try { await this.options.redis.setIfAbsent(hintKey, digest, 120); } catch { /* Fast hint only. */ }
      return fresh;
    } catch (error) {
      if (
        error instanceof BridgeRepositoryError &&
        error.code === "bridge_repository_conflict" && error.constraint === "action_idempotency"
      ) {
        try {
          const recovered = await this.replayTransaction(input, identity, registration, digest, false);
          if (recovered.conflict) throw new SkyMpActionError("conflict");
          try { await this.options.redis.setIfAbsent(hintKey, digest, 120); } catch { /* Fast hint only. */ }
          return { body: recovered.body!, replayed: true };
        } catch (recoveryError) {
          throw this.safeError(recoveryError);
        }
      }
      throw this.safeError(error);
    }
  }

  private registration(envelope: ActionEnvelopeV1): RegisteredAction {
    try {
      const registration = this.#registry.resolve(envelope.actionType, envelope.actionVersion);
      this.#registry.validateIntent(registration, envelope.intent);
      if (stableJsonBytes(envelope.intent).byteLength > registration.maximumIntentBytes) {
        throw new ActionRegistryError("request_invalid");
      }
      return registration;
    } catch (error) {
      if (error instanceof ActionRegistryError) {
        throw new SkyMpActionError(error.code === "invalid_action" ? "invalid_action" : "request_invalid");
      }
      throw error;
    }
  }

  private async freshTransaction(
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    registration: RegisteredAction,
    digest: string,
  ): Promise<{ body: Buffer; replayed: false }> {
    return withTransaction(this.options.pool, async (connection) => {
      const transactionNow = await this.lockAuthority(connection, input, identity);
      await this.storeNonce(connection, input.server, transactionNow);
      const actionRequestId = this.options.random.uuidV7();
      await createActionRequest(connection, {
        id: actionRequestId, serverId: input.server.id, characterId: identity.characterId,
        idempotencyKey: input.envelope.idempotencyKey, requestDigest: digest,
        actionType: registration.type, actionVersion: registration.version, state: "received",
        responseCode: null, responsePayload: null, amountMinor: null,
        correlationId: input.envelope.correlationId, createdAt: transactionNow, updatedAt: transactionNow,
      });
      const result = await registration.handler.execute(connection, {
        serverId: input.server.id, characterId: identity.characterId,
        bindingId: input.envelope.bindingId, idempotencyKey: input.envelope.idempotencyKey,
        correlationId: input.envelope.correlationId, requestDigest: digest,
      }, input.envelope.intent);
      this.#registry.validateResult(registration, result);
      const response: ActionResultV1<unknown> = {
        version: 1, code: "accepted", actionType: registration.type,
        actionVersion: registration.version, correlationId: input.envelope.correlationId, result,
      };
      const canonical = this.canonicalResponse(registration, response, input.envelope.correlationId);
      const validatedResult = canonical.response.result as BridgeObservationResultV1;
      const afterVersion = BigInt(validatedResult.aggregateVersion);
      await writeGameplayAudit(connection, {
        serverId: input.server.id,
        characterId: identity.characterId,
        actionType: registration.type, aggregateType: "bridge-observation", aggregateId: identity.characterId,
        beforeVersion: afterVersion - 1n, afterVersion, outcomeCode: "accepted",
        correlationId: input.envelope.correlationId,
      }, { id: this.options.random.uuidV7(), createdAt: transactionNow });
      await completeActionRequest(connection, actionRequestId, "accepted", canonical.response, transactionNow);
      return { body: canonical.body, replayed: false as const };
    });
  }

  private async replayTransaction(
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    registration: RegisteredAction,
    digest: string,
    allowMissingHint: boolean,
  ): Promise<StoredOutcome> {
    return withTransaction(this.options.pool, async (connection) => {
      const transactionNow = await this.lockAuthority(connection, input, identity);
      await this.storeNonce(connection, input.server, transactionNow);
      const stored = await this.readStoredOutcome(connection, input, identity, registration, digest, transactionNow);
      if (!stored) {
        if (allowMissingHint) throw new StaleRedisHintError();
        throw new SkyMpActionError("temporarily_unavailable");
      }
      return stored;
    });
  }

  private async readStoredOutcome(
    connection: PoolConnection,
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    registration: RegisteredAction,
    digest: string,
    transactionNow: Date,
  ): Promise<StoredOutcome | null> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT HEX(request_digest) AS request_digest, state, response_code, response_payload,
          action_type, action_version, correlation_id, character_id
       FROM action_requests WHERE server_id = ? AND idempotency_key = ? LIMIT 1 FOR UPDATE`,
      [uuidToBuffer(input.server.id), uuidToBuffer(input.envelope.idempotencyKey)],
    );
    const row = rows[0];
    if (!row) return null;
    if (String(row.request_digest).toLowerCase() !== digest) {
      await writeGameplayAudit(connection, {
        serverId: input.server.id,
        characterId: identity.characterId,
        actionType: input.envelope.actionType, aggregateType: "bridge-observation",
        aggregateId: identity.characterId, beforeVersion: null, afterVersion: null,
        outcomeCode: "rejected", correlationId: input.envelope.correlationId,
      }, { id: this.options.random.uuidV7(), createdAt: transactionNow });
      return { conflict: true };
    }
    let correlationId: string;
    let characterId: string;
    try {
      correlationId = bufferToUuid(row.correlation_id as Uint8Array);
      characterId = bufferToUuid(row.character_id as Uint8Array);
    } catch {
      throw new SkyMpActionError("temporarily_unavailable");
    }
    const parsed = storedPayload(row.response_payload);
    if (
      row.state !== "completed" || row.response_code !== "accepted" ||
      row.action_type !== registration.type || Number(row.action_version) !== registration.version ||
      correlationId !== input.envelope.correlationId || characterId !== identity.characterId ||
      parsed === null || typeof parsed !== "object"
    ) throw new SkyMpActionError("temporarily_unavailable");
    const canonical = this.canonicalResponse(registration, parsed, input.envelope.correlationId);
    return { conflict: false, body: canonical.body, replayed: true };
  }

  private canonicalResponse(
    registration: RegisteredAction,
    response: unknown,
    correlationId: string,
  ): { body: Buffer; response: ActionResultV1<unknown> } {
    this.#registry.validateResponse(registration, response, correlationId);
    const body = stableJsonBytes(response);
    let reparsed: unknown;
    try {
      reparsed = JSON.parse(body.toString("utf8")) as unknown;
    } catch {
      throw new ActionRegistryError("action_result_invalid");
    }
    this.#registry.validateResponse(registration, reparsed, correlationId);
    if (!stableJsonBytes(reparsed).equals(body)) throw new ActionRegistryError("action_result_invalid");
    return { body, response: reparsed };
  }

  private async lockAuthority(
    connection: PoolConnection,
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
  ): Promise<Date> {
    const [accountRows] = await connection.execute<RowDataPacket[]>(
      `SELECT id, state, game_ready, whitelist_state, email_verified_at
       FROM accounts WHERE id = ? LIMIT 1 FOR UPDATE`,
      [uuidToBuffer(identity.accountId)],
    );
    const account = accountRows[0];
    if (
      accountRows.length !== 1 || !account || account.state !== "active" || Number(account.game_ready) !== 1 ||
      account.whitelist_state !== "approved" || !(account.email_verified_at instanceof Date)
    ) throw new SkyMpActionError("permission_denied");

    const [serverRows] = await connection.execute<RowDataPacket[]>(
      "SELECT environment, status, capabilities FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE",
      [uuidToBuffer(input.server.id)],
    );
    const server = serverRows[0];
    if (
      serverRows.length !== 1 || !server || server.environment !== input.server.environment ||
      server.status !== "active" || !capabilities(server.capabilities).includes("actions")
    ) throw new SkyMpActionError("permission_denied");

    const [bindingRows] = await connection.execute<RowDataPacket[]>(
      `SELECT account_id, character_id, actor_reference, state, expires_at
       FROM game_connections FORCE INDEX (ix_game_connections_server_id)
       WHERE server_id = ? AND id = ? LIMIT 1 FOR UPDATE`,
      [uuidToBuffer(input.server.id), uuidToBuffer(input.envelope.bindingId)],
    );
    const binding = bindingRows[0];
    const transactionNow = this.options.clock.now();
    if (
      !(transactionNow instanceof Date) || Number.isNaN(transactionNow.getTime()) ||
      bindingRows.length !== 1 || !binding || !(binding.account_id instanceof Uint8Array) ||
      !(binding.character_id instanceof Uint8Array) || !(binding.expires_at instanceof Date) ||
      binding.state !== "active" || binding.expires_at.getTime() <= transactionNow.getTime() ||
      !validSecurityContext(input.server, transactionNow)
    ) throw new SkyMpActionError("permission_denied");
    if (
      bufferToUuid(binding.account_id) !== identity.accountId ||
      bufferToUuid(binding.character_id) !== identity.characterId ||
      identity.accountId !== identity.characterId || binding.actor_reference !== identity.actorReference
    ) throw new SkyMpActionError("permission_denied");
    return transactionNow;
  }

  private storeNonce(connection: PoolConnection, server: AuthenticatedSkyMpServer, createdAt: Date) {
    return createSecurityNonce(connection, {
      id: this.options.random.uuidV7(), serverId: server.id,
      nonceDigest: server.nonceDigest, expiresAt: server.nonceExpiresAt, createdAt,
    });
  }

  private safeError(error: unknown): SkyMpActionError {
    if (error instanceof SkyMpActionError) return error;
    return new SkyMpActionError("temporarily_unavailable");
  }

  private async readActiveIdentity(server: AuthenticatedSkyMpServer, bindingId: string, now: Date): Promise<BindingIdentity> {
    try {
      const [rows] = await this.options.pool.execute<RowDataPacket[]>(
        `SELECT gc.account_id, gc.character_id, gc.actor_reference, gc.expires_at,
           gc.state, a.state AS account_state, a.game_ready, a.whitelist_state, a.email_verified_at
         FROM game_connections gc FORCE INDEX (ix_game_connections_server_id)
         JOIN accounts a ON a.id = gc.account_id
         WHERE gc.server_id = ? AND gc.id = ? LIMIT 1`,
        [uuidToBuffer(server.id), uuidToBuffer(bindingId)],
      );
      const row = rows[0];
      if (
        rows.length !== 1 || !row || !(row.account_id instanceof Uint8Array) ||
        !(row.character_id instanceof Uint8Array) || typeof row.actor_reference !== "string" ||
        !(row.expires_at instanceof Date) || row.expires_at.getTime() <= now.getTime() ||
        row.state !== "active" || row.account_state !== "active" || Number(row.game_ready) !== 1 ||
        row.whitelist_state !== "approved" || !(row.email_verified_at instanceof Date)
      ) throw new SkyMpActionError("permission_denied");
      return {
        accountId: bufferToUuid(row.account_id),
        characterId: bufferToUuid(row.character_id),
        actorReference: row.actor_reference,
      };
    } catch (error) {
      if (error instanceof SkyMpActionError) throw error;
      throw new SkyMpActionError("temporarily_unavailable");
    }
  }
}
