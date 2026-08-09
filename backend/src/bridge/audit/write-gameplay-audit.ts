import type { PoolConnection } from "mysql2/promise";
import { hasExactOwnDataProperties } from "../events/event-contract.js";
import { recordGameplayAudit } from "../repositories/audit.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const inputKeys = [
  "actionType", "afterVersion", "aggregateId", "aggregateType", "beforeVersion",
  "characterId", "correlationId", "outcomeCode", "serverId",
].sort();
const trustedKeys = ["createdAt", "id"].sort();

export type GameplayAuditInput = {
  serverId: string;
  characterId: string | null;
  actionType: string;
  aggregateType: string;
  aggregateId: string;
  beforeVersion: bigint | null;
  afterVersion: bigint | null;
  outcomeCode: "accepted" | "rejected" | "failed";
  correlationId: string;
};

export type TrustedGameplayAuditFields = {
  id: string;
  createdAt: Date;
};

export class GameplayAuditError extends Error {
  readonly code = "gameplay_audit_invalid";

  constructor() {
    super("gameplay_audit_invalid");
    this.name = "GameplayAuditError";
  }
}

function fail(): never {
  throw new GameplayAuditError();
}

function unsignedVersion(value: unknown): value is bigint | null {
  return value === null || (typeof value === "bigint" && value >= 0n && value <= maximumUnsignedBigInt);
}

function validate(input: GameplayAuditInput, trusted: TrustedGameplayAuditFields): void {
  const registeredAggregate =
    (input.actionType === "bridge.observation.v1" && input.aggregateType === "bridge-observation") ||
    (input.actionType === "economy.transfer.v1" && input.aggregateType === "character-wallet") ||
    ((input.actionType === "inventory.drop.v1" || input.actionType === "inventory.claim-drop.v1")
      && (input.aggregateType === "character-inventory" || input.aggregateType === "world-drop"));
  if (
    typeof input.serverId !== "string" || !uuidPattern.test(input.serverId) ||
    (input.characterId !== null && (typeof input.characterId !== "string" || !uuidPattern.test(input.characterId))) ||
    !registeredAggregate ||
    typeof input.aggregateId !== "string" || !uuidPattern.test(input.aggregateId) ||
    !unsignedVersion(input.beforeVersion) || !unsignedVersion(input.afterVersion) ||
    !["accepted", "rejected", "failed"].includes(input.outcomeCode) ||
    typeof input.correlationId !== "string" || !uuidPattern.test(input.correlationId) ||
    typeof trusted.id !== "string" || !uuidV7Pattern.test(trusted.id) ||
    !(trusted.createdAt instanceof Date) || Number.isNaN(trusted.createdAt.getTime())
  ) return fail();
  if (input.outcomeCode === "accepted") {
    if (input.beforeVersion === null || input.afterVersion === null || input.afterVersion !== input.beforeVersion + 1n) {
      return fail();
    }
  } else if (input.beforeVersion !== null || input.afterVersion !== null) {
    return fail();
  }
}

export async function writeGameplayAudit(
  connection: PoolConnection,
  input: GameplayAuditInput,
  trusted: TrustedGameplayAuditFields,
) {
  if (!hasExactOwnDataProperties(input, inputKeys) || !hasExactOwnDataProperties(trusted, trustedKeys)) return fail();
  const snapshot: GameplayAuditInput = {
    serverId: input.serverId,
    characterId: input.characterId,
    actionType: input.actionType,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    beforeVersion: input.beforeVersion,
    afterVersion: input.afterVersion,
    outcomeCode: input.outcomeCode,
    correlationId: input.correlationId,
  };
  const trustedSnapshot: TrustedGameplayAuditFields = { id: trusted.id, createdAt: trusted.createdAt };
  validate(snapshot, trustedSnapshot);
  await recordGameplayAudit(connection, {
    id: trustedSnapshot.id,
    serverId: snapshot.serverId,
    accountId: null,
    characterId: snapshot.characterId,
    actionType: snapshot.actionType,
    aggregateType: snapshot.aggregateType,
    aggregateId: snapshot.aggregateId,
    beforeVersion: snapshot.beforeVersion,
    afterVersion: snapshot.afterVersion,
    outcome: snapshot.outcomeCode,
    correlationId: snapshot.correlationId,
    createdAt: trustedSnapshot.createdAt,
  });
  return {
    ...snapshot,
    id: trustedSnapshot.id,
    createdAt: trustedSnapshot.createdAt,
  };
}
