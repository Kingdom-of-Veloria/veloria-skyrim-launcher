import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSafeAuditEvent, reduceAuditSource } from "../src/services/audit.js";

const auditId = "01987056-0000-7000-8000-000000000801";
const accountId = "01987056-0000-7000-8000-000000000802";
const correlationId = "01987056-0000-7000-8000-000000000803";
const createdAt = new Date("2026-08-04T12:00:00.000Z");

describe("safe authentication audit events", () => {
  it("constructs an immutable event from explicit scalar fields and ignores every forbidden object field", () => {
    const sourceHash = Buffer.alloc(32, 0x5a);
    const forbidden = {
      password: "forbidden-password",
      passwordHash: "forbidden-password-hash",
      cookie: "forbidden-cookie",
      cookies: { session: "forbidden-session-cookie" },
      accessToken: "forbidden-access",
      refreshToken: "forbidden-refresh",
      ticket: "forbidden-ticket",
      ticketDigest: "forbidden-ticket-digest",
      resetToken: "forbidden-reset",
      verificationToken: "forbidden-verification",
      tokenDigest: "forbidden-token-digest",
      nonce: "forbidden-nonce",
      authorization: "Bearer forbidden-authorization",
      headers: { authorization: "Bearer forbidden-header" },
      email: "private@example.test",
      characterName: "Private Character",
      body: { password: "forbidden-body" },
      request: { raw: "forbidden-request" },
      response: { raw: "forbidden-response" },
      error: { message: "forbidden-error", stack: "forbidden-stack" },
      stack: "forbidden-stack",
    };
    const callWithIgnoredObject = createSafeAuditEvent as unknown as (
      id: string,
      category: string,
      result: string,
      accountId: string | null,
      correlationId: string,
      sourceHash: Uint8Array | null,
      createdAt: Date,
      ignored: unknown,
    ) => unknown;

    const event = callWithIgnoredObject(
      auditId,
      "ticket_issued",
      "succeeded",
      accountId,
      correlationId,
      sourceHash,
      createdAt,
      forbidden,
    );

    expect(event).toEqual({
      id: auditId,
      category: "ticket_issued",
      result: "succeeded",
      accountId,
      correlationId,
      sourceHash,
      createdAt,
    });
    expect(Object.keys(event as object).sort()).toEqual([
      "accountId", "category", "correlationId", "createdAt", "id", "result", "sourceHash",
    ]);
    expect(Object.isFrozen(event)).toBe(true);
    const serialized = JSON.stringify(event);
    for (const value of Object.values(forbidden).flatMap((value) =>
      typeof value === "string" ? [value] : Object.values(value as Record<string, unknown>)
        .filter((nested): nested is string => typeof nested === "string"))) {
      expect(serialized).not.toContain(value);
    }
  });

  it("reduces a source scalar with a purpose-bound HMAC without retaining the source", () => {
    const key = Buffer.alloc(32, 0x31);
    const source = "203.0.113.77";
    const reduced = reduceAuditSource(source, key);

    expect(reduced).toHaveLength(32);
    expect(reduced).not.toEqual(createHash("sha256").update(source).digest());
    expect(reduced).toEqual(reduceAuditSource(source, key));
    expect(reduced).not.toEqual(reduceAuditSource("203.0.113.78", key));
    expect(JSON.stringify(reduced)).not.toContain(source);
  });

  it.each([
    ["bad category", "private_event", "succeeded", accountId, correlationId, Buffer.alloc(32), createdAt],
    ["bad result", "ticket_issued", "private_result", accountId, correlationId, Buffer.alloc(32), createdAt],
    ["bad account", "ticket_issued", "succeeded", "not-a-uuid", correlationId, Buffer.alloc(32), createdAt],
    ["bad correlation", "ticket_issued", "succeeded", accountId, "not-a-uuid", Buffer.alloc(32), createdAt],
    ["bad source hash", "ticket_issued", "succeeded", accountId, correlationId, Buffer.alloc(31), createdAt],
    ["bad timestamp", "ticket_issued", "succeeded", accountId, correlationId, Buffer.alloc(32), new Date("invalid")],
  ])("fails closed for %s", (_label, category, result, knownAccountId, requestId, sourceHash, timestamp) => {
    expect(() => createSafeAuditEvent(
      auditId,
      category as never,
      result as never,
      knownAccountId as string,
      requestId as string,
      sourceHash,
      timestamp,
    )).toThrow("audit_event_invalid");
  });
});
