import type { PoolConnection } from "mysql2/promise";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";

export type BridgeRepositoryErrorCode =
  | "bridge_repository_conflict"
  | "bridge_repository_invalid_record"
  | "bridge_repository_unavailable";

export class BridgeRepositoryError extends Error {
  constructor(readonly code: BridgeRepositoryErrorCode) {
    super(code);
    this.name = "BridgeRepositoryError";
  }
}

export function invalidRecord(): never {
  throw new BridgeRepositoryError("bridge_repository_invalid_record");
}

export function uuidBuffer(value: string): Buffer {
  try {
    return uuidToBuffer(value);
  } catch {
    return invalidRecord();
  }
}

export function nullableUuidBuffer(value: string | null): Buffer | null {
  return value === null ? null : uuidBuffer(value);
}

export function uuidString(value: unknown): string {
  try {
    if (!(value instanceof Uint8Array)) return invalidRecord();
    return bufferToUuid(value);
  } catch {
    return invalidRecord();
  }
}

export function nullableUuidString(value: unknown): string | null {
  return value === null ? null : uuidString(value);
}

export function requireVersionedPayload(value: unknown): { version: number; [key: string]: unknown } {
  if (
    value === null ||
    Array.isArray(value) ||
    typeof value !== "object" ||
    !Number.isSafeInteger((value as { version?: unknown }).version) ||
    (value as { version: number }).version < 1
  ) {
    return invalidRecord();
  }
  return value as { version: number; [key: string]: unknown };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

export async function repositoryOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BridgeRepositoryError) {
      throw error;
    }
    throw new BridgeRepositoryError(
      errorCode(error) === "ER_DUP_ENTRY" ? "bridge_repository_conflict" : "bridge_repository_unavailable",
    );
  }
}

export function redactedConnection(connection: PoolConnection): PoolConnection {
  return new Proxy(connection, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === "execute" && typeof value === "function") {
        return (...args: unknown[]) => repositoryOperation(() => value.apply(target, args));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PoolConnection;
}
