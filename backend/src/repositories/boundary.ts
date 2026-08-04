import { createHash } from "node:crypto";
import { bufferToUuid, requireUuidBuffer, uuidToBuffer } from "../db/uuid.js";

export type RepositoryErrorCode =
  | "repository_conflict"
  | "repository_invalid"
  | "repository_unavailable";

export class RepositoryError extends Error {
  constructor(readonly code: RepositoryErrorCode) {
    super(code);
    this.name = "RepositoryError";
  }
}

function databaseCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

export function invalidRepositoryValue(): never {
  throw new RepositoryError("repository_invalid");
}

export async function repositoryOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RepositoryError) throw error;
    const code = databaseCode(error);
    throw new RepositoryError(code === "ER_DUP_ENTRY" ? "repository_conflict" : "repository_unavailable");
  }
}

export function uuidBytes(value: string): Buffer {
  try {
    return uuidToBuffer(value);
  } catch {
    return invalidRepositoryValue();
  }
}

export function requiredUuidBytes(value: Uint8Array): Buffer {
  try {
    return requireUuidBuffer(value);
  } catch {
    return invalidRepositoryValue();
  }
}

export function uuidValue(value: unknown): string {
  try {
    if (!(value instanceof Uint8Array)) return invalidRepositoryValue();
    return bufferToUuid(value);
  } catch {
    return invalidRepositoryValue();
  }
}

export function tokenDigest(value: string): Buffer {
  if (typeof value !== "string" || value.length < 1 || Buffer.byteLength(value, "utf8") > 4096) {
    return invalidRepositoryValue();
  }
  return createHash("sha256").update(value, "utf8").digest();
}

export function requiredTokenDigest(value: Uint8Array): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) return invalidRepositoryValue();
  return Buffer.from(value);
}

export function normalizedIdentityBytes(value: string): Buffer {
  if (typeof value !== "string") return invalidRepositoryValue();
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength < 1 || bytes.byteLength > 320) return invalidRepositoryValue();
  return bytes;
}

export function dateValue(value: unknown): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return invalidRepositoryValue();
  return value;
}
