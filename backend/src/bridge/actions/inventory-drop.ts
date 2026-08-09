import type { Pool, PoolConnection } from "mysql2/promise";
import type { BridgeClock, BridgeRandom } from "../types.js";
import type { ChannelKeyProvider } from "../events/event-mac.js";
import { appendEventsInOrder, type AppendAuthoritativeEventBatchDraft } from "../events/append-event-batch.js";
import { AuthoritativeEventPersistenceError } from "../events/append-event.js";
import { BridgeRepositoryError } from "../repositories/boundary.js";
import {
  discoverInventoryStack, findActiveInventoryWorldStreams, findInventoryActionRequestId, findInventoryCharacterStream,
  InventoryRepositoryError, lockInventoryDropAuthority,
  persistInventoryDrop, type InventoryStackHint, type LockedInventoryDropAuthority,
} from "../repositories/inventory.js";
import {
  InventoryContractError, InventoryDropAcceptedResultV1Schema, InventoryDropIntentV1Schema, InventoryRejectedResultV1Schema,
  isInventoryDropAcceptedResultV1, isInventoryDropIntentV1, isInventoryRejectedResultV1, parseInventoryQuantity,
  type InventoryDropAcceptedResultV1, type InventoryDropIntentV1, type InventoryRejectedResultV1,
} from "./inventory-contract.js";
import type { ActionAuditProjectionEntry, ActionContext, ActionDomainOutcome, ActionHandler, ActionPreparationContext, RegisteredAction } from "./action-registry.js";

const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
type InventoryDropOutcome = ActionDomainOutcome<InventoryDropAcceptedResultV1, InventoryRejectedResultV1>;
interface InventoryDropPrepared { hint: InventoryStackHint; actorReference: string; worldInstance: string; }

export class InventoryDropError extends Error {
  constructor(readonly code: "request_invalid" | "permission_denied" | "temporarily_unavailable") { super(code); this.name = "InventoryDropError"; }
}
function safe(error: unknown): InventoryDropError {
  if (error instanceof InventoryDropError) return error;
  if (error instanceof InventoryContractError) return new InventoryDropError("request_invalid");
  if (error instanceof InventoryRepositoryError) return new InventoryDropError(error.code === "request_invalid" ? "request_invalid" : error.code === "permission_denied" ? "permission_denied" : "temporarily_unavailable");
  if (error instanceof BridgeRepositoryError || error instanceof AuthoritativeEventPersistenceError) return new InventoryDropError("temporarily_unavailable");
  return new InventoryDropError("temporarily_unavailable");
}

class InventoryDropHandler implements ActionHandler<InventoryDropIntentV1, InventoryDropAcceptedResultV1, InventoryRejectedResultV1, LockedInventoryDropAuthority> {
  readonly type = "inventory.drop.v1";
  readonly version = 1;
  constructor(private readonly dependencies: { clock: BridgeClock; random: BridgeRandom; channelKeys: ChannelKeyProvider }, private readonly acceptedAudits: WeakMap<object, readonly ActionAuditProjectionEntry[]>) {}
  async execute(connection: PoolConnection, context: ActionContext, intent: InventoryDropIntentV1): Promise<InventoryDropAcceptedResultV1>;
  async execute(connection: PoolConnection, context: ActionContext, intent: InventoryDropIntentV1, authority: LockedInventoryDropAuthority): Promise<InventoryDropOutcome>;
  async execute(connection: PoolConnection, context: ActionContext, intent: InventoryDropIntentV1, authority?: LockedInventoryDropAuthority): Promise<InventoryDropAcceptedResultV1 | InventoryDropOutcome> {
    if (!authority) throw new InventoryDropError("temporarily_unavailable");
    try {
      const quantity = parseInventoryQuantity(intent.quantity);
      if (authority.serverId !== context.serverId || authority.characterId !== context.characterId || authority.bindingId !== context.bindingId || !authority.stack || authority.stack.quantity < quantity) {
        return { kind: "rejected", code: "item_unavailable", result: {} };
      }
      if (authority.inventory.version === maximumUnsignedBigInt) return { kind: "rejected", code: "inventory_limit_exceeded", result: {} };
      const mutationId = this.dependencies.random.uuidV7(); const dropId = this.dependencies.random.uuidV7(); const at = this.dependencies.clock.now();
      if (!uuidV7Pattern.test(mutationId) || !uuidV7Pattern.test(dropId) || !(at instanceof Date) || Number.isNaN(at.getTime())) throw new InventoryDropError("temporarily_unavailable");
      const actionRequestId = await findInventoryActionRequestId(connection, { serverId: context.serverId, characterId: context.characterId, idempotencyKey: context.idempotencyKey, actionType: this.type });
      const streamId = await findInventoryCharacterStream(connection, authority.characterId);
      const remainingQuantity = authority.stack.quantity - quantity; const inventoryVersion = authority.inventory.version + 1n;
      await persistInventoryDrop(connection, {
        mutationId, actionRequestId, characterId: authority.characterId, stackId: authority.stack.stackId, dropId, serverId: authority.serverId,
        itemDefinitionId: authority.stack.itemDefinitionId, worldInstance: authority.worldInstance, quantity,
        stackBeforeQuantity: authority.stack.quantity, stackAfterQuantity: remainingQuantity, inventoryBeforeVersion: authority.inventory.version,
        inventoryAfterVersion: inventoryVersion, correlationId: context.correlationId, createdAt: at,
      });
      const worldStreams = await findActiveInventoryWorldStreams(connection, {
        serverId: authority.serverId,
        worldInstance: authority.worldInstance,
        at,
      });
      if (!worldStreams.some((stream) => stream.streamId === streamId && stream.characterId === authority.characterId)) {
        throw new InventoryDropError("temporarily_unavailable");
      }
      const itemDefinitionId = authority.stack.itemDefinitionId;
      const events: AppendAuthoritativeEventBatchDraft[] = [
        {
          streamId,
          eventType: "inventory.stack.changed.v1",
          correlationId: context.correlationId,
          payload: {
            version: 1,
            actionType: this.type,
            characterId: authority.characterId,
            stackId: authority.stack.stackId,
            itemDefinitionId,
            quantity: remainingQuantity.toString(),
            inventoryVersion: inventoryVersion.toString(),
          },
        },
        ...worldStreams.map((stream): AppendAuthoritativeEventBatchDraft => ({
          streamId: stream.streamId,
          eventType: "inventory.world-drop.changed.v1",
          correlationId: context.correlationId,
          payload: {
            version: 1,
            actionType: this.type,
            characterId: stream.characterId,
            dropId,
            itemDefinitionId,
            quantity: quantity.toString(),
            state: "available",
            dropVersion: "1",
          },
        })),
      ];
      await appendEventsInOrder(connection, events, this.dependencies);
      const result = { mutationId, dropId, itemDefinitionId: authority.stack.itemDefinitionId, quantity: intent.quantity, remainingQuantity: remainingQuantity.toString(), inventoryVersion: inventoryVersion.toString() };
      const outcome: InventoryDropOutcome = { kind: "accepted", result };
      this.acceptedAudits.set(outcome, [
        { characterId: authority.characterId, aggregateType: "character-inventory", aggregateId: authority.characterId, beforeVersion: authority.inventory.version, afterVersion: inventoryVersion, outcomeCode: "accepted" },
        { characterId: authority.characterId, aggregateType: "world-drop", aggregateId: dropId, beforeVersion: 0n, afterVersion: 1n, outcomeCode: "accepted" },
      ]);
      return outcome;
    } catch (error) { throw safe(error); }
  }
}

export function createInventoryDropRegistration(dependencies: { pool: Pick<Pool, "execute">; clock: BridgeClock; random: BridgeRandom; channelKeys: ChannelKeyProvider }): RegisteredAction<InventoryDropIntentV1, InventoryDropAcceptedResultV1, InventoryRejectedResultV1, InventoryDropPrepared, LockedInventoryDropAuthority> {
  const acceptedAudits = new WeakMap<object, readonly ActionAuditProjectionEntry[]>(); const handler = new InventoryDropHandler(dependencies, acceptedAudits);
  return {
    type: "inventory.drop.v1", version: 1, intentSchema: InventoryDropIntentV1Schema, intentValidator: isInventoryDropIntentV1,
    resultSchema: InventoryDropAcceptedResultV1Schema, rejectionSchema: InventoryRejectedResultV1Schema, resultValidator: isInventoryDropAcceptedResultV1, rejectionValidator: isInventoryRejectedResultV1,
    requiredCapabilities: ["actions", "inventory.mutate"],
    auditProjection: (context, _intent, outcome) => {
      if (outcome.kind !== "accepted") return [{ characterId: context.characterId, aggregateType: "character-inventory", aggregateId: context.characterId, beforeVersion: null, afterVersion: null, outcomeCode: "rejected" }];
      const projections = acceptedAudits.get(outcome);
      if (projections?.length !== 2) throw new InventoryDropError("temporarily_unavailable");
      return projections;
    },
    conflictAuditProjection: (context) => [{ characterId: context.characterId, aggregateType: "character-inventory", aggregateId: context.characterId, beforeVersion: null, afterVersion: null, outcomeCode: "rejected" }],
    prepare: async (context: ActionPreparationContext, intent) => { try { parseInventoryQuantity(intent.quantity); const target = context.targets[0]; if (context.targets.length !== 1 || target?.type !== "entity") throw new InventoryDropError("request_invalid"); return { hint: await discoverInventoryStack(dependencies.pool, { stackId: target.reference }), actorReference: context.observation.actorReference, worldInstance: context.observation.worldInstance }; } catch (error) { throw safe(error); } },
    lockAuthority: async (connection, context, prepared) => { try { return await lockInventoryDropAuthority(connection, { serverId: context.serverId, characterId: context.characterId, bindingId: context.bindingId, actorReference: prepared.actorReference, worldInstance: prepared.worldInstance, hint: prepared.hint, clock: dependencies.clock }); } catch (error) { throw safe(error); } },
    handler, risk: "high", rateLimit: { limit: 5, windowSeconds: 60 }, maximumIntentBytes: 64,
  };
}
