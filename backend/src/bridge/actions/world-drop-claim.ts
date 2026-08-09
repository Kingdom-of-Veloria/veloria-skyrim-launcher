import type { Pool, PoolConnection } from "mysql2/promise";
import type { BridgeClock, BridgeRandom } from "../types.js";
import type { ChannelKeyProvider } from "../events/event-mac.js";
import { appendEventsInOrder, type AppendAuthoritativeEventBatchDraft } from "../events/append-event-batch.js";
import { AuthoritativeEventPersistenceError } from "../events/append-event.js";
import { BridgeRepositoryError } from "../repositories/boundary.js";
import { discoverWorldDrop, findActiveInventoryWorldStreams, findInventoryActionRequestId, findInventoryCharacterStream, InventoryRepositoryError, lockWorldDropClaimAuthority, persistWorldDropClaim, type LockedWorldDropClaimAuthority, type WorldDropHint } from "../repositories/inventory.js";
import { InventoryClaimDropAcceptedResultV1Schema, InventoryClaimDropIntentV1Schema, InventoryContractError, InventoryRejectedResultV1Schema, isInventoryClaimDropAcceptedResultV1, isInventoryClaimDropIntentV1, isInventoryRejectedResultV1, type InventoryClaimDropAcceptedResultV1, type InventoryClaimDropIntentV1, type InventoryRejectedResultV1 } from "./inventory-contract.js";
import type { ActionAuditProjectionEntry, ActionContext, ActionDomainOutcome, ActionHandler, ActionPreparationContext, RegisteredAction } from "./action-registry.js";

const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
type ClaimOutcome = ActionDomainOutcome<InventoryClaimDropAcceptedResultV1, InventoryRejectedResultV1>;
interface ClaimPrepared { hint: WorldDropHint; actorReference: string; worldInstance: string; }
export class WorldDropClaimError extends Error { constructor(readonly code: "request_invalid" | "permission_denied" | "temporarily_unavailable") { super(code); this.name = "WorldDropClaimError"; } }
function safe(error: unknown): WorldDropClaimError { if (error instanceof WorldDropClaimError) return error; if (error instanceof InventoryContractError) return new WorldDropClaimError("request_invalid"); if (error instanceof InventoryRepositoryError) return new WorldDropClaimError(error.code === "request_invalid" ? "request_invalid" : error.code === "permission_denied" ? "permission_denied" : "temporarily_unavailable"); if (error instanceof BridgeRepositoryError || error instanceof AuthoritativeEventPersistenceError) return new WorldDropClaimError("temporarily_unavailable"); return new WorldDropClaimError("temporarily_unavailable"); }

class ClaimHandler implements ActionHandler<InventoryClaimDropIntentV1, InventoryClaimDropAcceptedResultV1, InventoryRejectedResultV1, LockedWorldDropClaimAuthority> {
  readonly type = "inventory.claim-drop.v1"; readonly version = 1;
  constructor(private readonly dependencies: { clock: BridgeClock; random: BridgeRandom; channelKeys: ChannelKeyProvider }, private readonly acceptedAudits: WeakMap<object, readonly ActionAuditProjectionEntry[]>) {}
  async execute(connection: PoolConnection, context: ActionContext, intent: InventoryClaimDropIntentV1): Promise<InventoryClaimDropAcceptedResultV1>;
  async execute(connection: PoolConnection, context: ActionContext, intent: InventoryClaimDropIntentV1, authority: LockedWorldDropClaimAuthority): Promise<ClaimOutcome>;
  async execute(connection: PoolConnection, context: ActionContext, _intent: InventoryClaimDropIntentV1, authority?: LockedWorldDropClaimAuthority): Promise<InventoryClaimDropAcceptedResultV1 | ClaimOutcome> {
    if (!authority) throw new WorldDropClaimError("temporarily_unavailable");
    try {
      const drop = authority.drop;
      if (authority.serverId !== context.serverId || authority.characterId !== context.characterId || authority.bindingId !== context.bindingId || !drop) return { kind: "rejected", code: "drop_unavailable", result: {} };
      const before = authority.stack?.quantity ?? 0n;
      if (before > maximumSignedBigInt - drop.quantity || authority.inventory.version === maximumUnsignedBigInt || drop.version === maximumUnsignedBigInt) return { kind: "rejected", code: "inventory_limit_exceeded", result: {} };
      const mutationId = this.dependencies.random.uuidV7(); const stackId = authority.stack?.stackId ?? this.dependencies.random.uuidV7(); const at = this.dependencies.clock.now();
      if (!uuidV7Pattern.test(mutationId) || !uuidV7Pattern.test(stackId) || !(at instanceof Date) || Number.isNaN(at.getTime())) throw new WorldDropClaimError("temporarily_unavailable");
      const requestId = await findInventoryActionRequestId(connection, { serverId: context.serverId, characterId: context.characterId, idempotencyKey: context.idempotencyKey, actionType: this.type });
      const streamId = await findInventoryCharacterStream(connection, authority.characterId);
      const inventoryVersion = authority.inventory.version + 1n; const dropVersion = drop.version + 1n; const stackQuantity = before + drop.quantity;
      await persistWorldDropClaim(connection, { mutationId, actionRequestId: requestId, characterId: authority.characterId, dropId: drop.dropId, stackId, itemDefinitionId: drop.itemDefinitionId, quantity: drop.quantity, stackBeforeQuantity: authority.stack?.quantity ?? null, stackAfterQuantity: stackQuantity, inventoryBeforeVersion: authority.inventory.version, inventoryAfterVersion: inventoryVersion, dropBeforeVersion: drop.version, dropAfterVersion: dropVersion, correlationId: context.correlationId, claimedAt: at });
      const worldStreams = await findActiveInventoryWorldStreams(connection, {
        serverId: authority.serverId,
        worldInstance: authority.worldInstance,
        at,
      });
      if (!worldStreams.some((stream) => stream.streamId === streamId && stream.characterId === authority.characterId)) {
        throw new WorldDropClaimError("temporarily_unavailable");
      }
      const events: AppendAuthoritativeEventBatchDraft[] = [
        {
          streamId,
          eventType: "inventory.stack.changed.v1",
          correlationId: context.correlationId,
          payload: {
            version: 1,
            actionType: this.type,
            characterId: authority.characterId,
            stackId,
            itemDefinitionId: drop.itemDefinitionId,
            quantity: stackQuantity.toString(),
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
            dropId: drop.dropId,
            itemDefinitionId: drop.itemDefinitionId,
            quantity: drop.quantity.toString(),
            state: "claimed",
            dropVersion: dropVersion.toString(),
          },
        })),
      ];
      await appendEventsInOrder(connection, events, this.dependencies);
      const result = { mutationId, dropId: drop.dropId, itemDefinitionId: drop.itemDefinitionId, quantity: drop.quantity.toString(), stackId, stackQuantity: stackQuantity.toString(), inventoryVersion: inventoryVersion.toString() };
      const outcome: ClaimOutcome = { kind: "accepted", result };
      this.acceptedAudits.set(outcome, [
        { characterId: authority.characterId, aggregateType: "character-inventory", aggregateId: authority.characterId, beforeVersion: authority.inventory.version, afterVersion: inventoryVersion, outcomeCode: "accepted" },
        { characterId: authority.characterId, aggregateType: "world-drop", aggregateId: drop.dropId, beforeVersion: drop.version, afterVersion: dropVersion, outcomeCode: "accepted" },
      ]);
      return outcome;
    } catch (error) { throw safe(error); }
  }
}

export function createWorldDropClaimRegistration(dependencies: { pool: Pick<Pool, "execute">; clock: BridgeClock; random: BridgeRandom; channelKeys: ChannelKeyProvider }): RegisteredAction<InventoryClaimDropIntentV1, InventoryClaimDropAcceptedResultV1, InventoryRejectedResultV1, ClaimPrepared, LockedWorldDropClaimAuthority> {
  const acceptedAudits = new WeakMap<object, readonly ActionAuditProjectionEntry[]>(); const handler = new ClaimHandler(dependencies, acceptedAudits);
  return {
    type: "inventory.claim-drop.v1", version: 1, intentSchema: InventoryClaimDropIntentV1Schema, intentValidator: isInventoryClaimDropIntentV1, resultSchema: InventoryClaimDropAcceptedResultV1Schema, rejectionSchema: InventoryRejectedResultV1Schema, resultValidator: isInventoryClaimDropAcceptedResultV1, rejectionValidator: isInventoryRejectedResultV1, requiredCapabilities: ["actions", "inventory.mutate", "world-drop.claim"],
    auditProjection: (context, _intent, outcome) => {
      if (outcome.kind !== "accepted") return [{ characterId: context.characterId, aggregateType: "character-inventory", aggregateId: context.characterId, beforeVersion: null, afterVersion: null, outcomeCode: "rejected" }];
      const projections = acceptedAudits.get(outcome);
      if (projections?.length !== 2) throw new WorldDropClaimError("temporarily_unavailable");
      return projections;
    },
    conflictAuditProjection: (context) => [{ characterId: context.characterId, aggregateType: "world-drop", aggregateId: context.characterId, beforeVersion: null, afterVersion: null, outcomeCode: "rejected" }],
    prepare: async (context: ActionPreparationContext) => { try { const target = context.targets[0]; if (context.targets.length !== 1 || target?.type !== "world") throw new WorldDropClaimError("request_invalid"); return { hint: await discoverWorldDrop(dependencies.pool, { dropId: target.reference }), actorReference: context.observation.actorReference, worldInstance: context.observation.worldInstance }; } catch (error) { throw safe(error); } },
    lockAuthority: async (connection, context, prepared) => { try { return await lockWorldDropClaimAuthority(connection, { serverId: context.serverId, characterId: context.characterId, bindingId: context.bindingId, actorReference: prepared.actorReference, worldInstance: prepared.worldInstance, hint: prepared.hint, clock: dependencies.clock }); } catch (error) { throw safe(error); } },
    handler, risk: "high", rateLimit: { limit: 5, windowSeconds: 60 }, maximumIntentBytes: 8,
  };
}
