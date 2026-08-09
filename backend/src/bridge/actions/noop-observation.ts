import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import type { BridgeClock, BridgeRandom } from "../types.js";
import { appendEvent } from "../events/append-event.js";
import type { ChannelKeyProvider } from "../events/event-mac.js";
import { BridgeObservationIntentV1Schema, type BridgeObservationIntentV1 } from "../protocol/action-envelope.js";
import {
  BridgeObservationResultV1Schema,
  isBridgeObservationResultV1,
  type BridgeObservationResultV1,
} from "../protocol/action-result.js";
import type {
  ActionAuditProjection,
  ActionConflictAuditProjection,
  ActionContext,
  ActionDomainOutcome,
  ActionHandler,
  RegisteredAction,
} from "./action-registry.js";

export type { BridgeObservationResultV1 } from "../protocol/action-result.js";

type ObservationAuthority = { readonly lock: "observation" };

class NoopObservationHandler implements ActionHandler<BridgeObservationIntentV1, BridgeObservationResultV1, never, ObservationAuthority> {
  readonly type = "bridge.observation.v1";
  readonly version = 1;

  constructor(private readonly dependencies: { clock: BridgeClock; random: BridgeRandom; channelKeys: ChannelKeyProvider }) {}

  async execute(connection: PoolConnection, context: ActionContext, intent: BridgeObservationIntentV1): Promise<BridgeObservationResultV1>;
  async execute(
    connection: PoolConnection,
    context: ActionContext,
    intent: BridgeObservationIntentV1,
    authority: ObservationAuthority,
  ): Promise<ActionDomainOutcome<BridgeObservationResultV1, never>>;
  async execute(
    connection: PoolConnection,
    context: ActionContext,
    intent: BridgeObservationIntentV1,
    authority?: ObservationAuthority,
  ): Promise<BridgeObservationResultV1 | ActionDomainOutcome<BridgeObservationResultV1, never>> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM character_event_streams
       WHERE character_id = ? AND stream_kind = 'character' LIMIT 1`,
      [uuidToBuffer(context.characterId)],
    );
    const streamIdBytes = rows[0]?.id;
    if (!(streamIdBytes instanceof Uint8Array) || rows.length !== 1) throw new Error("action_stream_unavailable");
    const streamId = bufferToUuid(streamIdBytes);
    const event = await appendEvent(connection, {
      streamId,
      eventType: "bridge.observation.accepted.v1",
      correlationId: context.correlationId,
      payload: {
      version: 1,
      actionType: this.type,
      bindingId: context.bindingId,
      characterId: context.characterId,
      observationKind: intent.observationKind,
      },
    }, this.dependencies);
    const result = { observed: true as const, aggregateVersion: event.sequence };
    return authority === undefined ? result : { kind: "accepted", result };
  }
}

const observationAuditProjection: ActionAuditProjection<BridgeObservationIntentV1, BridgeObservationResultV1> = (context, _intent, outcome) => {
  if (outcome.kind !== "accepted") return [];
  const afterVersion = BigInt(outcome.result.aggregateVersion);
  return [{
    characterId: context.characterId,
    aggregateType: "bridge-observation",
    aggregateId: context.characterId,
    beforeVersion: afterVersion - 1n,
    afterVersion,
    outcomeCode: "accepted",
  }];
};

const observationConflictAuditProjection: ActionConflictAuditProjection<BridgeObservationIntentV1> = (context) => [{
  characterId: context.characterId,
  aggregateType: "bridge-observation",
  aggregateId: context.characterId,
  beforeVersion: null,
  afterVersion: null,
  outcomeCode: "rejected",
}];

export function createNoopObservationRegistration(dependencies: {
  clock: BridgeClock;
  random: BridgeRandom;
  channelKeys: ChannelKeyProvider;
}): RegisteredAction<BridgeObservationIntentV1, BridgeObservationResultV1, never, undefined, ObservationAuthority> {
  return {
    type: "bridge.observation.v1",
    version: 1,
    intentSchema: BridgeObservationIntentV1Schema,
    intentValidator: () => true,
    resultSchema: BridgeObservationResultV1Schema,
    resultValidator: isBridgeObservationResultV1,
    requiredCapabilities: ["actions"],
    auditProjection: observationAuditProjection,
    conflictAuditProjection: observationConflictAuditProjection,
    prepare: async () => undefined,
    lockAuthority: async () => ({ lock: "observation" }),
    handler: new NoopObservationHandler(dependencies),
    risk: "low",
    rateLimit: { limit: 20, windowSeconds: 60 },
    maximumIntentBytes: 256,
  };
}
