import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { BridgeClock, BridgeRandom } from "../types.js";
import { appendOutboxEvent } from "../repositories/events.js";
import { redactedConnection, uuidBuffer } from "../repositories/boundary.js";
import {
  buildAuthoritativePayloadV1,
  type AuthoritativeEventTypeV1,
  type BridgeObservationAcceptedPayloadDraftV1,
} from "./event-contract.js";
import {
  signAuthoritativeEventV1,
  type ChannelKeyProvider,
} from "./event-mac.js";

const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const inputKeys = ["correlationId", "eventType", "payload", "streamId"].sort();

export interface AppendAuthoritativeEventInput {
  streamId: string;
  eventType: AuthoritativeEventTypeV1;
  payload: BridgeObservationAcceptedPayloadDraftV1;
  correlationId: string;
}

export interface AppendAuthoritativeEventDependencies {
  clock: BridgeClock;
  random: BridgeRandom;
  channelKeys: ChannelKeyProvider;
}

export class AuthoritativeEventPersistenceError extends Error {
  readonly code: "authoritative_event_invalid" | "event_stream_exhausted" | "event_stream_unavailable";

  constructor(code: AuthoritativeEventPersistenceError["code"]) {
    super(code);
    this.name = "AuthoritativeEventPersistenceError";
    this.code = code;
  }
}

function exactInput(input: AppendAuthoritativeEventInput): boolean {
  return typeof input === "object" && input !== null && !Array.isArray(input) &&
    Object.keys(input).sort().join("\0") === inputKeys.join("\0") &&
    typeof input.streamId === "string" && uuidPattern.test(input.streamId) &&
    input.eventType === "bridge.observation.accepted.v1" &&
    typeof input.correlationId === "string" && uuidPattern.test(input.correlationId);
}

function sequenceFromRow(value: unknown): bigint {
  if ((typeof value !== "bigint" && typeof value !== "string") || !/^[0-9]+$/u.test(String(value))) {
    throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
  }
  const sequence = BigInt(value);
  if (sequence < 1n || sequence > maximumUnsignedBigInt) {
    throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
  }
  return sequence;
}

export async function appendEvent(
  suppliedConnection: PoolConnection,
  input: AppendAuthoritativeEventInput,
  dependencies: AppendAuthoritativeEventDependencies,
) {
  if (!exactInput(input) || !dependencies || typeof dependencies.channelKeys?.getChannelKeys !== "function") {
    throw new AuthoritativeEventPersistenceError("authoritative_event_invalid");
  }
  const createdAt = dependencies.clock.now();
  const eventId = dependencies.random.uuidV7();
  if (
    !(createdAt instanceof Date) || Number.isNaN(createdAt.getTime()) ||
    typeof eventId !== "string" || !uuidV7Pattern.test(eventId)
  ) throw new AuthoritativeEventPersistenceError("authoritative_event_invalid");

  const connection = redactedConnection(suppliedConnection);
  const [rows] = await connection.execute<RowDataPacket[]>(
    "SELECT next_sequence FROM character_event_streams WHERE id = ? FOR UPDATE",
    [uuidBuffer(input.streamId)],
  );
  if (rows.length !== 1 || !rows[0]) throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
  const sequence = sequenceFromRow(rows[0].next_sequence);
  if (sequence === maximumUnsignedBigInt) throw new AuthoritativeEventPersistenceError("event_stream_exhausted");
  const sequenceText = sequence.toString();
  const payload = buildAuthoritativePayloadV1(input.eventType, input.payload, sequenceText);
  const event = await signAuthoritativeEventV1({
    eventId,
    streamId: input.streamId,
    sequence: sequenceText,
    schemaVersion: 1,
    eventType: input.eventType,
    createdAt: createdAt.toISOString(),
    payload,
  }, dependencies.channelKeys);

  await connection.execute(
    "UPDATE character_event_streams SET next_sequence = ?, updated_at = ? WHERE id = ?",
    [(sequence + 1n).toString(), createdAt, uuidBuffer(input.streamId)],
  );
  await appendOutboxEvent(connection, {
    id: event.eventId,
    streamId: event.streamId,
    sequenceNumber: sequence,
    eventType: event.eventType,
    schemaVersion: event.schemaVersion,
    payload: event.payload,
    payloadDigest: Buffer.from(event.payloadSha256, "hex"),
    eventKeyVersion: event.keyVersion,
    eventMac: Buffer.from(event.mac, "base64url"),
    deliveryState: "pending",
    availableAt: createdAt,
    correlationId: input.correlationId,
    createdAt,
  });
  return event;
}
