import { createHash } from "node:crypto";
import type { AuthoritativeEvent } from "../bridge/events/event-contract.js";
import {
  verifyAuthoritativeEventV1,
  verifyAuthoritativeEventV2,
  type ChannelKeyProvider,
} from "../bridge/events/event-mac.js";
import { SnapshotMacVerifier, type SnapshotEnvelopeV1 } from "../bridge/events/snapshot-provider.js";
import { stableJsonBytes } from "../bridge/protocol/action-result.js";

const maximumSequence = 18_446_744_073_709_551_615n;
const sequencePattern = /^(0|[1-9][0-9]{0,19})$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface DurableSequenceStore {
  load(streamId: string): Promise<string | undefined>;
  save(streamId: string, sequence: string): Promise<void>;
}

export interface AuthoritativeEventHandler {
  applyEvent(event: AuthoritativeEvent): Promise<void>;
  applySnapshot(snapshot: SnapshotEnvelopeV1): Promise<void>;
}

export type EventApplication =
  | { outcome: "applied" | "duplicate"; sequence: string }
  | { outcome: "gap"; expectedSequence: string };

function sequence(value: string, allowZero = true): bigint {
  try {
    const parsed = BigInt(value);
    if (!sequencePattern.test(value) || parsed > maximumSequence || parsed.toString() !== value
      || (!allowZero && parsed === 0n)) throw new Error();
    return parsed;
  } catch {
    throw new Error("authoritative_event_invalid");
  }
}

function exactSnapshot(value: unknown): value is SnapshotEnvelopeV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = ["schemaVersion", "streamId", "throughSequence", "aggregateVersion", "payload", "payloadSha256", "mac"];
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key))
    && record.schemaVersion === 1 && typeof record.streamId === "string" && uuidPattern.test(record.streamId)
    && typeof record.throughSequence === "string" && typeof record.aggregateVersion === "string"
    && typeof record.payload === "object" && record.payload !== null && !Array.isArray(record.payload)
    && typeof record.payloadSha256 === "string" && /^[0-9a-f]{64}$/u.test(record.payloadSha256)
    && typeof record.mac === "string" && /^[A-Za-z0-9_-]{43}$/u.test(record.mac);
}

export class EventApplier {
  readonly #snapshotVerifier: SnapshotMacVerifier;

  constructor(private readonly options: {
    channelKeys: ChannelKeyProvider;
    durableStore: DurableSequenceStore;
    handler: AuthoritativeEventHandler;
  }) {
    this.#snapshotVerifier = new SnapshotMacVerifier(options.channelKeys);
  }

  async expectedSequence(streamId: string): Promise<string> {
    return (sequence((await this.options.durableStore.load(streamId)) ?? "0") + 1n).toString();
  }

  async applyEvent(event: AuthoritativeEvent): Promise<EventApplication> {
    const verified = event.schemaVersion === 1
      ? await verifyAuthoritativeEventV1(event, this.options.channelKeys)
      : event.schemaVersion === 2
        ? await verifyAuthoritativeEventV2(event, this.options.channelKeys)
        : false;
    if (!verified) throw new Error("authoritative_event_invalid");
    const incoming = sequence(event.sequence, false);
    const current = sequence((await this.options.durableStore.load(event.streamId)) ?? "0");
    if (incoming <= current) return { outcome: "duplicate", sequence: event.sequence };
    if (incoming !== current + 1n) return { outcome: "gap", expectedSequence: (current + 1n).toString() };
    await this.options.handler.applyEvent(event);
    await this.options.durableStore.save(event.streamId, event.sequence);
    return { outcome: "applied", sequence: event.sequence };
  }

  async applySnapshot(value: unknown, expectedStreamId: string): Promise<"applied" | "duplicate"> {
    if (!exactSnapshot(value) || value.streamId !== expectedStreamId) throw new Error("snapshot_invalid");
    const through = sequence(value.throughSequence);
    if (through !== sequence(value.aggregateVersion)
      || createHash("sha256").update(stableJsonBytes(value.payload)).digest("hex") !== value.payloadSha256
      || !await this.#snapshotVerifier.verify(value)) throw new Error("snapshot_invalid");
    const current = sequence((await this.options.durableStore.load(value.streamId)) ?? "0");
    if (through <= current) return "duplicate";
    await this.options.handler.applySnapshot(value);
    await this.options.durableStore.save(value.streamId, value.throughSequence);
    return "applied";
  }
}
