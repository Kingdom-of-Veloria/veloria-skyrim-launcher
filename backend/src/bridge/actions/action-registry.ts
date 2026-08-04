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

export interface ActionHandler<TIntent, TResult> {
  readonly type: string;
  readonly version: number;
  execute(connection: PoolConnection, context: ActionContext, intent: TIntent): Promise<TResult>;
}

export type ActionRisk = "low" | "high";

export interface RegisteredAction<TIntent = unknown, TResult = unknown> {
  readonly type: string;
  readonly version: number;
  readonly intentSchema: TSchema;
  readonly resultSchema: TSchema;
  readonly resultValidator: (value: unknown) => boolean;
  readonly handler: ActionHandler<TIntent, TResult>;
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
  readonly #actions = new Map<string, RegisteredAction>();

  constructor(actions: readonly RegisteredAction[]) {
    for (const action of actions) {
      const key = `${action.type}:${action.version}`;
      if (
        this.#actions.has(key) || action.handler.type !== action.type || action.handler.version !== action.version ||
        !Number.isSafeInteger(action.rateLimit.limit) || action.rateLimit.limit < 1 ||
        !Number.isSafeInteger(action.rateLimit.windowSeconds) || action.rateLimit.windowSeconds < 1 ||
        !Number.isSafeInteger(action.maximumIntentBytes) || action.maximumIntentBytes < 2 ||
        (action.resultSchema as { additionalProperties?: unknown }).additionalProperties !== false ||
        typeof action.resultValidator !== "function"
      ) throw new ActionRegistryError("action_registry_invalid");
      this.#actions.set(key, action);
    }
  }

  resolve(type: string, version: number): RegisteredAction {
    const action = this.#actions.get(`${type}:${version}`);
    if (!action) throw new ActionRegistryError("invalid_action");
    return action;
  }

  validateIntent(action: RegisteredAction, intent: unknown): void {
    if (!Value.Check(action.intentSchema, intent)) throw new ActionRegistryError("request_invalid");
  }

  validateResult(action: RegisteredAction, result: unknown): void {
    try {
      if (Value.Check(action.resultSchema, result) && action.resultValidator(result)) return;
    } catch {
      // Handler results are untrusted internal boundary values and fail closed.
    }
    throw new ActionRegistryError("action_result_invalid");
  }

  validateResponse(
    action: RegisteredAction,
    response: unknown,
    correlationId: string,
  ): asserts response is ActionResultV1<unknown> {
    if (!Value.Check(ActionResultV1Schema, response)) throw new ActionRegistryError("action_result_invalid");
    if (
      response.actionType !== action.type || response.actionVersion !== action.version ||
      response.correlationId !== correlationId
    ) throw new ActionRegistryError("action_result_invalid");
    this.validateResult(action, response.result);
  }
}
