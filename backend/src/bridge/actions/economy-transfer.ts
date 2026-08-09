import type { Pool, PoolConnection } from "mysql2/promise";
import type { BridgeClock, BridgeRandom } from "../types.js";
import { appendEventsInOrder } from "../events/append-event-batch.js";
import { AuthoritativeEventPersistenceError } from "../events/append-event.js";
import type { ChannelKeyProvider } from "../events/event-mac.js";
import { BridgeRepositoryError } from "../repositories/boundary.js";
import {
  discoverEconomyTransferTarget,
  EconomyRepositoryError,
  findEconomyActionRequestId,
  findEconomyCharacterStreams,
  lockEconomyTransferAuthority,
  lockEconomyWallets,
  persistEconomyTransfer,
  type EconomyTransferTargetHint,
  type LockedEconomyTransferAuthority,
} from "../repositories/economy.js";
import {
  EconomyContractError,
  EconomyTransferAcceptedResultV1Schema,
  EconomyTransferIntentV1Schema,
  EconomyTransferRejectedResultV1Schema,
  isEconomyTransferAcceptedResultV1,
  isEconomyTransferIntentV1,
  isEconomyTransferRejectedResultV1,
  parsePositiveSignedBigInt,
  type EconomyTransferAcceptedResultV1,
  type EconomyTransferIntentV1,
  type EconomyTransferRejectedResultV1,
} from "./economy-contract.js";
import type {
  ActionAuditProjectionEntry,
  ActionContext,
  ActionDomainOutcome,
  ActionHandler,
  ActionPreparationContext,
  RegisteredAction,
} from "./action-registry.js";

const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export class EconomyTransferError extends Error {
  constructor(readonly code: "request_invalid" | "permission_denied" | "temporarily_unavailable") {
    super(code);
    this.name = "EconomyTransferError";
  }
}

type EconomyOutcome = ActionDomainOutcome<EconomyTransferAcceptedResultV1, EconomyTransferRejectedResultV1>;

function safeError(error: unknown): EconomyTransferError {
  if (error instanceof EconomyTransferError) return error;
  if (error instanceof EconomyContractError) return new EconomyTransferError("request_invalid");
  if (error instanceof EconomyRepositoryError) {
    return new EconomyTransferError(error.code === "request_invalid" ? "request_invalid" : error.code === "permission_denied" ? "permission_denied" : "temporarily_unavailable");
  }
  if (error instanceof BridgeRepositoryError || error instanceof AuthoritativeEventPersistenceError) {
    return new EconomyTransferError("temporarily_unavailable");
  }
  return new EconomyTransferError("temporarily_unavailable");
}

class EconomyTransferHandler implements ActionHandler<
  EconomyTransferIntentV1,
  EconomyTransferAcceptedResultV1,
  EconomyTransferRejectedResultV1,
  LockedEconomyTransferAuthority
> {
  readonly type = "economy.transfer.v1";
  readonly version = 1;

  constructor(
    private readonly dependencies: { clock: BridgeClock; random: BridgeRandom; channelKeys: ChannelKeyProvider },
    private readonly acceptedAudits: WeakMap<object, readonly ActionAuditProjectionEntry[]>,
  ) {}

  async execute(
    connection: PoolConnection,
    context: ActionContext,
    intent: EconomyTransferIntentV1,
  ): Promise<EconomyTransferAcceptedResultV1>;
  async execute(
    connection: PoolConnection,
    context: ActionContext,
    intent: EconomyTransferIntentV1,
    authority: LockedEconomyTransferAuthority,
  ): Promise<EconomyOutcome>;
  async execute(
    connection: PoolConnection,
    context: ActionContext,
    intent: EconomyTransferIntentV1,
    authority?: LockedEconomyTransferAuthority,
  ): Promise<EconomyTransferAcceptedResultV1 | EconomyOutcome> {
    if (!authority) throw new EconomyTransferError("temporarily_unavailable");
    try {
      const amount = parsePositiveSignedBigInt(intent.amountMinor);
      if (
        authority.serverId !== context.serverId || authority.sourceCharacterId !== context.characterId ||
        authority.sourceBindingId !== context.bindingId || authority.sourceCharacterId === authority.targetCharacterId
      ) throw new EconomyTransferError("permission_denied");
      const wallets = await lockEconomyWallets(connection, authority.sourceCharacterId, authority.targetCharacterId);
      if (wallets.source.balanceMinor < amount) {
        return { kind: "rejected", code: "insufficient_funds", result: { amountMinor: intent.amountMinor } };
      }
      if (
        wallets.target.balanceMinor > maximumSignedBigInt - amount ||
        wallets.source.version === maximumUnsignedBigInt || wallets.target.version === maximumUnsignedBigInt
      ) return { kind: "rejected", code: "balance_limit_exceeded", result: { amountMinor: intent.amountMinor } };

      const sourceAfterMinor = wallets.source.balanceMinor - amount;
      const targetAfterMinor = wallets.target.balanceMinor + amount;
      const sourceAfterVersion = wallets.source.version + 1n;
      const targetAfterVersion = wallets.target.version + 1n;
      const actionRequestId = await findEconomyActionRequestId(connection, {
        serverId: context.serverId,
        characterId: context.characterId,
        idempotencyKey: context.idempotencyKey,
      });
      const streams = await findEconomyCharacterStreams(connection, authority.sourceCharacterId, authority.targetCharacterId);
      const transactionId = this.dependencies.random.uuidV7();
      const createdAt = this.dependencies.clock.now();
      if (!uuidV7Pattern.test(transactionId) || !(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) {
        throw new EconomyTransferError("temporarily_unavailable");
      }
      await persistEconomyTransfer(connection, {
        transactionId,
        actionRequestId,
        sourceCharacterId: authority.sourceCharacterId,
        targetCharacterId: authority.targetCharacterId,
        amountMinor: amount,
        sourceBeforeMinor: wallets.source.balanceMinor,
        sourceAfterMinor,
        targetBeforeMinor: wallets.target.balanceMinor,
        targetAfterMinor,
        sourceBeforeVersion: wallets.source.version,
        sourceAfterVersion,
        targetBeforeVersion: wallets.target.version,
        targetAfterVersion,
        correlationId: context.correlationId,
        createdAt,
      });
      await appendEventsInOrder(connection, [
        {
          streamId: streams.sourceStreamId,
          eventType: "economy.transfer.committed.v1",
          correlationId: context.correlationId,
          payload: {
            version: 1,
            actionType: this.type,
            amountMinor: intent.amountMinor,
            balanceMinor: sourceAfterMinor.toString(),
            characterId: authority.sourceCharacterId,
            direction: "debit",
            transactionId,
            walletVersion: sourceAfterVersion.toString(),
          },
        },
        {
          streamId: streams.targetStreamId,
          eventType: "economy.transfer.committed.v1",
          correlationId: context.correlationId,
          payload: {
            version: 1,
            actionType: this.type,
            amountMinor: intent.amountMinor,
            balanceMinor: targetAfterMinor.toString(),
            characterId: authority.targetCharacterId,
            direction: "credit",
            transactionId,
            walletVersion: targetAfterVersion.toString(),
          },
        },
      ], this.dependencies);
      const result: EconomyTransferAcceptedResultV1 = {
        transactionId,
        amountMinor: intent.amountMinor,
        balanceMinor: sourceAfterMinor.toString(),
        walletVersion: sourceAfterVersion.toString(),
      };
      const outcome: EconomyOutcome = { kind: "accepted", result };
      this.acceptedAudits.set(outcome, [
        {
          characterId: authority.sourceCharacterId,
          aggregateType: "character-wallet",
          aggregateId: authority.sourceCharacterId,
          beforeVersion: wallets.source.version,
          afterVersion: sourceAfterVersion,
          outcomeCode: "accepted",
        },
        {
          characterId: authority.targetCharacterId,
          aggregateType: "character-wallet",
          aggregateId: authority.targetCharacterId,
          beforeVersion: wallets.target.version,
          afterVersion: targetAfterVersion,
          outcomeCode: "accepted",
        },
      ]);
      return outcome;
    } catch (error) {
      throw safeError(error);
    }
  }
}

export function createEconomyTransferRegistration(dependencies: {
  pool: Pick<Pool, "execute">;
  clock: BridgeClock;
  random: BridgeRandom;
  channelKeys: ChannelKeyProvider;
}): RegisteredAction<
  EconomyTransferIntentV1,
  EconomyTransferAcceptedResultV1,
  EconomyTransferRejectedResultV1,
  EconomyTransferTargetHint,
  LockedEconomyTransferAuthority
> {
  const acceptedAudits = new WeakMap<object, readonly ActionAuditProjectionEntry[]>();
  const handler = new EconomyTransferHandler(dependencies, acceptedAudits);
  return {
    type: "economy.transfer.v1",
    version: 1,
    intentSchema: EconomyTransferIntentV1Schema,
    intentValidator: isEconomyTransferIntentV1,
    resultSchema: EconomyTransferAcceptedResultV1Schema,
    rejectionSchema: EconomyTransferRejectedResultV1Schema,
    resultValidator: isEconomyTransferAcceptedResultV1,
    rejectionValidator: isEconomyTransferRejectedResultV1,
    requiredCapabilities: ["actions", "economy.transfer"],
    auditProjection: (context, _intent, outcome) => {
      if (outcome.kind === "accepted") {
        const projections = acceptedAudits.get(outcome);
        if (projections?.length !== 2) throw new EconomyTransferError("temporarily_unavailable");
        return projections;
      }
      return [{
        characterId: context.characterId,
        aggregateType: "character-wallet",
        aggregateId: context.characterId,
        beforeVersion: null,
        afterVersion: null,
        outcomeCode: "rejected",
      }];
    },
    conflictAuditProjection: (context) => [{
      characterId: context.characterId,
      aggregateType: "character-wallet",
      aggregateId: context.characterId,
      beforeVersion: null,
      afterVersion: null,
      outcomeCode: "rejected",
    }],
    prepare: async (context: ActionPreparationContext, intent: EconomyTransferIntentV1) => {
      try {
        parsePositiveSignedBigInt(intent.amountMinor);
        if (context.targets.length !== 1 || context.targets[0]?.type !== "actor") {
          throw new EconomyTransferError("request_invalid");
        }
        return await discoverEconomyTransferTarget(dependencies.pool, {
          serverId: context.serverId,
          sourceActorReference: context.observation.actorReference,
          targetActorReference: context.targets[0].reference,
          at: dependencies.clock.now(),
        });
      } catch (error) {
        throw safeError(error);
      }
    },
    lockAuthority: async (connection, context, prepared) => {
      try {
        return await lockEconomyTransferAuthority(connection, {
          serverId: context.serverId,
          sourceCharacterId: context.characterId,
          sourceBindingId: context.bindingId,
          hint: prepared,
          clock: dependencies.clock,
        });
      } catch (error) {
        throw safeError(error);
      }
    },
    handler,
    risk: "high",
    rateLimit: { limit: 5, windowSeconds: 60 },
    maximumIntentBytes: 64,
  };
}
