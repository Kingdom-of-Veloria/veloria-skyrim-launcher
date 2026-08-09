import {
  isBridgeObservationActionResultV1,
  isEconomyTransferAcceptedActionResultV1,
  isEconomyTransferRejectedActionResultV1,
  isInventoryClaimDropAcceptedActionResultV1,
  isInventoryClaimDropRejectedActionResultV1,
  isInventoryDropAcceptedActionResultV1,
  isInventoryDropRejectedActionResultV1,
  stableJsonBytes,
  type EconomyTransferAcceptedActionResultV1,
  type EconomyTransferRejectedActionResultV1,
  type ActionResultV1,
} from "../bridge/protocol/action-result.js";
import type { ActionEnvelopeV1, EconomyTransferActionEnvelopeV1, InventoryClaimDropActionEnvelopeV1, InventoryDropActionEnvelopeV1 } from "../bridge/protocol/action-envelope.js";
import { isEconomyTransferIntentV1 } from "../bridge/actions/economy-contract.js";
import { isInventoryClaimDropIntentV1, isInventoryDropIntentV1 } from "../bridge/actions/inventory-contract.js";
import { decodeJsonResponse, responseError, type ReferenceAdapterRandom, type ReferenceHttpSigner, type ReferenceHttpTransport } from "./http-signer.js";
import type { RetainedAdmissionBinding } from "./admission-client.js";

const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const referencePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const isoPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;
const retryableActionStatusCodes = new Set([429, 503]);

export interface ActionIntent<TIntent> {
  actionType: "bridge.observation.v1";
  actionVersion: 1;
  targets: Array<{ type: "actor" | "entity" | "world"; reference: string }>;
  worldInstance: string;
  observedAt: string;
  intent: TIntent;
}

export type ActionResult<TResult> = ActionResultV1<TResult>;
export type EconomyTransferActionResult =
  | EconomyTransferAcceptedActionResultV1
  | EconomyTransferRejectedActionResultV1;

export interface EconomyTransferCommand {
  targetActorReference: string;
  worldInstance: string;
  amountMinor: string;
}
export interface InventoryDropCommand { stackId: string; worldInstance: string; quantity: string; }
export interface InventoryClaimDropCommand { dropId: string; worldInstance: string; }

export interface PreparedActionIntent<TIntent = unknown> {
  readonly handle: string;
  readonly bindingId: string;
  readonly __intent?: TIntent;
}

export interface PendingActionRecord {
  handle: string;
  bindingId: string;
  correlationId: string;
  exactBody: Uint8Array;
}

export interface PendingActionStore {
  save(record: PendingActionRecord): Promise<void>;
  load(handle: string): Promise<PendingActionRecord | undefined>;
  delete(handle: string): Promise<void>;
}

function exactAction(value: unknown): value is ActionIntent<{ observationKind: "presence" | "interaction" | "world_state" }> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = ["actionType", "actionVersion", "targets", "worldInstance", "observedAt", "intent"];
  if (Object.keys(record).length !== keys.length || !keys.every((key) => Object.hasOwn(record, key))) return false;
  if (record.actionType !== "bridge.observation.v1" || record.actionVersion !== 1
    || typeof record.worldInstance !== "string" || !referencePattern.test(record.worldInstance)
    || typeof record.observedAt !== "string" || !isoPattern.test(record.observedAt)
    || !Array.isArray(record.targets) || record.targets.length > 8) return false;
  if (!record.targets.every((target) => {
    if (typeof target !== "object" || target === null || Array.isArray(target)) return false;
    const candidate = target as Record<string, unknown>;
    return Object.keys(candidate).length === 2 && (candidate.type === "actor" || candidate.type === "entity" || candidate.type === "world")
      && typeof candidate.reference === "string" && referencePattern.test(candidate.reference);
  })) return false;
  const intent = record.intent;
  return typeof intent === "object" && intent !== null && !Array.isArray(intent)
    && Object.keys(intent).length === 1 && Object.hasOwn(intent, "observationKind")
    && ["presence", "interaction", "world_state"].includes(String((intent as { observationKind?: unknown }).observationKind));
}

function actionInvalid(): Error & { code: string } {
  const error = new Error("action_invalid") as Error & { code: string };
  error.code = "action_invalid";
  return error;
}

function exactEconomyTransferCommand(value: unknown): value is EconomyTransferCommand {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = ["targetActorReference", "worldInstance", "amountMinor"];
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key))
    && typeof record.targetActorReference === "string" && referencePattern.test(record.targetActorReference)
    && typeof record.worldInstance === "string" && referencePattern.test(record.worldInstance)
    && isEconomyTransferIntentV1({ amountMinor: record.amountMinor });
}

function pendingActionType(exactBody: Uint8Array): "bridge.observation.v1" | "economy.transfer.v1" | "inventory.drop.v1" | "inventory.claim-drop.v1" | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(exactBody).toString("utf8")) as { actionType?: unknown };
    return parsed.actionType === "bridge.observation.v1" || parsed.actionType === "economy.transfer.v1" || parsed.actionType === "inventory.drop.v1" || parsed.actionType === "inventory.claim-drop.v1"
      ? parsed.actionType : undefined;
  } catch {
    return undefined;
  }
}

function validActionResponse(
  actionType: "bridge.observation.v1" | "economy.transfer.v1" | "inventory.drop.v1" | "inventory.claim-drop.v1" | undefined,
  statusCode: number,
  value: unknown,
): value is ActionResultV1<unknown> {
  if (statusCode === 200) {
    return (actionType === "bridge.observation.v1" && isBridgeObservationActionResultV1(value))
      || (actionType === "economy.transfer.v1" && isEconomyTransferAcceptedActionResultV1(value))
      || (actionType === "inventory.drop.v1" && isInventoryDropAcceptedActionResultV1(value))
      || (actionType === "inventory.claim-drop.v1" && isInventoryClaimDropAcceptedActionResultV1(value));
  }
  return statusCode === 409 && ((actionType === "economy.transfer.v1" && isEconomyTransferRejectedActionResultV1(value))
    || (actionType === "inventory.drop.v1" && isInventoryDropRejectedActionResultV1(value))
    || (actionType === "inventory.claim-drop.v1" && isInventoryClaimDropRejectedActionResultV1(value)));
}

function exactInventoryDropCommand(value: unknown): value is InventoryDropCommand {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 3 && Object.hasOwn(record, "stackId") && Object.hasOwn(record, "worldInstance") && Object.hasOwn(record, "quantity")
    && typeof record.stackId === "string" && uuidV7Pattern.test(record.stackId) && typeof record.worldInstance === "string" && referencePattern.test(record.worldInstance)
    && isInventoryDropIntentV1({ quantity: record.quantity });
}
function exactInventoryClaimDropCommand(value: unknown): value is InventoryClaimDropCommand {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 2 && Object.hasOwn(record, "dropId") && Object.hasOwn(record, "worldInstance")
    && typeof record.dropId === "string" && uuidV7Pattern.test(record.dropId) && typeof record.worldInstance === "string" && referencePattern.test(record.worldInstance)
    && isInventoryClaimDropIntentV1({});
}

export class ActionClient {
  constructor(private readonly options: {
    signer: ReferenceHttpSigner;
    http: ReferenceHttpTransport;
    random: Pick<ReferenceAdapterRandom, "uuidV7">;
    clock?: { now(): Date };
    bindings: Map<string, RetainedAdmissionBinding>;
    pendingActions: PendingActionStore;
  }) {}

  async prepare<TIntent>(bindingId: string, action: ActionIntent<TIntent>): Promise<PreparedActionIntent<TIntent>> {
    const retained = this.options.bindings.get(bindingId);
    if (!retained) throw new Error("binding_not_found");
    if (!exactAction(action)) {
      throw actionInvalid();
    }
    const idempotencyKey = this.options.random.uuidV7();
    const correlationId = this.options.random.uuidV7();
    if (!uuidV7Pattern.test(idempotencyKey) || !uuidV7Pattern.test(correlationId)) {
      throw new Error("reference_adapter_configuration_invalid");
    }
    const envelope: ActionEnvelopeV1 = {
      contractVersion: 1,
      actionVersion: 1,
      bindingId,
      idempotencyKey,
      correlationId,
      actionType: "bridge.observation.v1",
      targets: action.targets.map((target) => ({ ...target })),
      observation: {
        actorReference: retained.actorReference,
        worldInstance: action.worldInstance,
        observedAt: action.observedAt,
      },
      intent: { observationKind: action.intent.observationKind },
    };
    const exactBody = stableJsonBytes(envelope);
    await this.options.pendingActions.save({
      handle: idempotencyKey,
      bindingId,
      correlationId,
      exactBody,
    });
    return Object.freeze({ handle: idempotencyKey, bindingId });
  }

  async submit<TIntent, TResult>(
    bindingId: string,
    action: ActionIntent<TIntent> | PreparedActionIntent<TIntent>,
  ): Promise<ActionResult<TResult>> {
    const prepared = exactPreparedAction(action)
      ? action
      : await this.prepare(bindingId, action);
    if (prepared.bindingId !== bindingId || !this.options.bindings.has(bindingId)) {
      throw new Error("binding_not_found");
    }
    const pending = await this.options.pendingActions.load(prepared.handle);
    if (!pending || pending.bindingId !== bindingId || pending.handle !== prepared.handle
      || !uuidV7Pattern.test(pending.handle) || !uuidV7Pattern.test(pending.correlationId)) {
      throw new Error("prepared_action_not_found");
    }
    const actionType = pendingActionType(pending.exactBody);
    if (!actionType) throw new Error("action_response_invalid");
    const exactBody = Buffer.from(pending.exactBody);
    let response;
    try {
      response = await this.options.http.request(this.options.signer.sign(
        "POST", "/internal/skymp/v1/actions", exactBody,
      ));
    } catch {
      response = await this.options.http.request(this.options.signer.sign(
        "POST", "/internal/skymp/v1/actions", exactBody,
      ));
    }
    if (response.statusCode !== 200 && response.statusCode !== 409) {
      if (!retryableActionStatusCodes.has(response.statusCode)) {
        await this.options.pendingActions.delete(prepared.handle);
      }
      throw responseError(response);
    }
    const parsed = decodeJsonResponse(response);
    if (validActionResponse(actionType, response.statusCode, parsed) && parsed.correlationId === pending.correlationId) {
      await this.options.pendingActions.delete(prepared.handle);
      return parsed as ActionResult<TResult>;
    }
    if (response.statusCode === 409) {
      const conflict = responseError(response);
      if (conflict.code === "conflict") {
        await this.options.pendingActions.delete(prepared.handle);
        throw conflict;
      }
    }
    throw new Error("action_response_invalid");
  }
}

export class BindingScopedActionClient {
  readonly #bindingId: string;
  readonly #actorReference: string;
  readonly #delegate: ActionClient;
  readonly #random: Pick<ReferenceAdapterRandom, "uuidV7">;
  readonly #clock: { now(): Date };
  readonly #pendingActions: PendingActionStore;

  constructor(options: {
    signer: ReferenceHttpSigner;
    http: ReferenceHttpTransport;
    random: Pick<ReferenceAdapterRandom, "uuidV7">;
    clock?: { now(): Date };
    binding: RetainedAdmissionBinding;
    pendingActions: PendingActionStore;
    delegate?: ActionClient;
  }) {
    this.#bindingId = options.binding.binding.bindingId;
    this.#actorReference = options.binding.actorReference;
    this.#random = options.random;
    this.#clock = options.clock ?? { now: () => new Date() };
    this.#pendingActions = options.pendingActions;
    this.#delegate = options.delegate ?? new ActionClient({
      signer: options.signer,
      http: options.http,
      random: options.random,
      clock: options.clock,
      bindings: new Map([[this.#bindingId, {
        binding: options.binding.binding,
        actorReference: this.#actorReference,
      }]]),
      pendingActions: options.pendingActions,
    });
  }

  async createEconomyTransferEnvelope(
    command: EconomyTransferCommand,
  ): Promise<PreparedActionIntent<EconomyTransferCommand>> {
    if (!exactEconomyTransferCommand(command)) throw actionInvalid();
    const observedAt = this.#clock.now();
    if (!(observedAt instanceof Date) || Number.isNaN(observedAt.getTime())) {
      throw new Error("reference_adapter_configuration_invalid");
    }
    const idempotencyKey = this.#random.uuidV7();
    const correlationId = this.#random.uuidV7();
    if (!uuidV7Pattern.test(idempotencyKey) || !uuidV7Pattern.test(correlationId)) {
      throw new Error("reference_adapter_configuration_invalid");
    }
    const envelope: EconomyTransferActionEnvelopeV1 = {
      contractVersion: 1,
      actionVersion: 1,
      bindingId: this.#bindingId,
      idempotencyKey,
      correlationId,
      actionType: "economy.transfer.v1",
      targets: [{ type: "actor", reference: command.targetActorReference }],
      observation: {
        actorReference: this.#actorReference,
        worldInstance: command.worldInstance,
        observedAt: observedAt.toISOString(),
      },
      intent: { amountMinor: command.amountMinor },
    };
    const exactBody = stableJsonBytes(envelope);
    await this.#pendingActions.save({
      handle: idempotencyKey,
      bindingId: this.#bindingId,
      correlationId,
      exactBody,
    });
    return Object.freeze({ handle: idempotencyKey, bindingId: this.#bindingId });
  }

  async createInventoryDropEnvelope(command: InventoryDropCommand): Promise<PreparedActionIntent<InventoryDropCommand>> {
    if (!exactInventoryDropCommand(command)) throw actionInvalid();
    const prepared = this.inventoryEnvelope("inventory.drop.v1", command.worldInstance, [{ type: "entity", reference: command.stackId }], { quantity: command.quantity });
    return await prepared as PreparedActionIntent<InventoryDropCommand>;
  }

  async createInventoryClaimDropEnvelope(command: InventoryClaimDropCommand): Promise<PreparedActionIntent<InventoryClaimDropCommand>> {
    if (!exactInventoryClaimDropCommand(command)) throw actionInvalid();
    return await this.inventoryEnvelope("inventory.claim-drop.v1", command.worldInstance, [{ type: "world", reference: command.dropId }], {}) as PreparedActionIntent<InventoryClaimDropCommand>;
  }

  private async inventoryEnvelope(actionType: "inventory.drop.v1" | "inventory.claim-drop.v1", worldInstance: string, targets: [{ type: "entity" | "world"; reference: string }], intent: { quantity: string } | Record<string, never>): Promise<PreparedActionIntent> {
    const observedAt = this.#clock.now(); const idempotencyKey = this.#random.uuidV7(); const correlationId = this.#random.uuidV7();
    if (!(observedAt instanceof Date) || Number.isNaN(observedAt.getTime()) || !uuidV7Pattern.test(idempotencyKey) || !uuidV7Pattern.test(correlationId)) throw new Error("reference_adapter_configuration_invalid");
    const envelope: InventoryDropActionEnvelopeV1 | InventoryClaimDropActionEnvelopeV1 = actionType === "inventory.drop.v1"
      ? { contractVersion: 1, actionVersion: 1, bindingId: this.#bindingId, idempotencyKey, correlationId, actionType, targets: targets as InventoryDropActionEnvelopeV1["targets"], observation: { actorReference: this.#actorReference, worldInstance, observedAt: observedAt.toISOString() }, intent: intent as { quantity: string } }
      : { contractVersion: 1, actionVersion: 1, bindingId: this.#bindingId, idempotencyKey, correlationId, actionType, targets: targets as InventoryClaimDropActionEnvelopeV1["targets"], observation: { actorReference: this.#actorReference, worldInstance, observedAt: observedAt.toISOString() }, intent: {} };
    await this.#pendingActions.save({ handle: idempotencyKey, bindingId: this.#bindingId, correlationId, exactBody: stableJsonBytes(envelope) });
    return Object.freeze({ handle: idempotencyKey, bindingId: this.#bindingId });
  }

  async submit<TIntent, TResult>(prepared: PreparedActionIntent<TIntent>): Promise<ActionResult<TResult>> {
    return await this.#delegate.submit<TIntent, TResult>(this.#bindingId, prepared);
  }

  async submitEconomyTransfer(
    prepared: PreparedActionIntent<EconomyTransferCommand>,
  ): Promise<EconomyTransferActionResult> {
    const result = await this.#delegate.submit<EconomyTransferCommand, unknown>(this.#bindingId, prepared);
    if (isEconomyTransferAcceptedActionResultV1(result) || isEconomyTransferRejectedActionResultV1(result)) return result;
    throw new Error("action_response_invalid");
  }

  async cancel(prepared: PreparedActionIntent): Promise<void> {
    if (!exactPreparedAction(prepared) || prepared.bindingId !== this.#bindingId) {
      throw new Error("prepared_action_not_found");
    }
    const pending = await this.#pendingActions.load(prepared.handle);
    if (!pending || pending.bindingId !== this.#bindingId || pending.handle !== prepared.handle) {
      throw new Error("prepared_action_not_found");
    }
    await this.#pendingActions.delete(prepared.handle);
  }
}

function exactPreparedAction(value: unknown): value is PreparedActionIntent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 2 && typeof record.handle === "string"
    && uuidV7Pattern.test(record.handle) && typeof record.bindingId === "string";
}
