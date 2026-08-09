import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { BridgeClock } from "../types.js";
import type {
  BridgeChannelCredentialService,
  BridgeEnvironment,
  ChannelScope,
} from "../security/channel-credentials.js";
import { AuthoritativeEventSchema, type AuthoritativeEvent } from "./event-contract.js";
import {
  AcknowledgementError,
  type AcknowledgementService,
  type DeliveredEventProof,
} from "./acknowledge.js";
import type { ReplayService } from "./replay.js";
import type { ClaimedAuthoritativeEvent } from "./claim-events.js";
import type { PoisonEventQuarantine } from "./quarantine.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const sequencePattern = "^[1-9][0-9]{0,19}$";
const isoPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";

export const EventFrameV1Schema = Type.Object({
  type: Type.Literal("event"),
  version: Type.Literal(1),
  event: AuthoritativeEventSchema,
}, { additionalProperties: false });

export const AckFrameV1Schema = Type.Object({
  type: Type.Literal("ack"),
  version: Type.Literal(1),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  sequence: Type.String({ minLength: 1, maxLength: 20, pattern: sequencePattern }),
}, { additionalProperties: false });

export const ReplayRequestFrameV1Schema = Type.Object({
  type: Type.Literal("replay_request"),
  version: Type.Literal(1),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  expectedSequence: Type.String({ minLength: 1, maxLength: 20, pattern: sequencePattern }),
}, { additionalProperties: false });

export const HeartbeatFrameV1Schema = Type.Object({
  type: Type.Literal("heartbeat"),
  version: Type.Literal(1),
  sentAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoPattern }),
}, { additionalProperties: false });

export const ErrorFrameV1Schema = Type.Object({
  type: Type.Literal("error"),
  version: Type.Literal(1),
  code: Type.Union([
    Type.Literal("frame_invalid"),
    Type.Literal("acknowledgement_invalid"),
    Type.Literal("replay_denied"),
    Type.Literal("replay_gap"),
    Type.Literal("temporarily_unavailable"),
  ]),
}, { additionalProperties: false });

export type EventFrameV1 = Static<typeof EventFrameV1Schema>;
export type AckFrameV1 = Static<typeof AckFrameV1Schema>;
export type ReplayRequestFrameV1 = Static<typeof ReplayRequestFrameV1Schema>;
export type HeartbeatFrameV1 = Static<typeof HeartbeatFrameV1Schema>;
export type ErrorFrameV1 = Static<typeof ErrorFrameV1Schema>;

export class ChannelSessionError extends Error {
  constructor(readonly code: "channel_denied" | "channel_limit_reached") {
    super(code);
    this.name = "ChannelSessionError";
  }
}

export class ChannelFrameError extends Error {
  readonly code = "frame_invalid";

  constructor() {
    super("frame_invalid");
    this.name = "ChannelFrameError";
  }
}

export interface ActiveChannelLease {
  readonly serverId: string;
  close(): void;
}

export class ActiveChannelRegistry {
  readonly #counts = new Map<string, number>();

  constructor(private readonly maximumPerServer = 1) {
    if (!Number.isSafeInteger(maximumPerServer) || maximumPerServer < 1 || maximumPerServer > 16) {
      throw new ChannelSessionError("channel_limit_reached");
    }
  }

  open(serverId: string): ActiveChannelLease {
    const count = this.#counts.get(serverId) ?? 0;
    if (count >= this.maximumPerServer) throw new ChannelSessionError("channel_limit_reached");
    this.#counts.set(serverId, count + 1);
    let active = true;
    return Object.freeze({
      serverId,
      close: () => {
        if (!active) return;
        active = false;
        const current = this.#counts.get(serverId) ?? 1;
        if (current <= 1) this.#counts.delete(serverId);
        else this.#counts.set(serverId, current - 1);
      },
    });
  }
}

export function isSecureBridgeTransport(
  mode: BridgeEnvironment,
  transport: { encrypted: boolean; forwardedProto?: string; trustedProxy?: boolean },
): boolean {
  if (mode !== "production") return true;
  if (transport.encrypted) return true;
  return transport.trustedProxy === true && transport.forwardedProto === "https";
}

export async function authorizeChannelUpgrade(input: {
  authorization: string | undefined;
  requestTarget: string;
  serverId: string;
  environment: BridgeEnvironment;
  credentials: Pick<BridgeChannelCredentialService, "reserve">;
  registry: ActiveChannelRegistry;
}): Promise<{
  serverId: string;
  environment: BridgeEnvironment;
  scopes: readonly ChannelScope[];
  credentialReservation: Awaited<ReturnType<BridgeChannelCredentialService["reserve"]>>;
  lease: ActiveChannelLease;
}> {
  if (input.requestTarget !== "/internal/skymp/v1/events/socket") {
    throw new ChannelSessionError("channel_denied");
  }
  const match = /^BridgeChannel ([A-Za-z0-9_-]{43})$/u.exec(input.authorization ?? "");
  if (!match) throw new ChannelSessionError("channel_denied");
  const lease = input.registry.open(input.serverId);
  try {
    const credentialReservation = await input.credentials.reserve({
      credential: match[1] as string,
      serverId: input.serverId,
      environment: input.environment,
    });
    if (credentialReservation.serverId !== lease.serverId) {
      await credentialReservation.release();
      throw new ChannelSessionError("channel_denied");
    }
    return {
      serverId: credentialReservation.serverId,
      environment: credentialReservation.environment,
      scopes: credentialReservation.scopes,
      credentialReservation,
      lease,
    };
  } catch (error) {
    lease.close();
    throw error;
  }
}

export class SerializedChannelOperations {
  #tail: Promise<void> = Promise.resolve();
  #failed = false;

  constructor(private readonly onFailure: (error: unknown) => void | Promise<void>) {}

  enqueue(operation: () => void | Promise<void>): Promise<void> {
    const pending = this.enqueuePending(operation);
    return pending.then(() => {}, () => {});
  }

  enqueueReporting(operation: () => void | Promise<void>): Promise<void> {
    return this.enqueuePending(operation);
  }

  enqueueCleanup(operation: () => void | Promise<void>): Promise<void> {
    const pending = this.#tail.then(operation, operation);
    this.#tail = pending.catch(() => {});
    return pending;
  }

  private enqueuePending(operation: () => void | Promise<void>): Promise<void> {
    const pending = this.#tail.then(async () => {
      if (!this.#failed) await operation();
      else throw new ChannelFrameError();
    });
    this.#tail = pending.catch(async (error) => {
      if (this.#failed) return;
      this.#failed = true;
      await this.onFailure(error);
    }).catch(() => {});
    return pending;
  }
}

function safeErrorCode(error: unknown): ErrorFrameV1["code"] {
  const code = typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code : undefined;
  if (code === "acknowledgement_invalid" || code === "replay_denied" || code === "replay_gap") return code;
  return "temporarily_unavailable";
}

export class EventChannelSession {
  readonly #deliveredThrough = new Map<string, bigint>();
  readonly #acknowledgedThrough = new Map<string, bigint>();
  readonly #deliveryProofs = new Map<string, Map<bigint, DeliveredEventProof>>();
  readonly #pendingClaims = new Map<string, ClaimedAuthoritativeEvent>();
  #closed = false;

  constructor(private readonly dependencies: {
    serverId: string;
    acknowledgements: AcknowledgementService;
    replay: ReplayService;
    quarantine?: Pick<PoisonEventQuarantine, "recordFailure">;
    send(frame: string): void | Promise<void>;
    clock: BridgeClock;
  }) {}

  async heartbeat(): Promise<void> {
    await this.send({ type: "heartbeat", version: 1, sentAt: this.dependencies.clock.now().toISOString() });
  }

  async resume(): Promise<void> {
    try {
      for (const page of await this.dependencies.replay.resume(this.dependencies.serverId)) {
        await this.sendEvents(page.events);
      }
    } catch (error) {
      await this.sendError(safeErrorCode(error));
    }
  }

  async receive(value: string | Uint8Array): Promise<void> {
    let frame: unknown;
    try {
      const bytes = typeof value === "string" ? Buffer.byteLength(value, "utf8") : value.byteLength;
      if (bytes > 65_536) throw new Error();
      frame = JSON.parse(typeof value === "string" ? value : Buffer.from(value).toString("utf8")) as unknown;
    } catch {
      await this.sendError("frame_invalid");
      return;
    }
    if (Value.Check(AckFrameV1Schema, frame)) {
      const through = this.#deliveredThrough.get(frame.streamId);
      if (through === undefined) {
        await this.sendError("acknowledgement_invalid");
        return;
      }
      try {
        const acknowledgedSequence = BigInt(frame.sequence);
        const acknowledgedThrough = this.#acknowledgedThrough.get(frame.streamId) ?? 0n;
        if (acknowledgedSequence > through) throw new AcknowledgementError();
        const proofs = this.#deliveryProofs.get(frame.streamId) ?? new Map();
        const deliveredEvents: DeliveredEventProof[] = [];
        if (acknowledgedSequence > acknowledgedThrough) {
          for (let sequence = acknowledgedThrough + 1n; sequence <= acknowledgedSequence; sequence += 1n) {
            const proof = proofs.get(sequence);
            if (!proof) throw new AcknowledgementError();
            deliveredEvents.push(proof);
          }
        }
        const settledThrough = BigInt(await this.dependencies.acknowledgements.acknowledge({
          serverId: this.dependencies.serverId,
          streamId: frame.streamId,
          sequence: frame.sequence,
          deliveredFrom: (acknowledgedThrough + 1n).toString(),
          deliveredThrough: through.toString(),
          deliveredEvents,
          updatedAt: this.dependencies.clock.now(),
        }));
        if (settledThrough < acknowledgedThrough || settledThrough > through) throw new AcknowledgementError();
        this.#acknowledgedThrough.set(frame.streamId, settledThrough);
        for (const [sequence, proof] of proofs) {
          if (sequence <= settledThrough) {
            proofs.delete(sequence);
            if (proof.mode === "claimed") this.#pendingClaims.delete(proof.eventId);
          }
        }
      } catch (error) {
        await this.sendError(safeErrorCode(error));
      }
      return;
    }
    if (Value.Check(ReplayRequestFrameV1Schema, frame)) {
      try {
        await this.sendEvents(await this.dependencies.replay.loadPage({
          serverId: this.dependencies.serverId,
          streamId: frame.streamId,
          expectedSequence: frame.expectedSequence,
          limit: 100,
        }));
      } catch (error) {
        await this.sendError(safeErrorCode(error));
      }
      return;
    }
    if (Value.Check(HeartbeatFrameV1Schema, frame)) {
      await this.heartbeat();
      return;
    }
    await this.sendError("frame_invalid");
  }

  async deliver(events: readonly AuthoritativeEvent[]): Promise<void> {
    await this.sendEvents(events);
  }

  async deliverClaimed(claims: readonly ClaimedAuthoritativeEvent[]): Promise<void> {
    for (const claim of claims) {
      await this.sendEvents([claim.event], () => ({
        mode: "claimed",
        eventId: claim.event.eventId,
        streamId: claim.event.streamId,
        sequence: claim.event.sequence,
        leaseOwner: claim.leaseOwner,
        leaseToken: claim.leaseToken,
        deliveryAttempts: claim.deliveryAttempts,
      }));
      const proof = this.#deliveryProofs.get(claim.event.streamId)?.get(BigInt(claim.event.sequence));
      if (proof?.mode === "claimed" && proof.eventId === claim.event.eventId) {
        this.#pendingClaims.set(claim.event.eventId, claim);
      }
    }
  }

  async close(disposition: "retry" | "shutdown" = "retry"): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const claims = [...this.#pendingClaims.values()];
    this.#pendingClaims.clear();
    if (disposition === "shutdown") {
      await this.dependencies.acknowledgements.release(claims, "shutdown");
      return;
    }
    const retryable: ClaimedAuthoritativeEvent[] = [];
    for (const claim of claims) {
      if (claim.deliveryAttempts >= 5) {
        if (this.dependencies.quarantine) {
          await this.dependencies.quarantine.recordFailure({
            streamId: claim.event.streamId,
            eventId: claim.event.eventId,
            leaseOwner: claim.leaseOwner,
            leaseToken: claim.leaseToken,
            deliveryAttempts: claim.deliveryAttempts,
            failedAt: this.dependencies.clock.now(),
          });
        }
        continue;
      }
      retryable.push(claim);
    }
    await this.dependencies.acknowledgements.release(retryable, "retry");
  }

  private async sendEvents(
    events: readonly AuthoritativeEvent[],
    proofForEvent: (event: AuthoritativeEvent) => DeliveredEventProof = (event) => ({
      mode: "replay",
      eventId: event.eventId,
      streamId: event.streamId,
      sequence: event.sequence,
    }),
  ): Promise<void> {
    for (const event of events) {
      const sequence = BigInt(event.sequence);
      let previous = this.#deliveredThrough.get(event.streamId);
      if (previous === undefined) {
        previous = BigInt(await this.dependencies.acknowledgements.getCursor({
          serverId: this.dependencies.serverId,
          streamId: event.streamId,
        }));
        this.#deliveredThrough.set(event.streamId, previous);
        this.#acknowledgedThrough.set(event.streamId, previous);
      }
      if (sequence > previous + 1n) {
        await this.sendError("replay_gap");
        return;
      }
      const acknowledgedThrough = this.#acknowledgedThrough.get(event.streamId) ?? previous;
      const proofs = this.#deliveryProofs.get(event.streamId) ?? new Map<bigint, DeliveredEventProof>();
      this.#deliveryProofs.set(event.streamId, proofs);
      if (sequence > acknowledgedThrough && !proofs.has(sequence) && proofs.size >= 100) {
        await this.sendError("temporarily_unavailable");
        return;
      }
      await this.send({ type: "event", version: 1, event });
      if (sequence > acknowledgedThrough) {
        const proof = proofForEvent(event);
        const existing = proofs.get(sequence);
        if (!existing || proof.mode === "claimed" || existing.mode === "replay") proofs.set(sequence, proof);
      }
      if (sequence > previous) this.#deliveredThrough.set(event.streamId, sequence);
    }
  }

  private async sendError(code: ErrorFrameV1["code"]): Promise<void> {
    await this.send({ type: "error", version: 1, code });
  }

  private async send(frame: EventFrameV1 | HeartbeatFrameV1 | ErrorFrameV1): Promise<void> {
    const valid = frame.type === "event"
      ? Value.Check(EventFrameV1Schema, frame)
      : frame.type === "heartbeat"
        ? Value.Check(HeartbeatFrameV1Schema, frame)
        : Value.Check(ErrorFrameV1Schema, frame);
    if (!valid) throw new ChannelFrameError();
    await this.dependencies.send(JSON.stringify(frame));
  }
}
