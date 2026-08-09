import type { PoolConnection } from "mysql2/promise";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { ActionResultV1Schema, type ActionResultV1 } from "../protocol/action-result.js";

export interface ActionContext {
  serverId: string;
  characterId: string;
  bindingId: string;
  idempotencyKey: string;
  correlationId: string;
  requestDigest: string;
}

export interface ActionPreparationContext extends ActionContext {
  targets: readonly { readonly type: "actor" | "entity" | "world"; readonly reference: string }[];
  observation: { readonly actorReference: string; readonly worldInstance: string; readonly observedAt: string };
}

export type ActionDomainOutcome<TAccepted, TRejected> =
  | { kind: "accepted"; result: TAccepted }
  | { kind: "rejected"; code: "insufficient_funds" | "balance_limit_exceeded" | "item_unavailable" | "drop_unavailable" | "inventory_limit_exceeded"; result: TRejected };

export interface ActionAuditProjectionEntry {
  characterId: string | null;
  aggregateType: string;
  aggregateId: string;
  beforeVersion: bigint | null;
  afterVersion: bigint | null;
  outcomeCode: "accepted" | "rejected";
}

export type ActionAuditProjection<TIntent, TResult> = (
  context: ActionContext,
  intent: TIntent,
  outcome: ActionDomainOutcome<TResult, unknown>,
) => readonly ActionAuditProjectionEntry[];

export type ActionConflictAuditProjection<TIntent> = (
  context: ActionContext,
  intent: TIntent,
) => readonly ActionAuditProjectionEntry[];

export interface ActionHandler<TIntent, TAccepted, TRejected = unknown, TLocked = unknown> {
  readonly type: string;
  readonly version: number;
  execute(connection: PoolConnection, context: ActionContext, intent: TIntent): Promise<TAccepted>;
  execute(
    connection: PoolConnection,
    context: ActionContext,
    intent: TIntent,
    authority: TLocked,
  ): Promise<ActionDomainOutcome<TAccepted, TRejected>>;
}

export type ActionRisk = "low" | "high";

export interface RegisteredAction<TIntent = unknown, TResult = unknown, TRejection = unknown, TPrepared = unknown, TLocked = unknown> {
  readonly type: string;
  readonly version: number;
  readonly intentSchema: TSchema;
  readonly intentValidator: (intent: TIntent) => boolean;
  readonly resultSchema: TSchema;
  readonly rejectionSchema?: TSchema;
  readonly resultValidator: (value: unknown) => boolean;
  readonly rejectionValidator?: (value: unknown) => boolean;
  readonly requiredCapabilities: readonly string[];
  readonly auditProjection: ActionAuditProjection<TIntent, TResult>;
  readonly conflictAuditProjection: ActionConflictAuditProjection<TIntent>;
  readonly prepare: (context: ActionPreparationContext, intent: TIntent) => Promise<TPrepared>;
  readonly lockAuthority: (connection: PoolConnection, context: ActionContext, prepared: TPrepared) => Promise<TLocked>;
  readonly handler: ActionHandler<TIntent, TResult, TRejection, TLocked>;
  readonly risk: ActionRisk;
  readonly rateLimit: { readonly limit: number; readonly windowSeconds: number };
  readonly maximumIntentBytes: number;
}

export class ActionRegistryError extends Error {
  constructor(readonly code: "action_registry_invalid" | "action_result_invalid" | "invalid_action" | "request_invalid") {
    super(code);
    this.name = "ActionRegistryError";
  }
}

export class ActionRegistry {
  readonly #actions = new Map<string, RegisteredAction<any, any, any, any, any>>();

  constructor(actions: readonly RegisteredAction<any, any, any, any, any>[]) {
    for (const action of actions) {
      const key = `${action.type}:${action.version}`;
      if (
        this.#actions.has(key) || action.handler.type !== action.type || action.handler.version !== action.version ||
        !Number.isSafeInteger(action.rateLimit.limit) || action.rateLimit.limit < 1 ||
        !Number.isSafeInteger(action.rateLimit.windowSeconds) || action.rateLimit.windowSeconds < 1 ||
        !Number.isSafeInteger(action.maximumIntentBytes) || action.maximumIntentBytes < 2 ||
        (action.resultSchema as { additionalProperties?: unknown }).additionalProperties !== false ||
        (action.rejectionSchema !== undefined && (action.rejectionSchema as { additionalProperties?: unknown }).additionalProperties !== false) ||
        !Array.isArray(action.requiredCapabilities) || action.requiredCapabilities.length === 0 ||
        new Set(action.requiredCapabilities).size !== action.requiredCapabilities.length ||
        !action.requiredCapabilities.every((capability) => typeof capability === "string" && capability.length > 0 && capability.length <= 128) ||
        typeof action.auditProjection !== "function" || typeof action.conflictAuditProjection !== "function" ||
        typeof action.prepare !== "function" || typeof action.lockAuthority !== "function" ||
        typeof action.intentValidator !== "function" ||
        typeof action.resultValidator !== "function"
      ) throw new ActionRegistryError("action_registry_invalid");
      this.#actions.set(key, action);
    }
  }

  resolve(type: string, version: number): RegisteredAction<any, any, any, any, any> {
    const action = this.#actions.get(`${type}:${version}`);
    if (!action) throw new ActionRegistryError("invalid_action");
    return action;
  }

  validateIntent(action: RegisteredAction<any, any, any, any, any>, intent: unknown): void {
    try {
      if (Value.Check(action.intentSchema, intent) && action.intentValidator(intent)) return;
    } catch {
      // Intent validators enforce untrusted wire-data semantics and fail closed.
    }
    throw new ActionRegistryError("request_invalid");
  }

  validateResult(action: RegisteredAction<any, any, any, any, any>, result: unknown): void {
    try {
      if (Value.Check(action.resultSchema, result) && action.resultValidator(result)) return;
    } catch {
      // Handler results are untrusted internal boundary values and fail closed.
    }
    throw new ActionRegistryError("action_result_invalid");
  }

  validateOutcome(action: RegisteredAction<any, any, any, any, any>, outcome: unknown): void {
    if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) {
      throw new ActionRegistryError("action_result_invalid");
    }
    const record = outcome as { kind?: unknown; code?: unknown; result?: unknown };
    if (record.kind === "accepted" && Object.keys(record).length === 2) {
      this.validateResult(action, record.result);
      return;
    }
    if (
      record.kind === "rejected" && Object.keys(record).length === 3 &&
      (record.code === "insufficient_funds" || record.code === "balance_limit_exceeded" || record.code === "item_unavailable" || record.code === "drop_unavailable" || record.code === "inventory_limit_exceeded") &&
      action.rejectionSchema !== undefined
    ) {
      this.validateRejection(action, record.result);
      return;
    }
    throw new ActionRegistryError("action_result_invalid");
  }

  private validateRejection(action: RegisteredAction<any, any, any, any, any>, result: unknown): void {
    try {
      if (
        action.rejectionSchema !== undefined && Value.Check(action.rejectionSchema, result) &&
        (action.rejectionValidator?.(result) ?? true)
      ) return;
    } catch {
      // Rejection validators enforce durable response semantics and fail closed.
    }
    throw new ActionRegistryError("action_result_invalid");
  }

  validateResponse(
    action: RegisteredAction<any, any, any, any, any>,
    response: unknown,
    correlationId: string,
  ): asserts response is ActionResultV1<unknown> {
    if (!Value.Check(ActionResultV1Schema, response)) throw new ActionRegistryError("action_result_invalid");
    if (
      response.actionType !== action.type || response.actionVersion !== action.version ||
      response.correlationId !== correlationId
    ) throw new ActionRegistryError("action_result_invalid");
    if (response.code === "accepted") {
      this.validateResult(action, response.result);
      return;
    }
    if (response.code === "insufficient_funds" || response.code === "balance_limit_exceeded" || response.code === "item_unavailable" || response.code === "drop_unavailable" || response.code === "inventory_limit_exceeded") {
      this.validateRejection(action, response.result);
      return;
    }
    throw new ActionRegistryError("action_result_invalid");
  }
}
