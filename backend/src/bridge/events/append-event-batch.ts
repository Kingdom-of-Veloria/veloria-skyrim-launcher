import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { bufferToUuid } from "../../db/uuid.js";
import { appendOutboxEvent } from "../repositories/events.js";
import { redactedConnection, uuidBuffer } from "../repositories/boundary.js";
import {
  buildAuthoritativePayloadV1,
  hasExactOwnDataProperties,
  type AuthoritativeEventTypeV1,
  type AuthoritativeEventV1,
  type AuthoritativePayloadDraftV1,
  type EconomyTransferCommittedPayloadDraftV1,
  type InventoryStackChangedPayloadDraftV1,
  type InventoryWorldDropChangedPayloadDraftV1,
  type BridgeObservationAcceptedPayloadDraftV1,
} from "./event-contract.js";
import { signAuthoritativeEventV1 } from "./event-mac.js";
import {
  AuthoritativeEventPersistenceError,
  type AppendAuthoritativeEventDependencies,
} from "./append-event.js";

const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const inputKeys = ["correlationId", "eventType", "payload", "streamId"].sort();

export type AppendAuthoritativeEventBatchDraft =
  | { streamId: string; eventType: "bridge.observation.accepted.v1"; payload: BridgeObservationAcceptedPayloadDraftV1; correlationId: string }
  | { streamId: string; eventType: "economy.transfer.committed.v1"; payload: EconomyTransferCommittedPayloadDraftV1; correlationId: string }
  | { streamId: string; eventType: "inventory.stack.changed.v1"; payload: InventoryStackChangedPayloadDraftV1; correlationId: string }
  | { streamId: string; eventType: "inventory.world-drop.changed.v1"; payload: InventoryWorldDropChangedPayloadDraftV1; correlationId: string };

type Snapshot = AppendAuthoritativeEventBatchDraft;

function invalid(): never { throw new AuthoritativeEventPersistenceError("authoritative_event_invalid"); }

function snapshotDraft(input: AppendAuthoritativeEventBatchDraft): Snapshot {
  if (!hasExactOwnDataProperties(input, inputKeys)) invalid();
  const streamId = input.streamId;
  const eventType = input.eventType;
  const correlationId = input.correlationId;
  if (typeof streamId !== "string" || !uuidPattern.test(streamId) || typeof correlationId !== "string" || !uuidPattern.test(correlationId)) invalid();
  try {
    if (eventType === "bridge.observation.accepted.v1") {
      const payload = buildAuthoritativePayloadV1(eventType, input.payload, "1");
      return Object.freeze({ streamId, eventType, correlationId, payload: Object.freeze({ version: payload.version, actionType: payload.actionType, bindingId: payload.bindingId, characterId: payload.characterId, observationKind: payload.observationKind }) });
    }
    if (eventType === "economy.transfer.committed.v1") {
      const payload = buildAuthoritativePayloadV1(eventType, input.payload, "1");
      return Object.freeze({ streamId, eventType, correlationId, payload: Object.freeze({ version: payload.version, actionType: payload.actionType, amountMinor: payload.amountMinor, balanceMinor: payload.balanceMinor, characterId: payload.characterId, direction: payload.direction, transactionId: payload.transactionId, walletVersion: payload.walletVersion }) });
    }
    if (eventType === "inventory.stack.changed.v1") {
      const payload = buildAuthoritativePayloadV1(eventType, input.payload, "1");
      return Object.freeze({ streamId, eventType, correlationId, payload: Object.freeze({ version: payload.version, actionType: payload.actionType, characterId: payload.characterId, stackId: payload.stackId, itemDefinitionId: payload.itemDefinitionId, quantity: payload.quantity, inventoryVersion: payload.inventoryVersion }) });
    }
    if (eventType === "inventory.world-drop.changed.v1") {
      const payload = buildAuthoritativePayloadV1(eventType, input.payload, "1");
      return Object.freeze({ streamId, eventType, correlationId, payload: Object.freeze({ version: payload.version, actionType: payload.actionType, characterId: payload.characterId, dropId: payload.dropId, itemDefinitionId: payload.itemDefinitionId, quantity: payload.quantity, state: payload.state, dropVersion: payload.dropVersion }) });
    }
  } catch { invalid(); }
  invalid();
}

function sequenceFromRow(value: unknown): bigint {
  if ((typeof value !== "bigint" && typeof value !== "string") || !/^[0-9]+$/u.test(String(value))) throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
  const sequence = BigInt(value);
  if (sequence < 1n || sequence > maximumUnsignedBigInt) throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
  return sequence;
}

function expectedCharacterId(draft: Snapshot): string { return draft.payload.characterId; }

export async function appendEventsInOrder(
  suppliedConnection: PoolConnection,
  drafts: readonly AppendAuthoritativeEventBatchDraft[],
  dependencies: AppendAuthoritativeEventDependencies,
): Promise<AuthoritativeEventV1[]> {
  if (!Array.isArray(drafts) || drafts.length === 0 || !dependencies || typeof dependencies.channelKeys?.getChannelKeys !== "function") invalid();
  const snapshots = drafts.map(snapshotDraft);
  const streamIds = [...new Set(snapshots.map((draft) => draft.streamId))].sort((left, right) => Buffer.compare(uuidBuffer(left), uuidBuffer(right)));
  const connection = redactedConnection(suppliedConnection);
  const streams = new Map<string, { nextSequence: bigint; characterId: string }>();

  for (const streamId of streamIds) {
    const [rows] = await connection.execute<RowDataPacket[]>(
      "SELECT next_sequence, character_id FROM character_event_streams WHERE id = ? FOR UPDATE",
      [uuidBuffer(streamId)],
    );
    if (rows.length !== 1 || !rows[0]) throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
    try {
      streams.set(streamId, { nextSequence: sequenceFromRow(rows[0].next_sequence), characterId: bufferToUuid(rows[0].character_id) });
    } catch { throw new AuthoritativeEventPersistenceError("event_stream_unavailable"); }
  }
  for (const streamId of streamIds) {
    const [recoveryRows] = await connection.execute<RowDataPacket[]>(
      "SELECT recovery_state FROM bridge_stream_recovery WHERE stream_id = ? LIMIT 1 FOR UPDATE",
      [uuidBuffer(streamId)],
    );
    if (recoveryRows.length !== 0) throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
  }
  for (const draft of snapshots) {
    if (streams.get(draft.streamId)?.characterId !== expectedCharacterId(draft)) throw new AuthoritativeEventPersistenceError("authoritative_event_invalid");
  }

  const createdAt = dependencies.clock.now();
  if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) invalid();
  const nextSequences = new Map([...streams].map(([streamId, state]) => [streamId, state.nextSequence]));
  const events: AuthoritativeEventV1[] = [];
  for (const draft of snapshots) {
    const sequence = nextSequences.get(draft.streamId);
    if (sequence === undefined || sequence === maximumUnsignedBigInt) throw new AuthoritativeEventPersistenceError("event_stream_exhausted");
    const eventId = dependencies.random.uuidV7();
    if (typeof eventId !== "string" || !uuidV7Pattern.test(eventId)) invalid();
    const sequenceText = sequence.toString();
    const payload = buildAuthoritativePayloadV1(draft.eventType, draft.payload as AuthoritativePayloadDraftV1, sequenceText);
    events.push(await signAuthoritativeEventV1({ eventId, streamId: draft.streamId, sequence: sequenceText, schemaVersion: 1, eventType: draft.eventType, createdAt: createdAt.toISOString(), payload } as never, dependencies.channelKeys));
    nextSequences.set(draft.streamId, sequence + 1n);
  }
  for (const streamId of streamIds) {
    const nextSequence = nextSequences.get(streamId);
    if (nextSequence === undefined) invalid();
    const [updated] = await connection.execute<ResultSetHeader>(
      "UPDATE character_event_streams SET next_sequence = ?, updated_at = ? WHERE id = ?",
      [nextSequence.toString(), createdAt, uuidBuffer(streamId)],
    );
    if (updated.affectedRows !== 1) {
      throw new AuthoritativeEventPersistenceError("event_stream_unavailable");
    }
  }
  for (const [index, event] of events.entries()) {
    const draft = snapshots[index];
    if (!draft) invalid();
    await appendOutboxEvent(connection, {
      id: event.eventId, streamId: event.streamId, sequenceNumber: BigInt(event.sequence), eventType: event.eventType,
      schemaVersion: event.schemaVersion, payload: event.payload, payloadDigest: Buffer.from(event.payloadSha256, "hex"),
      eventKeyVersion: event.keyVersion, eventMac: Buffer.from(event.mac, "base64url"), deliveryState: "pending",
      availableAt: createdAt, correlationId: draft.correlationId, createdAt,
    });
  }
  return events;
}
