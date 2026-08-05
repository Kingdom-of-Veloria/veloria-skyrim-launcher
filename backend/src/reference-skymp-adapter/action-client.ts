import { isBridgeObservationActionResultV1, stableJsonBytes, type ActionResultV1 } from "../bridge/protocol/action-result.js";
import type { ActionEnvelopeV1 } from "../bridge/protocol/action-envelope.js";
import { decodeJsonResponse, responseError, type ReferenceAdapterRandom, type ReferenceHttpSigner, type ReferenceHttpTransport } from "./http-signer.js";
import type { RetainedAdmissionBinding } from "./admission-client.js";

const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const referencePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const isoPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;

export interface ActionIntent<TIntent> {
  actionType: "bridge.observation.v1";
  actionVersion: 1;
  targets: Array<{ type: "actor" | "entity" | "world"; reference: string }>;
  worldInstance: string;
  observedAt: string;
  intent: TIntent;
}

export type ActionResult<TResult> = ActionResultV1<TResult>;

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

export class ActionClient {
  constructor(private readonly options: {
    signer: ReferenceHttpSigner;
    http: ReferenceHttpTransport;
    random: Pick<ReferenceAdapterRandom, "uuidV7">;
    bindings: Map<string, RetainedAdmissionBinding>;
  }) {}

  async submit<TIntent, TResult>(bindingId: string, action: ActionIntent<TIntent>): Promise<ActionResult<TResult>> {
    const retained = this.options.bindings.get(bindingId);
    if (!retained) throw new Error("binding_not_found");
    if (!exactAction(action)) {
      const error = new Error("action_invalid") as Error & { code: string };
      error.code = "action_invalid";
      throw error;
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
    if (response.statusCode !== 200) throw responseError(response);
    const parsed = decodeJsonResponse(response);
    if (!isBridgeObservationActionResultV1(parsed) || parsed.correlationId !== correlationId) {
      throw new Error("action_response_invalid");
    }
    return parsed as ActionResult<TResult>;
  }
}
