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

export interface DurableSequenceStore<TTransaction = unknown> {
  load(streamId: string): Promise<string | undefined>;
  transact<TResult>(
    streamId: string,
    operation: (
      transaction: TTransaction,
      currentSequence: string,
    ) => Promise<{ result: TResult; appliedSequence?: string }>,
  ): Promise<TResult>;
}

export interface AuthoritativeEventHandler<TTransaction = unknown> {
  applyEvent(event: AuthoritativeEvent, transaction: TTransaction): Promise<void>;
  applySnapshot(snapshot: SnapshotEnvelopeV1, transaction: TTransaction): Promise<void>;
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

export class EventApplier<TTransaction = unknown> {
  readonly #snapshotVerifier: SnapshotMacVerifier;

  constructor(private readonly options: {
    channelKeys: ChannelKeyProvider;
    durableStore: DurableSequenceStore<TTransaction>;
    handler: AuthoritativeEventHandler<TTransaction>;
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
    return await this.options.durableStore.transact<EventApplication>(
      event.streamId,
      async (transaction, currentValue) => {
      const current = sequence(currentValue);
      if (incoming <= current) return { result: { outcome: "duplicate", sequence: event.sequence } as const };
      if (incoming !== current + 1n) {
        return { result: { outcome: "gap", expectedSequence: (current + 1n).toString() } as const };
      }
      await this.options.handler.applyEvent(event, transaction);
      return {
        result: { outcome: "applied", sequence: event.sequence } as const,
        appliedSequence: event.sequence,
      };
      },
    );
  }

  async applySnapshot(value: unknown, expectedStreamId: string): Promise<"applied" | "duplicate"> {
    if (!exactSnapshot(value) || value.streamId !== expectedStreamId) throw new Error("snapshot_invalid");
    const through = sequence(value.throughSequence);
    if (through !== sequence(value.aggregateVersion)
      || createHash("sha256").update(stableJsonBytes(value.payload)).digest("hex") !== value.payloadSha256
      || !await this.#snapshotVerifier.verify(value)) throw new Error("snapshot_invalid");
    return await this.options.durableStore.transact<"applied" | "duplicate">(
      value.streamId,
      async (transaction, currentValue) => {
      const current = sequence(currentValue);
      if (through <= current) return { result: "duplicate" as const };
      await this.options.handler.applySnapshot(value, transaction);
      return { result: "applied" as const, appliedSequence: value.throughSequence };
      },
    );
  }
}
