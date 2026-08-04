import { describe, expect, it } from "vitest";
import { decryptTransactionalMail } from "../src/mail/outbox.js";
import type { BreachedPasswordClient } from "../src/security/breached-passwords.js";
import { keys, newPassword, now, recoveryApp } from "./helpers/recovery.js";

function tokenFrom(issue: { outbox: Parameters<typeof decryptTransactionalMail>[1] }) {
  const mail = decryptTransactionalMail("password_reset", issue.outbox, keys.outboxEncryptionKey);
  return new URL(mail.link).searchParams.get("token")!;
}

describe("password recovery", () => {
  it("returns the same generic global limit response for known and unknown identities", async () => {
    const { app, admission, repository } = await recoveryApp();
    admission.result = "limited";
    const responses = await Promise.all(["player@example.com", "unknown@example.com"].map((identity) =>
      app.inject({ method: "POST", url: "/auth/password/request", payload: { identity } })));
    expect(responses.map((response) => response.statusCode)).toEqual([429, 429]);
    expect(responses.map((response) => response.json()))
      .toEqual([{ error: "rate_limited" }, { error: "rate_limited" }]);
    expect(repository.requestEnqueues).toHaveLength(0);
    await app.close();
  });

  it("returns the same sanitized retryable failure for known and unknown identities when enqueue fails", async () => {
    const repository = new (await import("./helpers/recovery.js")).TestRecoveryRepository();
    repository.enqueueFailure = new Error("mysql://private-user:private-password@private-host/recovery");
    const { app } = await recoveryApp({ repository });
    const responses = await Promise.all(["player@example.com", "unknown@example.com"].map((identity) =>
      app.inject({ method: "POST", url: "/auth/password/request", payload: { identity } })));
    expect(responses.map((response) => response.statusCode)).toEqual([503, 503]);
    expect(responses.map((response) => response.json()))
      .toEqual([{ error: "recovery_unavailable" }, { error: "recovery_unavailable" }]);
    expect(responses.map((response) => response.body).join("|")).not.toContain("private-password");
    await app.close();
  });

  it.each(["bytes", "nonce", "uuid"] as const)("sanitizes %s failures before returning retryable 503", async (failure) => {
    const { app, armRandomFailure } = await recoveryApp({ randomFailure: failure });
    armRandomFailure();
    const response = await app.inject({ method: "POST", url: "/auth/password/request",
      payload: { identity: "player@example.com" } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "recovery_unavailable" });
    expect(response.body).not.toContain("private");
    await app.close();
  });
  it("uses the same encrypted enqueue path for known and unknown normalized identities", async () => {
    const { app, repository, limiter } = await recoveryApp();
    const responses = await Promise.all([
      " Player@Example.com ", "unknown@example.com", "disabled@example.com", "unverified@example.com",
    ].map((value) => app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: value } })));

    expect(responses.map((response) => response.statusCode)).toEqual([202, 202, 202, 202]);
    expect(responses.map((response) => response.json())).toEqual(Array(4).fill({ status: "accepted" }));
    expect(repository.requestEnqueues).toHaveLength(4);
    expect(repository.requestEnqueues.map((request) => Object.keys(request as object).sort()))
      .toEqual(Array(4).fill(Object.keys(repository.requestEnqueues[0] as object).sort()));
    for (const identity of ["player@example.com", "unknown@example.com", "disabled@example.com", "unverified@example.com"]) {
      expect(JSON.stringify(repository.requestEnqueues)).not.toContain(identity);
    }
    expect(repository.resetIssues).toHaveLength(0);
    expect(limiter.inputs).toHaveLength(4);
    expect(JSON.stringify(limiter.inputs)).not.toContain("player@example.com");
    await app.close();
  });

  it("replaces earlier tokens and permits exactly one successful reset", async () => {
    const { app, repository, requestDispatcher } = await recoveryApp();
    await app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "player@example.com" } });
    await requestDispatcher.dispatchOnce();
    const first = tokenFrom(repository.resetIssues[0]!);
    await app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "player@example.com" } });
    await requestDispatcher.dispatchOnce();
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
    await failed.requestDispatcher.dispatchOnce();
    const token = tokenFrom(failed.repository.resetIssues[0]!);
    const response = await failed.app.inject({ method: "POST", url: "/auth/password/reset", payload: { token, password: newPassword } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "breach_check_unavailable" });
    expect(failed.repository.resetPasswordHash).toBeUndefined();
    await failed.app.close();

    const expired = await recoveryApp();
    await expired.app.inject({ method: "POST", url: "/auth/password/request", payload: { identity: "player@example.com" } });
    await expired.requestDispatcher.dispatchOnce();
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
