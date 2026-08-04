import { createHash } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { appendOutboxEvent, reserveNextSequence } from "../repositories/events.js";
import type { BridgeClock, BridgeRandom } from "../types.js";
import { BridgeObservationIntentV1Schema, type BridgeObservationIntentV1 } from "../protocol/action-envelope.js";
import {
  BridgeObservationResultV1Schema,
  isBridgeObservationResultV1,
  stableJsonBytes,
  type BridgeObservationResultV1,
} from "../protocol/action-result.js";
import type { ActionContext, ActionHandler, RegisteredAction } from "./action-registry.js";

export type { BridgeObservationResultV1 } from "../protocol/action-result.js";

class NoopObservationHandler implements ActionHandler<BridgeObservationIntentV1, BridgeObservationResultV1> {
  readonly type = "bridge.observation.v1";
  readonly version = 1;

  constructor(private readonly dependencies: { clock: BridgeClock; random: BridgeRandom }) {}

  async execute(connection: PoolConnection, context: ActionContext, intent: BridgeObservationIntentV1) {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM character_event_streams
       WHERE character_id = ? AND stream_kind = 'character' LIMIT 1 FOR UPDATE`,
      [uuidToBuffer(context.characterId)],
    );
    const streamIdBytes = rows[0]?.id;
    if (!(streamIdBytes instanceof Uint8Array) || rows.length !== 1) throw new Error("action_stream_unavailable");
    const streamId = bufferToUuid(streamIdBytes);
    const createdAt = this.dependencies.clock.now();
    if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) throw new Error("action_clock_invalid");
    const sequence = await reserveNextSequence(connection, streamId, createdAt);
    const payload = {
      version: 1,
      actionType: this.type,
      aggregateVersion: sequence.toString(),
      bindingId: context.bindingId,
      characterId: context.characterId,
      observationKind: intent.observationKind,
    };
    await appendOutboxEvent(connection, {
      id: this.dependencies.random.uuidV7(),
      streamId,
      sequenceNumber: sequence,
      eventType: "bridge.observation.accepted.v1",
      schemaVersion: 1,
      payload,
      payloadDigest: createHash("sha256").update(stableJsonBytes(payload)).digest(),
      deliveryState: "pending",
      availableAt: createdAt,
      correlationId: context.correlationId,
      createdAt,
    });
    return { observed: true as const, aggregateVersion: sequence.toString() };
  }
}

export function createNoopObservationRegistration(dependencies: {
  clock: BridgeClock;
  random: BridgeRandom;
}): RegisteredAction<BridgeObservationIntentV1, BridgeObservationResultV1> {
  return {
    type: "bridge.observation.v1",
    version: 1,
    intentSchema: BridgeObservationIntentV1Schema,
    resultSchema: BridgeObservationResultV1Schema,
    resultValidator: isBridgeObservationResultV1,
    handler: new NoopObservationHandler(dependencies),
    risk: "low",
    rateLimit: { limit: 20, windowSeconds: 60 },
    maximumIntentBytes: 256,
  };
}
