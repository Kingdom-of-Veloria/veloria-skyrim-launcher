import { Value } from "@sinclair/typebox/value";
import { ErrorFrameV1Schema, EventFrameV1Schema } from "../bridge/events/channel-session.js";
import type { AuthoritativeEvent } from "../bridge/events/event-contract.js";
import type { ChannelKeyProvider } from "../bridge/events/event-mac.js";
import type { SnapshotEnvelopeV1 } from "../bridge/events/snapshot-provider.js";
import { stableJsonBytes } from "../bridge/protocol/action-result.js";
import type { AdmissionBinding } from "./admission-client.js";
import {
  EventApplier,
  type AuthoritativeEventHandler,
  type DurableSequenceStore,
  type RetainedAuthoritativeWallet,
  type RetainedAuthoritativeInventory,
} from "./event-applier.js";
import { decodeJsonResponse, responseError, type ReferenceHttpSigner, type ReferenceHttpTransport } from "./http-signer.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const sequencePattern = /^(0|[1-9][0-9]{0,19})$/u;
const maximumSequence = 18_446_744_073_709_551_615n;
const replayPageLimit = 100;
const maximumRecoveryPages = 256;

export interface ReferenceEventConnection {
  send(frame: string): void | Promise<void>;
  close(code?: number, reason?: string): void | Promise<void>;
}

export interface ReferenceEventTransport {
  connect(input: {
    target: string;
    headers: Readonly<Record<string, string>>;
    onFrame(frame: string | Uint8Array): void | Promise<void>;
  }): Promise<ReferenceEventConnection>;
}

export interface EventChannel {
  close(): Promise<void>;
}

interface ChannelCredential {
  credential: string;
  expiresAt: string;
  scopes: ["events:read", "events:ack"];
}

interface RecoveryPage {
  version: 1;
  streamId: string;
  expectedSequence: string;
  events: AuthoritativeEvent[];
  snapshot?: SnapshotEnvelopeV1;
  recoveryId?: string;
  deliveredThroughSequence?: string;
  requiresAcknowledgement?: true;
}

interface SocketReplayState {
  expectedSequence: string;
  remainingInPage: number;
  continueAfterPage: boolean;
}

function sequence(value: string): bigint {
  try {
    const parsed = BigInt(value);
    if (!sequencePattern.test(value) || parsed > maximumSequence || parsed.toString() !== value) throw new Error();
    return parsed;
  } catch {
    throw new Error("snapshot_invalid");
  }
}

function exactObject(value: unknown, keys: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return keys.every((key) => Object.hasOwn(value, key))
    && actual.every((key) => keys.includes(key) || optional.includes(key));
}

function channelCredential(value: unknown): ChannelCredential | undefined {
  if (!exactObject(value, ["credential", "expiresAt", "scopes"])) return undefined;
  if (typeof value.credential !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(value.credential)
    || typeof value.expiresAt !== "string" || !Array.isArray(value.scopes)
    || value.scopes.length !== 2 || value.scopes[0] !== "events:read" || value.scopes[1] !== "events:ack") return undefined;
  return value as unknown as ChannelCredential;
}

function recoveryPage(value: unknown, binding: AdmissionBinding, expectedSequence: string): RecoveryPage | undefined {
  if (!exactObject(value, ["version", "streamId", "expectedSequence", "events"],
    ["snapshot", "recoveryId", "deliveredThroughSequence", "requiresAcknowledgement"])) return undefined;
  if (value.version !== 1 || value.streamId !== binding.eventStreamId || value.expectedSequence !== expectedSequence
    || !Array.isArray(value.events) || value.events.length > replayPageLimit) return undefined;
  if (value.recoveryId !== undefined && (typeof value.recoveryId !== "string" || !uuidPattern.test(value.recoveryId))) return undefined;
  if (value.deliveredThroughSequence !== undefined
    && (typeof value.deliveredThroughSequence !== "string" || !sequencePattern.test(value.deliveredThroughSequence))) return undefined;
  if (value.requiresAcknowledgement !== undefined && value.requiresAcknowledgement !== true) return undefined;
  if ((value.recoveryId === undefined) !== (value.requiresAcknowledgement === undefined)
    || (value.recoveryId === undefined) !== (value.deliveredThroughSequence === undefined)) return undefined;
  return value as unknown as RecoveryPage;
}

export class EventClient<TTransaction = unknown> {
  readonly #channels = new Map<string, { channel: EventChannel; close(reason: string): Promise<void> }>();

  constructor(private readonly options: {
    signer: ReferenceHttpSigner;
    http: ReferenceHttpTransport;
    events: ReferenceEventTransport;
    channelKeys: ChannelKeyProvider;
    durableStore: DurableSequenceStore<TTransaction>;
    walletForBinding?: (bindingId: string) => RetainedAuthoritativeWallet | undefined;
    inventoryForBinding?: (bindingId: string) => RetainedAuthoritativeInventory | undefined;
  }) {}

  async connect(binding: AdmissionBinding, handler: AuthoritativeEventHandler<TTransaction>): Promise<EventChannel> {
    await this.#channels.get(binding.bindingId)?.close("channel_replaced");
    const credentialResponse = await this.options.http.request(this.options.signer.sign(
      "POST", "/internal/skymp/v1/channels", stableJsonBytes({}),
    ));
    if (credentialResponse.statusCode !== 201) throw responseError(credentialResponse);
    const credential = channelCredential(decodeJsonResponse(credentialResponse));
    if (!credential) throw new Error("channel_response_invalid");
    const applier = new EventApplier({
      channelKeys: this.options.channelKeys,
      durableStore: this.options.durableStore,
      handler,
      wallet: this.options.walletForBinding?.(binding.bindingId),
      inventory: this.options.inventoryForBinding?.(binding.bindingId),
    });
    let connection: ReferenceEventConnection | undefined;
    let closed = false;
    let replay: SocketReplayState | undefined;
    let tail = Promise.resolve();
    const closeInvalid = async (reason: string) => {
      if (closed) return;
      closed = true;
      await connection?.close(1008, reason);
      this.#channels.delete(binding.bindingId);
    };
    const onFrame = (frame: string | Uint8Array) => {
      const operation = tail.then(async () => {
        if (closed) return;
        replay = await this.handleFrame(binding, applier, connection!, frame, replay);
      });
      tail = operation.catch(async (error) => {
        const reason = error instanceof Error && error.message === "snapshot_invalid"
          ? "snapshot_invalid" : "authoritative_event_invalid";
        await closeInvalid(reason);
      });
      return tail;
    };
    connection = await this.options.events.connect({
      target: "/internal/skymp/v1/events/socket",
      headers: Object.freeze({
        authorization: `BridgeChannel ${credential.credential}`,
        "x-kov-server-id": this.options.signer.serverId,
      }),
      onFrame,
    });
    const closeChannel = async (reason: string) => {
        if (closed) return;
        closed = true;
        await tail;
        await connection!.close(1000, reason);
        this.#channels.delete(binding.bindingId);
    };
    const channel: EventChannel = Object.freeze({
      close: async () => await closeChannel("channel_closed"),
    });
    this.#channels.set(binding.bindingId, { channel, close: closeChannel });
    return channel;
  }

  async closeBinding(bindingId: string): Promise<void> {
    const channel = this.#channels.get(bindingId);
    if (!channel) return;
    this.#channels.delete(bindingId);
    await channel.close("binding_closed");
  }

  private async handleFrame(
    binding: AdmissionBinding,
    applier: EventApplier<TTransaction>,
    connection: ReferenceEventConnection,
    encoded: string | Uint8Array,
    replay: SocketReplayState | undefined,
  ): Promise<SocketReplayState | undefined> {
    let frame: unknown;
    try {
      const body = typeof encoded === "string" ? encoded : Buffer.from(encoded).toString("utf8");
      if (Buffer.byteLength(body, "utf8") > 65_536) throw new Error();
      frame = JSON.parse(body) as unknown;
    } catch {
      throw new Error("authoritative_event_invalid");
    }
    if (Value.Check(EventFrameV1Schema, frame)) {
      if (frame.event.streamId !== binding.eventStreamId) throw new Error("authoritative_event_invalid");
      const result = await applier.applyEvent(frame.event);
      if (result.outcome === "gap") {
        if (replay) return replay;
        return await this.recover(binding, applier, connection);
      }
      await connection.send(JSON.stringify({
        type: "ack", version: 1, streamId: frame.event.streamId, sequence: result.sequence,
      }));
      if (!replay) return undefined;
      const incoming = sequence(result.sequence);
      const expected = sequence(replay.expectedSequence);
      if (incoming < expected) return replay;
      if (incoming !== expected || replay.remainingInPage < 1) throw new Error("snapshot_invalid");
      const remainingInPage = replay.remainingInPage - 1;
      const nextExpected = (expected + 1n).toString();
      if (remainingInPage > 0) return { ...replay, expectedSequence: nextExpected, remainingInPage };
      if (!replay.continueAfterPage) return undefined;
      return await this.recover(binding, applier, connection);
    }
    if (Value.Check(ErrorFrameV1Schema, frame) && frame.code === "replay_gap") {
      if (replay) return replay;
      return await this.recover(binding, applier, connection);
    }
    throw new Error("authoritative_event_invalid");
  }

  private async recover(
    binding: AdmissionBinding,
    applier: EventApplier<TTransaction>,
    connection: ReferenceEventConnection,
  ): Promise<SocketReplayState | undefined> {
    for (let pageNumber = 0; pageNumber < maximumRecoveryPages; pageNumber += 1) {
      const before = (await this.options.durableStore.load(binding.eventStreamId))?.sequence ?? "0";
      const expectedSequence = (sequence(before) + 1n).toString();
      const target = `/internal/skymp/v1/events?streamId=${binding.eventStreamId}&expectedSequence=${expectedSequence}&limit=${replayPageLimit}`;
      const response = await this.options.http.request(this.options.signer.sign("GET", target, Buffer.alloc(0)));
      if (response.statusCode !== 200) throw responseError(response);
      const page = recoveryPage(decodeJsonResponse(response), binding, expectedSequence);
      if (!page) throw new Error("snapshot_invalid");
      if (page.events.some((event) => event.streamId !== binding.eventStreamId)) {
        throw new Error("authoritative_event_invalid");
      }
      if (!page.snapshot && !page.requiresAcknowledgement) {
        if (page.events.length === 0) return undefined;
        let manifestSequence = sequence(expectedSequence);
        for (const event of page.events) {
          if (sequence(event.sequence) !== manifestSequence) throw new Error("snapshot_invalid");
          manifestSequence += 1n;
        }
        await connection.send(JSON.stringify({
          type: "replay_request", version: 1, streamId: binding.eventStreamId, expectedSequence,
        }));
        return {
          expectedSequence,
          remainingInPage: page.events.length,
          continueAfterPage: page.events.length === replayPageLimit,
        };
      }
      if (!page.requiresAcknowledgement) throw new Error("snapshot_invalid");
      if (page.snapshot) await applier.applySnapshot(page.snapshot, binding.eventStreamId);
      for (const event of page.events) {
        const result = await applier.applyEvent(event);
        if (result.outcome === "gap") throw new Error("snapshot_invalid");
      }
      const durable = (await this.options.durableStore.load(binding.eventStreamId))?.sequence ?? "0";
      if (durable !== page.deliveredThroughSequence || sequence(durable) <= sequence(before)) {
        throw new Error("snapshot_invalid");
      }
      const acknowledgement = stableJsonBytes({
        version: 1,
        recoveryId: page.recoveryId,
        streamId: binding.eventStreamId,
        throughSequence: page.deliveredThroughSequence,
      });
      const acknowledged = await this.options.http.request(this.options.signer.sign(
        "POST", "/internal/skymp/v1/events/recovery/ack", acknowledgement,
      ));
      if (acknowledged.statusCode !== 200) throw responseError(acknowledged);
      const parsed = decodeJsonResponse(acknowledged);
      if (!exactObject(parsed, ["version", "streamId", "acknowledgedSequence"])
        || parsed.version !== 1 || parsed.streamId !== binding.eventStreamId
        || parsed.acknowledgedSequence !== page.deliveredThroughSequence) throw new Error("snapshot_invalid");
    }
    throw new Error("snapshot_invalid");
  }
}
