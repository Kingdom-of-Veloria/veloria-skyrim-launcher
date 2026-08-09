import { createHash } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import type { RedisStore } from "../../redis/redis-store.js";
import {
  actionRequestExists,
  completeActionRequest,
  createActionRequest,
  rejectActionRequest,
} from "../repositories/actions.js";
import { writeGameplayAudit } from "../audit/write-gameplay-audit.js";
import type { ChannelKeyProvider } from "../events/event-mac.js";
import { createSecurityNonce } from "../repositories/nonces.js";
import type { AuthenticatedSkyMpServer } from "../security/hmac.js";
import {
  ActionRateLimiter,
  ReplayQueryRateLimiter,
  type ActionRateLimitStore,
} from "../security/action-rate-limit.js";
import type { BridgeClock, BridgeRandom } from "../types.js";
import type { ActionEnvelopeV1 } from "../protocol/action-envelope.js";
import { stableJsonBytes, type ActionResultCodeV1, type ActionResultV1 } from "../protocol/action-result.js";
import {
  ActionRegistry,
  ActionRegistryError,
  type ActionAuditProjectionEntry,
  type ActionContext,
  type ActionDomainOutcome,
  type RegisteredAction,
} from "./action-registry.js";
import { createNoopObservationRegistration } from "./noop-observation.js";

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
    statusCode?: 200 | 409;
  }>;
}

interface BindingIdentity { accountId: string; characterId: string; actorReference: string }
interface StoredOutcome { conflict: boolean; body?: Buffer; replayed?: true; statusCode?: 200 | 409 }

class StaleRedisHintError extends Error {}
class MissingDurableOutcomeError extends Error {}

const durableStatus = {
  insufficient_funds: 409,
  balance_limit_exceeded: 409,
  item_unavailable: 409,
  drop_unavailable: 409,
  inventory_limit_exceeded: 409,
} as const;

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

function hasRequiredCapabilities(available: readonly string[], required: readonly string[]): boolean {
  return required.every((capability) => available.includes(capability));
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
  readonly #replayLimiter: ReplayQueryRateLimiter;

  constructor(private readonly options: {
    pool: Pool;
    redis: RedisStore;
    rateLimitStore: ActionRateLimitStore;
    clock: BridgeClock;
    random: BridgeRandom;
    channelKeys: ChannelKeyProvider;
    maximumEmergencyScopes?: number;
    replayQueryLimit?: number;
    replayQueryWindowSeconds?: number;
    registry?: ActionRegistry;
  }) {
    this.#registry = options.registry ?? new ActionRegistry([createNoopObservationRegistration(options)]);
    this.#limiter = new ActionRateLimiter(options.rateLimitStore, {
      maximumEmergencyScopes: options.maximumEmergencyScopes ?? 1_024,
      emergencyTtlSeconds: 120,
    });
    this.#replayLimiter = new ReplayQueryRateLimiter(options.rateLimitStore, {
      limit: options.replayQueryLimit ?? 120,
      windowSeconds: options.replayQueryWindowSeconds ?? 60,
      maximumEmergencyScopes: options.maximumEmergencyScopes ?? 1_024,
      emergencyTtlSeconds: 120,
    });
  }

  async execute(input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer }) {
    const startedAt = this.options.clock.now();
    if (!(startedAt instanceof Date) || Number.isNaN(startedAt.getTime()) || !validSecurityContext(input.server, startedAt)) {
      throw new SkyMpActionError("temporarily_unavailable");
    }
    const registration = this.registration(input.envelope);
    if (!hasRequiredCapabilities(input.server.capabilities, registration.requiredCapabilities)) {
      throw new SkyMpActionError("permission_denied");
    }
    const identity = await this.readActiveIdentity(input.server, input.envelope.bindingId, startedAt);
    if (identity.accountId !== identity.characterId || identity.actorReference !== input.envelope.observation.actorReference) {
      throw new SkyMpActionError("permission_denied");
    }

    const digest = Buffer.from(input.server.requestDigest).toString("hex");
    await this.consumeReplayQueryLimit(
      input.server.id,
      startedAt.getTime(),
      Buffer.from(input.server.nonceDigest).toString("hex"),
    );
    const hintKey = `bridge:action:complete:${input.server.id}:${input.envelope.idempotencyKey}`;
    let hinted = false;
    try { hinted = await this.options.redis.get(hintKey) !== null; } catch { /* MariaDB remains authoritative. */ }
    if (hinted) {
      try {
        const stored = await this.replayTransaction(input, identity, registration, digest, true);
        if (stored.conflict) throw new SkyMpActionError("conflict");
        return { body: stored.body!, replayed: true, statusCode: stored.statusCode! };
      } catch (error) {
        if (!(error instanceof StaleRedisHintError)) throw this.safeError(error);
      }
    }
    let storedExists: boolean;
    try {
      storedExists = await actionRequestExists(this.options.pool, input.server.id, input.envelope.idempotencyKey);
    } catch {
      throw new SkyMpActionError("temporarily_unavailable");
    }
    if (storedExists) {
      try {
        const stored = await this.replayTransaction(input, identity, registration, digest, false);
        if (stored.conflict) throw new SkyMpActionError("conflict");
        return { body: stored.body!, replayed: true, statusCode: stored.statusCode! };
      } catch (error) {
        throw this.safeError(error);
      }
    }

    try {
      const rateMember = createHash("sha256")
        .update(input.envelope.idempotencyKey, "utf8").update("\0", "utf8").update(digest, "ascii").digest("hex");
      await this.consumeMutationLimit(input, identity, registration, startedAt.getTime(), rateMember);
      const prepared = await registration.prepare({
        ...this.context(input, identity, digest),
        targets: input.envelope.targets,
        observation: input.envelope.observation,
      }, input.envelope.intent);
      const fresh = await this.freshTransaction(input, identity, registration, digest, prepared);
      try { await this.options.redis.setIfAbsent(hintKey, digest, 120); } catch { /* Fast hint only. */ }
      return fresh;
    } catch (error) {
      try {
        const recovered = await this.recoverDurableOutcomeAfterInitialMiss(input, identity, registration, digest);
        if (recovered) {
          try { await this.options.redis.setIfAbsent(hintKey, digest, 120); } catch { /* Fast hint only. */ }
          return recovered;
        }
      } catch (recoveryError) {
        throw this.safeError(recoveryError);
      }
      throw this.safeError(error);
    }
  }

  private async consumeReplayQueryLimit(serverId: string, nowMs: number, entryId: string): Promise<void> {
    try {
      await this.#replayLimiter.consume(serverId, nowMs, entryId);
    } catch (error) {
      throw this.rateLimitError(error);
    }
  }

  private async consumeMutationLimit(
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    registration: RegisteredAction,
    nowMs: number,
    entryId: string,
  ): Promise<void> {
    try {
      await this.#limiter.consume(
        { serverId: input.server.id, characterId: identity.characterId, actionType: registration.type },
        { ...registration.rateLimit, risk: registration.risk },
        nowMs,
        entryId,
      );
    } catch (error) {
      throw this.rateLimitError(error);
    }
  }

  private rateLimitError(error: unknown): SkyMpActionError {
    if (typeof error === "object" && error !== null && "code" in error) {
      const code = (error as { code?: unknown }).code;
      if (code === "rate_limited" || code === "temporarily_unavailable") {
        return new SkyMpActionError(code, (error as { retryAfterSeconds?: number }).retryAfterSeconds);
      }
    }
    return new SkyMpActionError("temporarily_unavailable");
  }

  private context(
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    digest: string,
  ): ActionContext {
    return {
      serverId: input.server.id,
      characterId: identity.characterId,
      bindingId: input.envelope.bindingId,
      idempotencyKey: input.envelope.idempotencyKey,
      correlationId: input.envelope.correlationId,
      requestDigest: digest,
    };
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
    prepared: unknown,
  ): Promise<{ body: Buffer; replayed: false; statusCode: 200 | 409 }> {
    return withTransaction(this.options.pool, async (connection) => {
      const context = this.context(input, identity, digest);
      let authority: unknown;
      let transactionNow: Date;
      if (registration.risk === "high") {
        authority = await registration.lockAuthority(connection, context, prepared);
        await this.validateLockedServerAuthority(connection, input.server, registration);
        transactionNow = this.transactionTime(input.server);
      } else {
        transactionNow = await this.lockAuthority(connection, input, identity, registration);
        authority = await registration.lockAuthority(connection, context, prepared);
      }
      await this.recordBindingWorld(connection, input, identity);
      await this.storeNonce(connection, input.server, transactionNow);
      const actionRequestId = this.options.random.uuidV7();
      await createActionRequest(connection, {
        id: actionRequestId, serverId: input.server.id, characterId: identity.characterId,
        idempotencyKey: input.envelope.idempotencyKey, requestDigest: digest,
        actionType: registration.type, actionVersion: registration.version, state: "received",
        responseCode: null, responsePayload: null, amountMinor: null,
        correlationId: input.envelope.correlationId, createdAt: transactionNow, updatedAt: transactionNow,
      });
      const outcome = await registration.handler.execute(connection, context, input.envelope.intent, authority) as
        ActionDomainOutcome<unknown, unknown>;
      this.#registry.validateOutcome(registration, outcome);
      const code: ActionResultCodeV1 = outcome.kind === "accepted" ? "accepted" : outcome.code;
      const response: ActionResultV1<unknown, ActionResultCodeV1> = {
        version: 1, code, actionType: registration.type,
        actionVersion: registration.version, correlationId: input.envelope.correlationId, result: outcome.result,
      };
      const canonical = this.canonicalResponse(registration, response, input.envelope.correlationId);
      await this.writeAuditProjection(
        connection,
        registration,
        context,
        input.envelope.intent,
        outcome,
        transactionNow,
      );
      if (outcome.kind === "accepted") {
        await completeActionRequest(connection, actionRequestId, code, canonical.response, transactionNow);
      } else {
        await rejectActionRequest(connection, actionRequestId, code, canonical.response, transactionNow);
      }
      return {
        body: canonical.body,
        replayed: false as const,
        statusCode: outcome.kind === "accepted" ? 200 as const : durableStatus[outcome.code],
      };
    });
  }

  private async replayTransaction(
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    registration: RegisteredAction,
    digest: string,
    allowMissingHint: boolean,
    allowMissingOutcome = false,
  ): Promise<StoredOutcome> {
    return withTransaction(this.options.pool, async (connection) => {
      const transactionNow = await this.lockAuthority(connection, input, identity, registration);
      await this.storeNonce(connection, input.server, transactionNow);
      const stored = await this.readStoredOutcome(connection, input, identity, registration, digest, transactionNow);
      if (!stored) {
        if (allowMissingHint) throw new StaleRedisHintError();
        if (allowMissingOutcome) throw new MissingDurableOutcomeError();
        throw new SkyMpActionError("temporarily_unavailable");
      }
      return stored;
    });
  }

  private async recoverDurableOutcomeAfterInitialMiss(
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    registration: RegisteredAction,
    digest: string,
  ): Promise<{ body: Buffer; replayed: true; statusCode: 200 | 409 } | null> {
    try {
      const recovered = await this.replayTransaction(input, identity, registration, digest, false, true);
      if (recovered.conflict) throw new SkyMpActionError("conflict");
      return { body: recovered.body!, replayed: true, statusCode: recovered.statusCode! };
    } catch (error) {
      if (error instanceof MissingDurableOutcomeError) return null;
      throw error;
    }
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
      const context = this.context(input, identity, digest);
      await this.writeConflictAuditProjection(
        connection,
        registration,
        context,
        input.envelope.intent,
        transactionNow,
      );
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
    const state = row.state;
    const responseCode = row.response_code;
    if (
      (state !== "completed" && state !== "rejected") ||
      (state === "completed" && responseCode !== "accepted") ||
      (state === "rejected" && (typeof responseCode !== "string" || !(responseCode in durableStatus))) ||
      row.action_type !== registration.type || Number(row.action_version) !== registration.version ||
      correlationId !== input.envelope.correlationId || characterId !== identity.characterId
    ) throw new SkyMpActionError("temporarily_unavailable");
    const parsed = storedPayload(row.response_payload);
    if (parsed === null || typeof parsed !== "object") throw new SkyMpActionError("temporarily_unavailable");
    const canonical = this.canonicalResponse(registration, parsed, input.envelope.correlationId);
    if (canonical.response.code !== responseCode) throw new SkyMpActionError("temporarily_unavailable");
    if (typeof row.response_payload === "string" && !Buffer.from(row.response_payload, "utf8").equals(canonical.body)) {
      throw new SkyMpActionError("temporarily_unavailable");
    }
    return {
      conflict: false,
      body: canonical.body,
      replayed: true,
      statusCode: responseCode === "accepted" ? 200 : durableStatus[responseCode as keyof typeof durableStatus],
    };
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

  private async writeAuditProjection(
    connection: PoolConnection,
    registration: RegisteredAction,
    context: ActionContext,
    intent: unknown,
    outcome: ActionDomainOutcome<unknown, unknown>,
    createdAt: Date,
  ): Promise<void> {
    await this.writeAuditEntries(connection, registration, context, registration.auditProjection(context, intent, outcome), createdAt);
  }

  private async writeConflictAuditProjection(
    connection: PoolConnection,
    registration: RegisteredAction,
    context: ActionContext,
    intent: unknown,
    createdAt: Date,
  ): Promise<void> {
    await this.writeAuditEntries(connection, registration, context, registration.conflictAuditProjection(context, intent), createdAt);
  }

  private async writeAuditEntries(
    connection: PoolConnection,
    registration: RegisteredAction,
    context: ActionContext,
    projections: readonly ActionAuditProjectionEntry[],
    createdAt: Date,
  ): Promise<void> {
    for (const projection of projections) {
      await writeGameplayAudit(connection, {
        serverId: context.serverId,
        characterId: projection.characterId,
        actionType: registration.type,
        aggregateType: projection.aggregateType,
        aggregateId: projection.aggregateId,
        beforeVersion: projection.beforeVersion,
        afterVersion: projection.afterVersion,
        outcomeCode: projection.outcomeCode,
        correlationId: context.correlationId,
      }, { id: this.options.random.uuidV7(), createdAt });
    }
  }

  private transactionTime(server: AuthenticatedSkyMpServer): Date {
    const transactionNow = this.options.clock.now();
    if (
      !(transactionNow instanceof Date) || Number.isNaN(transactionNow.getTime()) ||
      !validSecurityContext(server, transactionNow)
    ) throw new SkyMpActionError("permission_denied");
    return transactionNow;
  }

  private async validateLockedServerAuthority(
    connection: PoolConnection,
    server: AuthenticatedSkyMpServer,
    registration: RegisteredAction,
  ): Promise<void> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      "SELECT environment, status, capabilities FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE",
      [uuidToBuffer(server.id)],
    );
    const locked = rows[0];
    if (
      rows.length !== 1 || !locked || locked.environment !== server.environment || locked.status !== "active" ||
      !hasRequiredCapabilities(capabilities(locked.capabilities), registration.requiredCapabilities)
    ) throw new SkyMpActionError("permission_denied");
  }

  private async lockAuthority(
    connection: PoolConnection,
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
    registration: RegisteredAction,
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
      server.status !== "active" ||
      !hasRequiredCapabilities(capabilities(server.capabilities), registration.requiredCapabilities)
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

  private async recordBindingWorld(
    connection: PoolConnection,
    input: { envelope: ActionEnvelopeV1; server: AuthenticatedSkyMpServer },
    identity: BindingIdentity,
  ): Promise<void> {
    const worldInstance = input.envelope.observation.worldInstance;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(worldInstance)) {
      throw new SkyMpActionError("permission_denied");
    }
    await connection.execute(
      `UPDATE game_connections SET world_instance = ?
       WHERE id = ? AND server_id = ? AND account_id = ? AND character_id = ?`,
      [worldInstance, uuidToBuffer(input.envelope.bindingId), uuidToBuffer(input.server.id),
        uuidToBuffer(identity.accountId), uuidToBuffer(identity.characterId)],
    );
  }

  private safeError(error: unknown): SkyMpActionError {
    if (error instanceof SkyMpActionError) return error;
    if (typeof error === "object" && error !== null && "code" in error) {
      const code = (error as { code?: unknown }).code;
      if (code === "request_invalid" || code === "permission_denied" || code === "temporarily_unavailable") {
        return new SkyMpActionError(code);
      }
    }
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
