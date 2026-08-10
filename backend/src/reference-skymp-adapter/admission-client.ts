import { stableJsonBytes } from "../bridge/protocol/action-result.js";
import {
  decodeJsonResponse,
  responseError,
  type ReferenceHttpTransport,
  type ReferenceHttpSigner,
} from "./http-signer.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ticketPattern = /^[A-Za-z0-9_-]{43}$/u;
const actorReferencePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const isoPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;

export interface AdmissionBinding {
  bindingId: string;
  character: { id: string; displayName: string };
  expiresAt: string;
  eventStreamId: string;
}

export interface RetainedAdmissionBinding {
  binding: AdmissionBinding;
  actorReference: string;
}

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validBinding(value: unknown): value is AdmissionBinding {
  if (!exactObject(value, ["bindingId", "character", "expiresAt", "eventStreamId"])) return false;
  const character = value.character;
  return typeof value.bindingId === "string" && uuidPattern.test(value.bindingId)
    && typeof value.eventStreamId === "string" && uuidPattern.test(value.eventStreamId)
    && typeof value.expiresAt === "string" && isoPattern.test(value.expiresAt)
    && !Number.isNaN(new Date(value.expiresAt).getTime())
    && exactObject(character, ["id", "displayName"])
    && typeof character.id === "string" && uuidPattern.test(character.id)
    && typeof character.displayName === "string" && character.displayName.length >= 1
    && character.displayName.length <= 128;
}

export class AdmissionClient {
  constructor(private readonly options: {
    signer: ReferenceHttpSigner;
    http: ReferenceHttpTransport;
    bindings: Map<string, RetainedAdmissionBinding>;
  }) {}

  async admit(ticket: string, actorReference: string): Promise<AdmissionBinding> {
    if (!ticketPattern.test(ticket) || !actorReferencePattern.test(actorReference)) {
      throw new Error("admission_invalid");
    }
    const body = stableJsonBytes({ ticket, actorReference });
    const response = await this.options.http.request(this.options.signer.sign(
      "POST", "/internal/skymp/v1/admissions/consume", body,
    ));
    if (response.statusCode !== 200) throw responseError(response);
    const parsed = decodeJsonResponse(response);
    if (!validBinding(parsed)) throw new Error("admission_response_invalid");
    return this.adopt(parsed, actorReference);
  }

  adopt(value: unknown, actorReference: string): AdmissionBinding {
    if (!validBinding(value) || !actorReferencePattern.test(actorReference)) {
      throw new Error("admission_invalid");
    }
    const existing = this.options.bindings.get(value.bindingId);
    if (existing) {
      if (existing.actorReference !== actorReference
        || JSON.stringify(existing.binding) !== JSON.stringify(value)) {
        throw new Error("binding_already_retained");
      }
      return existing.binding;
    }
    const binding: AdmissionBinding = Object.freeze({
      bindingId: value.bindingId,
      character: Object.freeze({ ...value.character }),
      expiresAt: value.expiresAt,
      eventStreamId: value.eventStreamId,
    });
    this.options.bindings.set(binding.bindingId, { binding, actorReference });
    return binding;
  }
}
