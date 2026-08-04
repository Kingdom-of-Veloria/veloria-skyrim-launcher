import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptTransactionalMail } from "../src/mail/outbox.js";
import { passwordResetTokenDigest } from "../src/security/account-keys.js";
import type { BreachedPasswordClient } from "../src/security/breached-passwords.js";
import { keys, newPassword, now, recoveryApp } from "./helpers/recovery.js";

function tokenFrom(issue: { outbox: Parameters<typeof decryptTransactionalMail>[1] }) {
  const mail = decryptTransactionalMail("password_reset", issue.outbox, keys.outboxEncryptionKey);
  return new URL(mail.link).searchParams.get("token")!;
}

describe("password recovery", () => {
  it("returns one generic response and queues encrypted mail only for a known identity", async () => {
    const { app, repository, limiter } = await recoveryApp();
    const known = await app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: " Player@Example.com " } });
    const unknown = await app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "unknown@example.com" } });

    expect(known.statusCode).toBe(202);
    expect(unknown.statusCode).toBe(202);
    expect(known.json()).toEqual({ status: "accepted" });
    expect(unknown.json()).toEqual({ status: "accepted" });
    expect(repository.resetIssues).toHaveLength(1);
    const issue = repository.resetIssues[0]!;
    const token = tokenFrom(issue);
    expect(issue.expiresAt).toEqual(new Date(now.getTime() + 30 * 60_000));
    expect(Buffer.from(issue.tokenDigest)).toEqual(passwordResetTokenDigest(token, keys.passwordResetDigestKey));
    expect(Buffer.from(issue.tokenDigest)).not.toEqual(createHash("sha256").update(token).digest());
    expect(JSON.stringify(issue)).not.toContain(token);
    expect(limiter.inputs).toHaveLength(2);
    expect(JSON.stringify(limiter.inputs)).not.toContain("player@example.com");
    await app.close();
  });

  it("replaces earlier tokens and permits exactly one successful reset", async () => {
    const { app, repository } = await recoveryApp();
    await app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "player@example.com" } });
    const first = tokenFrom(repository.resetIssues[0]!);
    await app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "player@example.com" } });
    const second = tokenFrom(repository.resetIssues[1]!);

    const replaced = await app.inject({ method: "POST", url: "/auth/password/reset", payload: { token: first, password: newPassword } });
    const success = await app.inject({ method: "POST", url: "/auth/password/reset", payload: { token: second, password: newPassword } });
    const reused = await app.inject({ method: "POST", url: "/auth/password/reset", payload: { token: second, password: newPassword } });
    expect(replaced.statusCode).toBe(400);
    expect(success.statusCode).toBe(200);
    expect(success.json()).toEqual({ status: "password_reset" });
    expect(reused.statusCode).toBe(400);
    expect(repository.globallyRevoked).toBe(true);
    expect(repository.authVersion).toBe(2n);
    expect(repository.resetPasswordHash).toBe(`$argon2id$synthetic-${Buffer.byteLength(newPassword)}`);
    expect(repository.resetAudit).toEqual(expect.objectContaining({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      sourceHash: expect.any(Uint8Array),
    }));
    expect(JSON.stringify(repository.resetAudit)).not.toContain(newPassword);
    expect(JSON.stringify(repository.resetAudit)).not.toContain(second);
    await app.close();
  });

  it("rejects expiry and fails closed when breach screening is unavailable", async () => {
    const unavailable: BreachedPasswordClient = {
      endpoint: "https://breaches.example.test/range", request: async () => { throw new Error("private failure"); },
    };
    const failed = await recoveryApp({ breach: unavailable });
    await failed.app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "player@example.com" } });
    const token = tokenFrom(failed.repository.resetIssues[0]!);
    const response = await failed.app.inject({ method: "POST", url: "/auth/password/reset", payload: { token, password: newPassword } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "breach_check_unavailable" });
    expect(failed.repository.resetPasswordHash).toBeUndefined();
    await failed.app.close();

    const expired = await recoveryApp();
    await expired.app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "player@example.com" } });
    expired.repository.resetIssues[0]!.expiresAt = new Date(now.getTime() - 1);
    const expiredToken = tokenFrom(expired.repository.resetIssues[0]!);
    const expiredResponse = await expired.app.inject({ method: "POST", url: "/auth/password/reset", payload: { token: expiredToken, password: newPassword } });
    expect(expiredResponse.statusCode).toBe(400);
    expect(expiredResponse.json()).toEqual({ error: "password_reset_invalid" });
    await expired.app.close();
  });

  it("enforces exact JSON bodies, content type, and bounded size", async () => {
    const { app, repository } = await recoveryApp();
    const extra = await app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "x@example.com", role: "owner" } });
    const text = await app.inject({ method: "POST", url: "/auth/password/request", headers: { "content-type": "text/plain" }, payload: "{}" });
    const huge = await app.inject({ method: "POST", url: "/auth/password/reset", payload: { token: "A".repeat(43), password: "x".repeat(3_000) } });
    expect(extra.statusCode).toBe(400);
    expect(text.statusCode).toBe(415);
    expect(huge.statusCode).toBe(413);
    expect(repository.resetIssues).toHaveLength(0);
    await app.close();
  });
});
