import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type {
  AdmissionBinding,
  ReferenceHttpSigner,
  ReferenceHttpTransport,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import type { SkyMpConnectionContext, SkyMpServerPort } from "../runtime/server-port.js";
import { PendingAdmissionCredential, type ConnectionState } from "./connection-state.js";
import type { SafeLogger } from "./safe-log.js";
import { SessionRegistry, type RetainedSession, type SessionResources } from "./session-registry.js";

export interface AdmissionChallengeCreated {
  readonly schemaVersion: 1;
  readonly challengeId: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresAt: string;
}

export type AdmissionChallengeRedeemed =
  | { readonly schemaVersion: 1; readonly status: "pending"; readonly retryAfterMs: number }
  | { readonly schemaVersion: 1; readonly status: "accepted"; readonly binding: AdmissionBinding };

export interface AdmissionChallengeClient {
  create(input: { readonly connectionGuid: string }): Promise<AdmissionChallengeCreated>;
  redeem(input: {
    readonly deviceCode: string;
    readonly connectionGuid: string;
    readonly actorReference: string;
  }): Promise<AdmissionChallengeRedeemed>;
}

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const uuidV7Pattern = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const isoTimestampPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";
const deviceCodePattern = /^[A-Za-z0-9_-]{43}$/u;
const connectionGuidPattern = /^[0-9]{1,20}$/u;
const actorReferencePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const BindingSchema = Type.Object({
  bindingId: Type.String({ pattern: uuidPattern }),
  character: Type.Object({
    id: Type.String({ pattern: uuidPattern }),
    displayName: Type.String({ minLength: 1, maxLength: 128 }),
  }, { additionalProperties: false }),
  expiresAt: Type.String({ pattern: isoTimestampPattern }),
  eventStreamId: Type.String({ pattern: uuidPattern }),
}, { additionalProperties: false });

const ChallengeCreatedSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  challengeId: Type.String({ pattern: uuidV7Pattern }),
  deviceCode: Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" }),
  userCode: Type.String({ pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
  verificationUri: Type.Literal("https://account.kingdomsofveloria.com/link-game"),
  expiresAt: Type.String({ pattern: isoTimestampPattern }),
}, { additionalProperties: false });

const ChallengeRedeemedSchema = Type.Union([
  Type.Object({
    schemaVersion: Type.Literal(1),
    status: Type.Literal("pending"),
    retryAfterMs: Type.Integer({ minimum: 1, maximum: 30_000 }),
  }, { additionalProperties: false }),
  Type.Object({
    schemaVersion: Type.Literal(1),
    status: Type.Literal("accepted"),
    binding: BindingSchema,
  }, { additionalProperties: false }),
]);

export class AdmissionChallengeClientError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AdmissionChallengeClientError";
  }
}

export class SignedAdmissionChallengeClient implements AdmissionChallengeClient {
  constructor(private readonly options: {
    signer: ReferenceHttpSigner;
    http: ReferenceHttpTransport;
  }) {}

  async create(input: { readonly connectionGuid: string }): Promise<AdmissionChallengeCreated> {
    if (!connectionGuidPattern.test(input.connectionGuid)) {
      throw new AdmissionChallengeClientError("challenge_request_invalid");
    }
    const response = await this.options.http.request(this.options.signer.sign(
      "POST",
      "/internal/skymp/v1/admission-challenges",
      jsonBytes({ schemaVersion: 1, connectionGuid: input.connectionGuid }),
    ));
    if (response.statusCode !== 201) throw responseError(response.statusCode, response.body);
    const decoded = decodeJson(response.body);
    if (!Value.Check(ChallengeCreatedSchema, decoded) || !validTimestamp(decoded.expiresAt)) {
      throw new AdmissionChallengeClientError("challenge_response_invalid");
    }
    return Object.freeze({ ...decoded });
  }

  async redeem(input: {
    readonly deviceCode: string;
    readonly connectionGuid: string;
    readonly actorReference: string;
  }): Promise<AdmissionChallengeRedeemed> {
    if (
      !deviceCodePattern.test(input.deviceCode)
      || !connectionGuidPattern.test(input.connectionGuid)
      || !actorReferencePattern.test(input.actorReference)
    ) throw new AdmissionChallengeClientError("challenge_request_invalid");
    const response = await this.options.http.request(this.options.signer.sign(
      "POST",
      "/internal/skymp/v1/admission-challenges/redeem",
      jsonBytes({ schemaVersion: 1, ...input }),
    ));
    if (response.statusCode !== 200 && response.statusCode !== 202) {
      throw responseError(response.statusCode, response.body);
    }
    const decoded = decodeJson(response.body);
    if (!Value.Check(ChallengeRedeemedSchema, decoded)) {
      throw new AdmissionChallengeClientError("challenge_response_invalid");
    }
    if (
      (response.statusCode === 200 && decoded.status !== "accepted")
      || (response.statusCode === 202 && decoded.status !== "pending")
    ) throw new AdmissionChallengeClientError("challenge_response_invalid");
    if (decoded.status === "accepted" && !validTimestamp(decoded.binding.expiresAt)) {
      throw new AdmissionChallengeClientError("challenge_response_invalid");
    }
    return Object.freeze(decoded);
  }
}

function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new AdmissionChallengeClientError("challenge_response_invalid");
  }
}

function validTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

function responseError(statusCode: number, body: Uint8Array): AdmissionChallengeClientError {
  const parsed = decodeJson(body);
  if (
    typeof parsed === "object"
    && parsed !== null
    && !Array.isArray(parsed)
    && Object.keys(parsed).length === 1
    && "code" in parsed
    && typeof parsed.code === "string"
    && /^[a-z][a-z0-9_]{0,63}$/u.test(parsed.code)
  ) return new AdmissionChallengeClientError(parsed.code);
  return new AdmissionChallengeClientError(statusCode >= 500 ? "challenge_unavailable" : "challenge_denied");
}

interface PendingAdmission {
  readonly credential: PendingAdmissionCredential;
  readonly abortController: AbortController;
}

export class AdmissionController {
  readonly #pending = new Map<string, PendingAdmission>();
  readonly #synchronizing = new Map<string, AbortController>();
  #started = false;
  #stopped = false;

  constructor(private readonly options: {
    port: SkyMpServerPort;
    challenges: AdmissionChallengeClient;
    registry: SessionRegistry;
    logger: SafeLogger;
    adoptBinding?(binding: AdmissionBinding, actorReference: string): AdmissionBinding;
    synchronize(session: RetainedSession, signal: AbortSignal): Promise<SessionResources>;
    wait(milliseconds: number, signal: AbortSignal): Promise<void>;
  }) {}

  get pendingAdmissionCount(): number {
    return this.#pending.size;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stopped = false;
    this.#logState(undefined, "starting");
    this.options.port.onConnection(async (context) => {
      if (!this.#stopped) void this.#admit(context);
    });
    this.options.port.onDisconnect(async (connectionId) => {
      await this.#closeConnection(connectionId);
    });
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    const connectionIds = new Set([
      ...this.#pending.keys(),
      ...this.#synchronizing.keys(),
      ...this.options.registry.connectionIds(),
    ]);
    await Promise.all([...connectionIds].map(async (connectionId) => this.#closeConnection(connectionId)));
  }

  async #admit(context: SkyMpConnectionContext): Promise<void> {
    if (this.#pending.has(context.connectionId) || this.options.registry.get(context.connectionId)) return;
    let lifecycleAbort: AbortController | undefined;
    try {
      await this.#setDurableInput(context.connectionId, false);
      this.#logState(context.connectionId, "connecting");
      const challenge = await this.options.challenges.create({ connectionGuid: context.connectionGuid });
      const pending: PendingAdmission = {
        credential: new PendingAdmissionCredential(challenge.deviceCode),
        abortController: new AbortController(),
      };
      lifecycleAbort = pending.abortController;
      this.#pending.set(context.connectionId, pending);
      this.#logState(context.connectionId, "admitting");
      await this.options.port.sendClientMessage(context.connectionId, {
        type: "veloria.account-link.prompt.v1",
        schemaVersion: 1,
        userCode: challenge.userCode,
        verificationUri: challenge.verificationUri,
        expiresAt: challenge.expiresAt,
      });

      const accepted = await this.#poll(context, pending);
      if (!accepted || this.#pending.get(context.connectionId) !== pending) return;
      this.#completePending(context.connectionId);
      this.#synchronizing.set(context.connectionId, pending.abortController);
      const binding = this.options.adoptBinding?.(accepted, context.actorReference) ?? accepted;
      const session: RetainedSession = {
        connectionId: context.connectionId,
        actorReference: context.actorReference,
        bindingId: binding.bindingId,
        characterId: binding.character.id,
        eventStreamId: binding.eventStreamId,
        worldInstance: context.worldInstance,
        state: "synchronizing",
      };
      this.options.registry.retain(session);
      this.#logState(context.connectionId, "synchronizing");
      const resources = await this.options.synchronize(session, pending.abortController.signal);
      if (!await this.options.registry.attachResources(context.connectionId, resources)) return;
      this.#synchronizing.delete(context.connectionId);
      this.options.registry.transition(context.connectionId, "ready");
      this.#logState(context.connectionId, "ready");
      await this.#setDurableInput(context.connectionId, true);
    } catch (error) {
      if (this.#stopped || lifecycleAbort?.signal.aborted) return;
      await this.#reject(context.connectionId, this.#reasonCode(error));
    }
  }

  async #poll(context: SkyMpConnectionContext, pending: PendingAdmission): Promise<AdmissionBinding | undefined> {
    while (!pending.abortController.signal.aborted) {
      const result = await this.options.challenges.redeem({
        deviceCode: pending.credential.value(),
        connectionGuid: context.connectionGuid,
        actorReference: context.actorReference,
      });
      if (result.status === "accepted") return result.binding;
      await this.options.wait(result.retryAfterMs, pending.abortController.signal);
    }
    return undefined;
  }

  async #reject(connectionId: string, reasonCode: string): Promise<void> {
    this.#logState(connectionId, "rejected", reasonCode);
    this.#clearPending(connectionId);
    this.#abortSynchronization(connectionId);
    await this.options.registry.close(connectionId);
    await this.#disableDurableInput(connectionId);
    await this.options.port.disconnect(connectionId, "admission_rejected");
  }

  async #closeConnection(connectionId: string): Promise<void> {
    const hadPending = this.#pending.has(connectionId);
    const wasSynchronizing = this.#synchronizing.has(connectionId);
    const session = this.options.registry.get(connectionId);
    if (!hadPending && !wasSynchronizing && !session) return;
    this.#clearPending(connectionId);
    this.#abortSynchronization(connectionId);
    if (session) this.#logState(connectionId, "disconnected");
    await this.#disableDurableInput(connectionId);
    await this.options.registry.close(connectionId);
  }

  #clearPending(connectionId: string): void {
    const pending = this.#pending.get(connectionId);
    if (!pending) return;
    pending.abortController.abort();
    pending.credential.zeroize();
    this.#pending.delete(connectionId);
  }

  #completePending(connectionId: string): void {
    const pending = this.#pending.get(connectionId);
    if (!pending) return;
    pending.credential.zeroize();
    this.#pending.delete(connectionId);
  }

  #abortSynchronization(connectionId: string): void {
    const abortController = this.#synchronizing.get(connectionId);
    if (!abortController) return;
    abortController.abort();
    this.#synchronizing.delete(connectionId);
  }

  async #setDurableInput(connectionId: string, enabled: boolean): Promise<void> {
    await this.options.port.sendClientMessage(connectionId, {
      type: "veloria.durable-input.v1",
      enabled,
    });
  }

  async #disableDurableInput(connectionId: string): Promise<void> {
    try {
      await this.#setDurableInput(connectionId, false);
    } catch {
      this.options.logger.warn("client_notification_failed", {
        connectionId,
        reasonCode: "client_unavailable",
      });
    }
  }

  #logState(connectionId: string | undefined, state: ConnectionState, reasonCode?: string): void {
    this.options.logger.info("connection_state", { connectionId, state, reasonCode });
  }

  #reasonCode(error: unknown): string {
    if (typeof error === "object" && error !== null && "code" in error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
    return "admission_failed";
  }
}
