import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const uuidV7Pattern = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const keyPattern = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$";
const unsignedDecimalPattern = "^(0|[1-9][0-9]{0,19})$";
const positiveUnsignedDecimalPattern = "^[1-9][0-9]{0,19}$";
const utcTimestampPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const maximumResponseBytes = 512 * 1024;
const maximumSnapshotObjects = 2_048;

const UuidSchema = Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern });
const UuidV7Schema = Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern });
const KeySchema = Type.String({ minLength: 1, maxLength: 128, pattern: keyPattern });
const UnsignedDecimalSchema = Type.String({ minLength: 1, maxLength: 20, pattern: unsignedDecimalPattern });
const PositiveUnsignedDecimalSchema = Type.String({ minLength: 1, maxLength: 20, pattern: positiveUnsignedDecimalPattern });
const UtcTimestampSchema = Type.String({ minLength: 24, maxLength: 24, pattern: utcTimestampPattern });

const commandBase = {
  contractVersion: Type.Literal(1),
  commandVersion: Type.Literal(1),
  idempotencyKey: UuidV7Schema,
  correlationId: UuidSchema,
};

export const WorldCellAcquireLeaseCommandV1Schema = Type.Object({
  ...commandBase,
  commandType: Type.Literal("world-cell.acquire-lease.v1"),
  intent: Type.Object({ zoneKey: KeySchema, cellKey: KeySchema }, { additionalProperties: false }),
}, { additionalProperties: false });

export const WorldCellRenewLeaseCommandV1Schema = Type.Object({
  ...commandBase,
  commandType: Type.Literal("world-cell.renew-lease.v1"),
  intent: Type.Object({ cellId: UuidSchema, leaseId: UuidV7Schema, fencingToken: PositiveUnsignedDecimalSchema }, { additionalProperties: false }),
}, { additionalProperties: false });

export const WorldCellMutateObjectStateCommandV1Schema = Type.Object({
  ...commandBase,
  commandType: Type.Literal("world-cell.mutate-object-state.v1"),
  intent: Type.Object({
    cellId: UuidSchema,
    leaseId: UuidV7Schema,
    fencingToken: PositiveUnsignedDecimalSchema,
    objectDefinitionId: UuidSchema,
    expectedObjectVersion: PositiveUnsignedDecimalSchema,
    targetStateKey: KeySchema,
  }, { additionalProperties: false }),
}, { additionalProperties: false });

export const WorldCellCommandV1Schema = Type.Union([
  WorldCellAcquireLeaseCommandV1Schema,
  WorldCellRenewLeaseCommandV1Schema,
  WorldCellMutateObjectStateCommandV1Schema,
]);

export type WorldCellAcquireLeaseCommandV1 = Static<typeof WorldCellAcquireLeaseCommandV1Schema>;
export type WorldCellRenewLeaseCommandV1 = Static<typeof WorldCellRenewLeaseCommandV1Schema>;
export type WorldCellMutateObjectStateCommandV1 = Static<typeof WorldCellMutateObjectStateCommandV1Schema>;
export type WorldCellCommandV1 = Static<typeof WorldCellCommandV1Schema>;

export const WorldCellSnapshotObjectV1Schema = Type.Object({
  objectDefinitionId: UuidSchema,
  objectKey: KeySchema,
  definitionVersion: PositiveUnsignedDecimalSchema,
  stateKey: KeySchema,
  objectVersion: PositiveUnsignedDecimalSchema,
}, { additionalProperties: false });

export const WorldCellAcquireAcceptedResponseV1Schema = Type.Object({
  version: Type.Literal(1),
  outcome: Type.Literal("accepted"),
  commandType: Type.Literal("world-cell.acquire-lease.v1"),
  cellId: UuidSchema,
  leaseId: UuidV7Schema,
  fencingToken: PositiveUnsignedDecimalSchema,
  leaseExpiresAt: UtcTimestampSchema,
  snapshot: Type.Object({
    zoneId: UuidSchema,
    zoneKey: KeySchema,
    zoneDefinitionVersion: PositiveUnsignedDecimalSchema,
    cellId: UuidSchema,
    cellKey: KeySchema,
    cellDefinitionVersion: PositiveUnsignedDecimalSchema,
    cellRevision: UnsignedDecimalSchema,
    objects: Type.Array(WorldCellSnapshotObjectV1Schema, { maxItems: maximumSnapshotObjects }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

export const WorldCellRenewAcceptedResponseV1Schema = Type.Object({
  version: Type.Literal(1), outcome: Type.Literal("accepted"),
  commandType: Type.Literal("world-cell.renew-lease.v1"), cellId: UuidSchema, leaseId: UuidV7Schema,
  fencingToken: PositiveUnsignedDecimalSchema, leaseExpiresAt: UtcTimestampSchema,
}, { additionalProperties: false });

export const WorldCellMutationAcceptedResponseV1Schema = Type.Object({
  version: Type.Literal(1), outcome: Type.Literal("accepted"),
  commandType: Type.Literal("world-cell.mutate-object-state.v1"), changeId: UuidV7Schema,
  cellRevision: PositiveUnsignedDecimalSchema, objectDefinitionId: UuidSchema,
  targetStateKey: KeySchema, objectVersion: PositiveUnsignedDecimalSchema,
}, { additionalProperties: false });

export const durableWorldCellRejectionCodes = [
  "cell_lease_held", "cell_lease_expired", "cell_lease_fenced", "object_unavailable",
  "object_state_invalid", "object_state_unchanged", "object_version_conflict", "world_state_limit_exceeded",
] as const;

export const transportWorldCellRejectionCodes = [
  "request_invalid", "skymp_auth_failed", "permission_denied", "conflict", "request_too_large",
  "unsupported_media_type", "temporarily_unavailable",
] as const;

const commandTypeSchema = Type.Union([
  Type.Literal("world-cell.acquire-lease.v1"), Type.Literal("world-cell.renew-lease.v1"),
  Type.Literal("world-cell.mutate-object-state.v1"),
]);

const rejectionBase = {
  version: Type.Literal(1), outcome: Type.Literal("rejected"), commandType: commandTypeSchema, correlationId: UuidSchema,
};

const HeldRejectionSchema = Type.Object({
  ...rejectionBase, code: Type.Literal("cell_lease_held"),
  retryAfterMilliseconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 30_000 })),
  leaseExpiresAt: Type.Optional(UtcTimestampSchema),
}, { additionalProperties: false });

const otherRejectionCodes = [...durableWorldCellRejectionCodes.filter((code) => code !== "cell_lease_held"), ...transportWorldCellRejectionCodes] as const;
export const WorldCellRejectedResponseV1Schema = Type.Union([
  HeldRejectionSchema,
  ...otherRejectionCodes.map((code) => Type.Object({ ...rejectionBase, code: Type.Literal(code) }, { additionalProperties: false })),
]);

export const WorldCellResponseV1Schema = Type.Union([
  WorldCellAcquireAcceptedResponseV1Schema,
  WorldCellRenewAcceptedResponseV1Schema,
  WorldCellMutationAcceptedResponseV1Schema,
  WorldCellRejectedResponseV1Schema,
]);

export type WorldCellResponseV1 = Static<typeof WorldCellResponseV1Schema>;

export class WorldCellContractError extends Error {
  constructor(readonly code: "request_invalid" | "temporarily_unavailable" | "world_state_limit_exceeded") {
    super(code);
    this.name = "WorldCellContractError";
  }
}

export function parseUnsignedDecimal(value: string, positive = false): bigint {
  if (!(positive ? /^[1-9][0-9]{0,19}$/u : /^(0|[1-9][0-9]{0,19})$/u).test(value)) {
    throw new WorldCellContractError("request_invalid");
  }
  const parsed = BigInt(value);
  if (parsed > maximumUnsignedBigInt) throw new WorldCellContractError("request_invalid");
  return parsed;
}

function plainData(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(plainData);
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get !== undefined || descriptor.set !== undefined || !plainData(descriptor.value)) return false;
  }
  try { structuredClone(value); return true; } catch { return false; }
}

function validateDecimals(command: WorldCellCommandV1): boolean {
  try {
    if (command.commandType === "world-cell.renew-lease.v1") parseUnsignedDecimal(command.intent.fencingToken, true);
    if (command.commandType === "world-cell.mutate-object-state.v1") {
      parseUnsignedDecimal(command.intent.fencingToken, true);
      parseUnsignedDecimal(command.intent.expectedObjectVersion, true);
    }
    return true;
  } catch { return false; }
}

export function isWorldCellCommandV1(value: unknown): value is WorldCellCommandV1 {
  return plainData(value) && Value.Check(WorldCellCommandV1Schema, value) && validateDecimals(value as WorldCellCommandV1);
}

function validateResponseDecimals(value: WorldCellResponseV1): boolean {
  try {
    if (value.outcome === "rejected") return true;
    if (value.commandType === "world-cell.acquire-lease.v1") {
      parseUnsignedDecimal(value.fencingToken, true);
      parseUnsignedDecimal(value.snapshot.zoneDefinitionVersion, true);
      parseUnsignedDecimal(value.snapshot.cellDefinitionVersion, true);
      parseUnsignedDecimal(value.snapshot.cellRevision);
      for (const object of value.snapshot.objects) {
        parseUnsignedDecimal(object.definitionVersion, true);
        parseUnsignedDecimal(object.objectVersion, true);
      }
    } else if (value.commandType === "world-cell.renew-lease.v1") {
      parseUnsignedDecimal(value.fencingToken, true);
    } else {
      parseUnsignedDecimal(value.cellRevision, true);
      parseUnsignedDecimal(value.objectVersion, true);
    }
    return true;
  } catch { return false; }
}

export function isWorldCellResponseV1(value: unknown): value is WorldCellResponseV1 {
  return plainData(value) && Value.Check(WorldCellResponseV1Schema, value) && validateResponseDecimals(value as WorldCellResponseV1);
}

function uuidBytes(value: string): Buffer {
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

function normalizeResponse(value: WorldCellResponseV1): WorldCellResponseV1 {
  if (value.outcome !== "accepted" || value.commandType !== "world-cell.acquire-lease.v1") return value;
  const objects = [...value.snapshot.objects].sort((left, right) => Buffer.compare(uuidBytes(left.objectDefinitionId), uuidBytes(right.objectDefinitionId)));
  return { ...value, snapshot: { ...value.snapshot, objects } };
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new WorldCellContractError("request_invalid");
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]));
  }
  throw new WorldCellContractError("request_invalid");
}

export function canonicalWorldCellCommandBytes(value: unknown): Buffer {
  if (!isWorldCellCommandV1(value)) throw new WorldCellContractError("request_invalid");
  return Buffer.from(JSON.stringify(canonicalize(value)), "utf8");
}

export function canonicalWorldCellResponseBytes(value: unknown): Buffer {
  if (!plainData(value) || !Value.Check(WorldCellResponseV1Schema, value)) {
    if (typeof value === "object" && value !== null && "snapshot" in value &&
      Array.isArray((value as { snapshot?: { objects?: unknown } }).snapshot?.objects) &&
      ((value as { snapshot: { objects: unknown[] } }).snapshot.objects.length > maximumSnapshotObjects)) {
      throw new WorldCellContractError("world_state_limit_exceeded");
    }
    throw new WorldCellContractError("request_invalid");
  }
  const response = value as WorldCellResponseV1;
  if (!validateResponseDecimals(response)) throw new WorldCellContractError("request_invalid");
  if (response.outcome === "accepted" && response.commandType === "world-cell.acquire-lease.v1" && response.snapshot.objects.length > maximumSnapshotObjects) {
    throw new WorldCellContractError("world_state_limit_exceeded");
  }
  const bytes = Buffer.from(JSON.stringify(canonicalize(normalizeResponse(response))), "utf8");
  if (bytes.byteLength > maximumResponseBytes) throw new WorldCellContractError("world_state_limit_exceeded");
  return bytes;
}

export function parseStoredWorldCellResponse(value: Buffer): WorldCellResponseV1 {
  try {
    if (!Buffer.isBuffer(value) || value.byteLength > maximumResponseBytes) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(value);
    const parsed = JSON.parse(text) as unknown;
    if (!isWorldCellResponseV1(parsed)) throw new Error();
    const canonical = canonicalWorldCellResponseBytes(parsed);
    if (!canonical.equals(value)) throw new Error();
    return parsed;
  } catch {
    throw new WorldCellContractError("temporarily_unavailable");
  }
}

export function worldCellResponseStatus(value: WorldCellResponseV1): number {
  if (value.outcome === "accepted") return 200;
  if (durableWorldCellRejectionCodes.includes(value.code as typeof durableWorldCellRejectionCodes[number])) return 409;
  switch (value.code) {
    case "request_invalid": return 400;
    case "skymp_auth_failed": return 401;
    case "permission_denied": return 403;
    case "conflict": return 409;
    case "request_too_large": return 413;
    case "unsupported_media_type": return 415;
    default: return 503;
  }
}
