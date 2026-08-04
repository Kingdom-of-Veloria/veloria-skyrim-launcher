import { createHmac } from "node:crypto";
import { uuidToBuffer } from "../db/uuid.js";

export type AuditCategory =
  | "account_created"
  | "email_verification"
  | "login"
  | "password_changed"
  | "email_changed"
  | "session_revoked"
  | "ticket_issued"
  | "ticket_consumed";

export type AuditResult = "succeeded" | "denied" | "failed";

export interface SafeAuditEvent {
  readonly id: string;
  readonly category: AuditCategory;
  readonly result: AuditResult;
  readonly accountId: string | null;
  readonly correlationId: string;
  readonly sourceHash: Buffer | null;
  readonly createdAt: Date;
}

const categories = new Set<AuditCategory>([
  "account_created",
  "email_verification",
  "login",
  "password_changed",
  "email_changed",
  "session_revoked",
  "ticket_issued",
  "ticket_consumed",
]);
const results = new Set<AuditResult>(["succeeded", "denied", "failed"]);
const sourceDomain = "veloria:audit-source:v1\0";

function validUuid(value: string): boolean {
  try {
    uuidToBuffer(value);
    return true;
  } catch {
    return false;
  }
}

function invalidAuditEvent(): never {
  throw new Error("audit_event_invalid");
}

export function reduceAuditSource(source: string, key: Uint8Array): Buffer {
  if (
    typeof source !== "string" || Buffer.byteLength(source, "utf8") < 1 ||
    Buffer.byteLength(source, "utf8") > 256 ||
    !(key instanceof Uint8Array) || key.byteLength !== 32
  ) return invalidAuditEvent();
  return createHmac("sha256", key).update(sourceDomain, "utf8").update(source, "utf8").digest();
}

export function createSafeAuditEvent(
  id: string,
  category: AuditCategory,
  result: AuditResult,
  accountId: string | null,
  correlationId: string,
  sourceHash: Uint8Array | null,
  createdAt: Date,
): SafeAuditEvent {
  if (
    !validUuid(id) || !categories.has(category) || !results.has(result) ||
    (accountId !== null && !validUuid(accountId)) || !validUuid(correlationId) ||
    (sourceHash !== null && (!(sourceHash instanceof Uint8Array) || sourceHash.byteLength !== 32)) ||
    !(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())
  ) return invalidAuditEvent();
  return Object.freeze({
    id,
    category,
    result,
    accountId,
    correlationId,
    sourceHash: sourceHash === null ? null : Buffer.from(sourceHash),
    createdAt,
  });
}
