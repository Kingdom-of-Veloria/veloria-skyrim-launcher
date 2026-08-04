import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalPayloadBytesV1,
  isAuthoritativeEventV1,
  type AuthoritativeEventTypeV1,
  type AuthoritativeEventV1,
  type BridgeObservationAcceptedPayloadV1,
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

export type UnsignedAuthoritativeEventV1 = Omit<AuthoritativeEventV1, "payloadSha256" | "keyVersion" | "mac">;

export interface AuthoritativeEventMacFieldsV1 {
  eventId: string;
  streamId: string;
  sequence: string;
  schemaVersion: 1;
  eventType: AuthoritativeEventTypeV1;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}

function parseKey(value: unknown): ChannelKeyVersion {
  if (!isRecord(value) || !exactKeys(value, ["version", "secret"])) return invalidKeyFile();
  if (typeof value.version !== "string" || !versionPattern.test(value.version)) return invalidKeyFile();
  if (typeof value.secret !== "string" || !base64UrlPattern.test(value.secret)) return invalidKeyFile();
  const secret = Buffer.from(value.secret, "base64url");
  if (secret.length < 32 || secret.toString("base64url") !== value.secret) return invalidKeyFile();
  return { version: value.version, secret };
}

function checkedKeys(value: ChannelKeys): ChannelKeys {
  if (!isRecord(value) || !exactKeys(value, ["current"], ["next"])) return fail();
  const parseProvidedKey = (provided: unknown) => {
    if (!isRecord(provided) || !exactKeys(provided, ["version", "secret"])) return fail();
    if (typeof provided.version !== "string" || !versionPattern.test(provided.version) || !(provided.secret instanceof Uint8Array) || provided.secret.byteLength < 32) return fail();
    return { version: provided.version, secret: Buffer.from(provided.secret) };
  };
  const current = parseProvidedKey(value.current);
  const next = value.next === undefined ? undefined : parseProvidedKey(value.next);
  if (next?.version === current.version) return fail();
  return next ? { current, next } : { current };
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.normalize(root), path.normalize(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function parseChannelKeyDocument(document: unknown): ChannelKeys {
  try {
    if (!isRecord(document) || !exactKeys(document, ["schemaVersion", "current"], ["next"]) || document.schemaVersion !== 1) return invalidKeyFile();
    const current = parseKey(document.current);
    const next = document.next === undefined ? undefined : parseKey(document.next);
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
    input.schemaVersion === 1 && input.eventType === "bridge.observation.accepted.v1" &&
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
  payload: BridgeObservationAcceptedPayloadV1,
): string {
  return createHash("sha256").update(canonicalPayloadBytesV1(eventType, payload)).digest("hex");
}

function macFor(input: AuthoritativeEventMacFieldsV1, secret: Uint8Array): string {
  return createHmac("sha256", secret).update(canonicalizeAuthoritativeEventV1(input), "utf8").digest("base64url");
}

export async function signAuthoritativeEventV1(
  input: UnsignedAuthoritativeEventV1,
  provider: ChannelKeyProvider,
): Promise<AuthoritativeEventV1> {
  try {
    const payloadSha256 = payloadSha256V1(input.eventType, input.payload);
    const keys = checkedKeys(await provider.getChannelKeys());
    const fields = { ...input, payloadSha256 };
    const event = {
      ...input,
      payloadSha256,
      keyVersion: keys.current.version,
      mac: macFor(fields, keys.current.secret),
    };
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
    if (payloadSha256V1(event.eventType, event.payload) !== event.payloadSha256) return false;
    const keys = checkedKeys(await provider.getChannelKeys());
    const key = keys.current.version === event.keyVersion ? keys.current : keys.next?.version === event.keyVersion ? keys.next : undefined;
    if (!key) return false;
    if (!base64UrlPattern.test(event.mac)) return false;
    const supplied = Buffer.from(event.mac, "base64url");
    if (supplied.byteLength !== 32 || supplied.toString("base64url") !== event.mac) return false;
    const expected = Buffer.from(macFor(event, key.secret), "base64url");
    return expected.byteLength === supplied.byteLength && timingSafeEqual(expected, supplied);
  } catch {
    return false;
  }
}
