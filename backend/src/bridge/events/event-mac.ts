import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isProxy } from "node:util/types";
import {
  canonicalPayloadBytesV2,
  canonicalPayloadBytesV1,
  hasExactOwnDataProperties,
  isAuthoritativeEventV2,
  isAuthoritativeEventV1,
  type AuthoritativeEventTypeV2,
  type AuthoritativeEventTypeV1,
  type AuthoritativeEventV2,
  type AuthoritativeEventV1,
  type BridgeObservationAcceptedPayloadV2,
  type BridgeObservationAcceptedPayloadV1,
  type BridgeObservationAcceptedEventV1,
  type EconomyTransferCommittedEventV1,
  type EconomyTransferCommittedPayloadV1,
  type InventoryStackChangedEventV1,
  type InventoryStackChangedPayloadV1,
  type InventoryWorldDropChangedEventV1,
  type InventoryWorldDropChangedPayloadV1,
} from "./event-contract.js";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const repositoryRoot = path.resolve(backendRoot, "..");
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const uint64Pattern = /^[1-9][0-9]{0,19}$/u;
const isoPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;
const digestPattern = /^[0-9a-f]{64}$/u;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/u;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const unsignedEventKeys = ["eventId", "streamId", "sequence", "schemaVersion", "eventType", "createdAt", "payload"] as const;

export interface ChannelKeyVersion {
  version: string;
  secret: Uint8Array;
}

export interface ChannelKeys {
  current: ChannelKeyVersion;
  next?: ChannelKeyVersion;
}

export interface ChannelKeyProvider {
  getChannelKeys(): Promise<ChannelKeys>;
}

export type UnsignedAuthoritativeEventV1 =
  | Omit<BridgeObservationAcceptedEventV1, "payloadSha256" | "keyVersion" | "mac">
  | Omit<EconomyTransferCommittedEventV1, "payloadSha256" | "keyVersion" | "mac">
  | Omit<InventoryStackChangedEventV1, "payloadSha256" | "keyVersion" | "mac">
  | Omit<InventoryWorldDropChangedEventV1, "payloadSha256" | "keyVersion" | "mac">;
export type UnsignedAuthoritativeEventV2 = Omit<AuthoritativeEventV2, "payloadSha256" | "keyVersion" | "mac">;

export interface AuthoritativeEventMacFieldsV1 {
  eventId: string;
  streamId: string;
  sequence: string;
  schemaVersion: 1;
  eventType: AuthoritativeEventTypeV1;
  createdAt: string;
  payloadSha256: string;
}

export interface AuthoritativeEventMacFieldsV2 {
  eventId: string;
  streamId: string;
  sequence: string;
  schemaVersion: 2;
  eventType: AuthoritativeEventTypeV2;
  createdAt: string;
  payloadSha256: string;
}

export class AuthoritativeEventSecurityError extends Error {
  readonly code = "authoritative_event_invalid";

  constructor() {
    super("authoritative_event_invalid");
    this.name = "AuthoritativeEventSecurityError";
  }
}

export class ChannelKeyFileError extends Error {
  readonly code = "channel_key_file_invalid";

  constructor() {
    super("channel_key_file_invalid");
    this.name = "ChannelKeyFileError";
  }
}

function fail(): never {
  throw new AuthoritativeEventSecurityError();
}

function invalidKeyFile(): never {
  throw new ChannelKeyFileError();
}

function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return hasExactOwnDataProperties(value, required) ||
    (optional.length > 0 && hasExactOwnDataProperties(value, [...required, ...optional]));
}

function parseKey(value: unknown): ChannelKeyVersion {
  if (!exactKeys(value, ["version", "secret"])) return invalidKeyFile();
  const version = value.version;
  const encodedSecret = value.secret;
  if (typeof version !== "string" || !versionPattern.test(version)) return invalidKeyFile();
  if (typeof encodedSecret !== "string" || !base64UrlPattern.test(encodedSecret)) return invalidKeyFile();
  const secret = Buffer.from(encodedSecret, "base64url");
  if (secret.length < 32 || secret.toString("base64url") !== encodedSecret) return invalidKeyFile();
  return { version, secret };
}

function checkedKeys(value: ChannelKeys): ChannelKeys {
  if (!exactKeys(value, ["current"], ["next"])) return fail();
  const parseProvidedKey = (provided: unknown) => {
    if (!exactKeys(provided, ["version", "secret"])) return fail();
    const version = provided.version;
    const suppliedSecret = provided.secret;
    if (
      typeof version !== "string" || !versionPattern.test(version) ||
      !(suppliedSecret instanceof Uint8Array) || isProxy(suppliedSecret)
    ) return fail();
    const secret = Buffer.from(suppliedSecret);
    if (secret.byteLength < 32) return fail();
    return { version, secret };
  };
  const currentValue = value.current;
  const nextValue = Object.hasOwn(value, "next") ? value.next : undefined;
  const current = parseProvidedKey(currentValue);
  const next = nextValue === undefined ? undefined : parseProvidedKey(nextValue);
  if (next?.version === current.version) return fail();
  return next ? { current, next } : { current };
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.normalize(root), path.normalize(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function parseChannelKeyDocument(document: unknown): ChannelKeys {
  try {
    if (!exactKeys(document, ["schemaVersion", "current"], ["next"])) return invalidKeyFile();
    const schemaVersion = document.schemaVersion;
    const currentValue = document.current;
    const nextValue = Object.hasOwn(document, "next") ? document.next : undefined;
    if (schemaVersion !== 1) return invalidKeyFile();
    const current = parseKey(currentValue);
    const next = nextValue === undefined ? undefined : parseKey(nextValue);
    if (next?.version === current.version) return invalidKeyFile();
    return next ? { current, next } : { current };
  } catch {
    return invalidKeyFile();
  }
}

export class FileChannelKeyProvider implements ChannelKeyProvider {
  constructor(private readonly filePath: string) {}

  async getChannelKeys(): Promise<ChannelKeys> {
    try {
      if (!path.isAbsolute(this.filePath) || isInside(repositoryRoot, this.filePath) || isInside(backendRoot, this.filePath)) return invalidKeyFile();
      const keys = parseChannelKeyDocument(JSON.parse(await readFile(this.filePath, "utf8")));
      return {
        current: { version: keys.current.version, secret: Buffer.from(keys.current.secret) },
        ...(keys.next ? { next: { version: keys.next.version, secret: Buffer.from(keys.next.secret) } } : {}),
      };
    } catch {
      return invalidKeyFile();
    }
  }
}

function validDecimal(value: string): boolean {
  try {
    const parsed = BigInt(value);
    return uint64Pattern.test(value) && parsed <= maximumUnsignedBigInt && parsed.toString() === value;
  } catch {
    return false;
  }
}

function validMacFields(input: AuthoritativeEventMacFieldsV1): boolean {
  return uuidPattern.test(input.eventId) && uuidPattern.test(input.streamId) && validDecimal(input.sequence) &&
    input.schemaVersion === 1 && (
      input.eventType === "bridge.observation.accepted.v1" || input.eventType === "economy.transfer.committed.v1" ||
      input.eventType === "inventory.stack.changed.v1" || input.eventType === "inventory.world-drop.changed.v1"
    ) &&
    isoPattern.test(input.createdAt) && !Number.isNaN(new Date(input.createdAt).getTime()) &&
    digestPattern.test(input.payloadSha256);
}

export function canonicalizeAuthoritativeEventV1(input: AuthoritativeEventMacFieldsV1): string {
  if (!validMacFields(input)) return fail();
  return [
    "KOV-EVENT-V1",
    input.eventId,
    input.streamId,
    input.sequence,
    String(input.schemaVersion),
    input.eventType,
    input.createdAt,
    input.payloadSha256,
  ].join("\n");
}

export function payloadSha256V1(
  eventType: AuthoritativeEventTypeV1,
  payload: BridgeObservationAcceptedPayloadV1 | EconomyTransferCommittedPayloadV1 | InventoryStackChangedPayloadV1 | InventoryWorldDropChangedPayloadV1,
): string {
  return createHash("sha256").update(canonicalPayloadBytesV1(eventType as never, payload as never)).digest("hex");
}

function macFor(input: AuthoritativeEventMacFieldsV1, secret: Uint8Array): string {
  return createHmac("sha256", secret).update(canonicalizeAuthoritativeEventV1(input), "utf8").digest("base64url");
}

function normalizeV1(input: UnsignedAuthoritativeEventV1): UnsignedAuthoritativeEventV1 {
  if (input.eventType === "bridge.observation.accepted.v1") {
    return {
      eventId: input.eventId, streamId: input.streamId, sequence: input.sequence, schemaVersion: input.schemaVersion,
      eventType: input.eventType, createdAt: input.createdAt,
      payload: {
        version: input.payload.version, actionType: input.payload.actionType, aggregateVersion: input.payload.aggregateVersion,
        bindingId: input.payload.bindingId, characterId: input.payload.characterId, observationKind: input.payload.observationKind,
      },
    };
  }
  if (input.eventType === "economy.transfer.committed.v1") {
    return {
      eventId: input.eventId, streamId: input.streamId, sequence: input.sequence, schemaVersion: input.schemaVersion,
      eventType: input.eventType, createdAt: input.createdAt,
      payload: {
        version: input.payload.version, actionType: input.payload.actionType, aggregateVersion: input.payload.aggregateVersion,
        amountMinor: input.payload.amountMinor, balanceMinor: input.payload.balanceMinor, characterId: input.payload.characterId,
        direction: input.payload.direction, transactionId: input.payload.transactionId, walletVersion: input.payload.walletVersion,
      },
    };
  }
  if (input.eventType === "inventory.stack.changed.v1") {
    return {
      eventId: input.eventId, streamId: input.streamId, sequence: input.sequence, schemaVersion: input.schemaVersion,
      eventType: input.eventType, createdAt: input.createdAt,
      payload: {
        version: input.payload.version, actionType: input.payload.actionType, aggregateVersion: input.payload.aggregateVersion,
        characterId: input.payload.characterId, stackId: input.payload.stackId,
        itemDefinitionId: input.payload.itemDefinitionId, quantity: input.payload.quantity,
        inventoryVersion: input.payload.inventoryVersion,
      },
    };
  }
  return {
    eventId: input.eventId, streamId: input.streamId, sequence: input.sequence, schemaVersion: input.schemaVersion,
    eventType: input.eventType, createdAt: input.createdAt,
    payload: {
      version: input.payload.version, actionType: input.payload.actionType, aggregateVersion: input.payload.aggregateVersion,
      characterId: input.payload.characterId, dropId: input.payload.dropId,
      itemDefinitionId: input.payload.itemDefinitionId, quantity: input.payload.quantity,
      state: input.payload.state, dropVersion: input.payload.dropVersion,
    },
  };
}

export async function signAuthoritativeEventV1(
  input: UnsignedAuthoritativeEventV1,
  provider: ChannelKeyProvider,
): Promise<AuthoritativeEventV1> {
  try {
    if (!hasExactOwnDataProperties(input, unsignedEventKeys)) return fail();
    const payloadSha256 = payloadSha256V1(input.eventType, input.payload);
    const normalized = normalizeV1(input);
    const keys = checkedKeys(await provider.getChannelKeys());
    const fields = {
      eventId: normalized.eventId,
      streamId: normalized.streamId,
      sequence: normalized.sequence,
      schemaVersion: normalized.schemaVersion,
      eventType: normalized.eventType,
      createdAt: normalized.createdAt,
      payloadSha256,
    };
    const event: AuthoritativeEventV1 = normalized.eventType === "bridge.observation.accepted.v1"
      ? { ...normalized, payloadSha256, keyVersion: keys.current.version, mac: macFor(fields, keys.current.secret) }
      : { ...normalized, payloadSha256, keyVersion: keys.current.version, mac: macFor(fields, keys.current.secret) };
    if (!isAuthoritativeEventV1(event)) return fail();
    return event;
  } catch {
    return fail();
  }
}

export async function verifyAuthoritativeEventV1(
  event: unknown,
  provider: ChannelKeyProvider,
): Promise<boolean> {
  try {
    if (!isAuthoritativeEventV1(event)) return false;
    const normalized: AuthoritativeEventV1 = { ...normalizeV1(event), payloadSha256: event.payloadSha256, keyVersion: event.keyVersion, mac: event.mac };
    if (payloadSha256V1(normalized.eventType, normalized.payload) !== normalized.payloadSha256) return false;
    const keys = checkedKeys(await provider.getChannelKeys());
    const key = keys.current.version === normalized.keyVersion ? keys.current : keys.next?.version === normalized.keyVersion ? keys.next : undefined;
    if (!key) return false;
    if (!base64UrlPattern.test(normalized.mac)) return false;
    const supplied = Buffer.from(normalized.mac, "base64url");
    if (supplied.byteLength !== 32 || supplied.toString("base64url") !== normalized.mac) return false;
    const expected = Buffer.from(macFor(normalized, key.secret), "base64url");
    return expected.byteLength === supplied.byteLength && timingSafeEqual(expected, supplied);
  } catch {
    return false;
  }
}

function validMacFieldsV2(input: AuthoritativeEventMacFieldsV2): boolean {
  return uuidPattern.test(input.eventId) && uuidPattern.test(input.streamId) && validDecimal(input.sequence) &&
    input.schemaVersion === 2 && input.eventType === "bridge.observation.accepted.v2" &&
    isoPattern.test(input.createdAt) && !Number.isNaN(new Date(input.createdAt).getTime()) &&
    digestPattern.test(input.payloadSha256);
}

export function canonicalizeAuthoritativeEventV2(input: AuthoritativeEventMacFieldsV2): string {
  if (!validMacFieldsV2(input)) return fail();
  return [
    "KOV-EVENT-V2",
    input.eventId,
    input.streamId,
    input.sequence,
    String(input.schemaVersion),
    input.eventType,
    input.createdAt,
    input.payloadSha256,
  ].join("\n");
}

export function payloadSha256V2(
  eventType: AuthoritativeEventTypeV2,
  payload: BridgeObservationAcceptedPayloadV2,
): string {
  return createHash("sha256").update(canonicalPayloadBytesV2(eventType, payload)).digest("hex");
}

function macForV2(input: AuthoritativeEventMacFieldsV2, secret: Uint8Array): string {
  return createHmac("sha256", secret).update(canonicalizeAuthoritativeEventV2(input), "utf8").digest("base64url");
}

function normalizeV2(input: UnsignedAuthoritativeEventV2): UnsignedAuthoritativeEventV2 {
  return {
    eventId: input.eventId,
    streamId: input.streamId,
    sequence: input.sequence,
    schemaVersion: input.schemaVersion,
    eventType: input.eventType,
    createdAt: input.createdAt,
    payload: {
      version: input.payload.version,
      actionType: input.payload.actionType,
      aggregateVersion: input.payload.aggregateVersion,
      bindingId: input.payload.bindingId,
      characterId: input.payload.characterId,
      observationKind: input.payload.observationKind,
      replacesSchemaVersion: input.payload.replacesSchemaVersion,
    },
  };
}

export async function signAuthoritativeEventV2(
  input: UnsignedAuthoritativeEventV2,
  provider: ChannelKeyProvider,
): Promise<AuthoritativeEventV2> {
  try {
    if (!hasExactOwnDataProperties(input, unsignedEventKeys)) return fail();
    const normalized = normalizeV2(input);
    const payloadSha256 = payloadSha256V2(normalized.eventType, normalized.payload);
    const keys = checkedKeys(await provider.getChannelKeys());
    const fields: AuthoritativeEventMacFieldsV2 = {
      eventId: normalized.eventId,
      streamId: normalized.streamId,
      sequence: normalized.sequence,
      schemaVersion: normalized.schemaVersion,
      eventType: normalized.eventType,
      createdAt: normalized.createdAt,
      payloadSha256,
    };
    const event: AuthoritativeEventV2 = {
      ...normalized,
      payloadSha256,
      keyVersion: keys.current.version,
      mac: macForV2(fields, keys.current.secret),
    };
    if (!isAuthoritativeEventV2(event)) return fail();
    return event;
  } catch {
    return fail();
  }
}

export async function verifyAuthoritativeEventV2(
  event: unknown,
  provider: ChannelKeyProvider,
): Promise<boolean> {
  try {
    if (!isAuthoritativeEventV2(event)) return false;
    const normalized = { ...normalizeV2(event), payloadSha256: event.payloadSha256,
      keyVersion: event.keyVersion, mac: event.mac };
    if (payloadSha256V2(normalized.eventType, normalized.payload) !== normalized.payloadSha256) return false;
    const keys = checkedKeys(await provider.getChannelKeys());
    const key = keys.current.version === normalized.keyVersion ? keys.current
      : keys.next?.version === normalized.keyVersion ? keys.next : undefined;
    if (!key || !base64UrlPattern.test(normalized.mac)) return false;
    const supplied = Buffer.from(normalized.mac, "base64url");
    if (supplied.byteLength !== 32 || supplied.toString("base64url") !== normalized.mac) return false;
    const expected = Buffer.from(macForV2(normalized, key.secret), "base64url");
    return expected.byteLength === supplied.byteLength && timingSafeEqual(expected, supplied);
  } catch {
    return false;
  }
}
