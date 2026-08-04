import { describe, expect, it } from "vitest";
import { decryptTransactionalMail } from "../src/mail/outbox.js";
import { decryptPendingEmail } from "../src/security/pending-email.js";
import { accountId, currentPassword, digest, keys, login, now, origin, recoveryApp } from "./helpers/recovery.js";

describe("account email change", () => {
  it("invalidates every outstanding reset when the email changes", async () => {
    const { app, repository } = await recoveryApp();
    const resetToken = "R".repeat(43);
    await repository.replacePasswordReset({ kind: "email", value: "player@example.com" }, (id, email) => ({
      id: "01987056-0000-7000-8000-000000000799", tokenDigest: digest(resetToken),
      expiresAt: new Date(now.getTime() + 1_800_000), createdAt: now,
      outbox: { id: "01987056-0000-7000-8000-000000000799", kind: "password_reset", accountId: id,
        dedupeKey: digest("reset-dedupe"), nonce: Buffer.alloc(12), ciphertext: Buffer.alloc(1),
        tag: Buffer.alloc(16), availableAt: now, createdAt: now },
    }));
    const changeToken = "E".repeat(43);
    repository.emailIssues.push({ id: "01987056-0000-7000-8000-000000000798", accountId,
      expectedAuthVersion: 1n, sessionToken: "S".repeat(43), normalizedEmail: "new@example.com",
      emailDigest: digest("new@example.com"), encryptedEmail: { nonce: Buffer.alloc(12), ciphertext: Buffer.alloc(1), tag: Buffer.alloc(16) },
      tokenDigest: digest(changeToken), expiresAt: new Date(now.getTime() + 1_800_000), createdAt: now,
      outbox: { id: "01987056-0000-7000-8000-000000000798", kind: "email_change", accountId,
        dedupeKey: digest("change-dedupe"), nonce: Buffer.alloc(12), ciphertext: Buffer.alloc(1),
        tag: Buffer.alloc(16), availableAt: now, createdAt: now },
    });
    await expect(repository.consumeEmailChange(accountId, "S".repeat(43), digest(changeToken),
      "New@example.com", "new@example.com", now, { id: "01987056-0000-7000-8000-000000000797",
        correlationId: "01987056-0000-7000-8000-000000000796", sourceHash: digest("source") }))
      .resolves.toBe("changed");
    await expect(repository.consumePasswordReset(digest(resetToken), "$argon2id$new", now,
      { id: "01987056-0000-7000-8000-000000000795",
        correlationId: "01987056-0000-7000-8000-000000000794", sourceHash: digest("source") }))
      .resolves.toBe(false);
    await app.close();
  });
  it("scopes the website session cookie to every authenticated account route", async () => {
    const { app } = await recoveryApp();
    const response = await app.inject({
      method: "POST", url: "/auth/web/login", headers: { origin },
      payload: { identity: "player@example.com", password: currentPassword },
    });
    expect(response.headers["set-cookie"]).toContain("Path=/auth");
    expect(response.headers["set-cookie"]).not.toContain("Path=/auth/web");
    await app.close();
  });

  it("requires origin, an active session, CSRF, and the recent current password", async () => {
    const { app, repository } = await recoveryApp();
    const session = await login(app);
    const payload = { email: "new@example.com", password: currentPassword };
    const badOrigin = await app.inject({ method: "POST", url: "/auth/account/email/request", headers: { origin: "https://attacker.example.test" }, payload });
    const noSession = await app.inject({ method: "POST", url: "/auth/account/email/request", headers: { origin }, payload });
    const noCsrf = await app.inject({ method: "POST", url: "/auth/account/email/request", headers: { origin, cookie: session.cookie }, payload });
    const wrongPassword = await app.inject({ method: "POST", url: "/auth/account/email/request", headers: { origin, cookie: session.cookie, "x-csrf-token": session.csrf }, payload: { ...payload, password: "incorrect password value" } });
    expect(badOrigin.statusCode).toBe(403);
    expect(noSession.statusCode).toBe(401);
    expect(noCsrf.statusCode).toBe(403);
    expect(wrongPassword.statusCode).toBe(400);
    expect(wrongPassword.json()).toEqual({ error: "recent_password_required" });
    expect(repository.emailIssues).toHaveLength(0);
    await app.close();
  });

  it("protects the pending email at rest and keeps the old email authoritative until consume", async () => {
    const { app, repository } = await recoveryApp();
    const session = await login(app);
    const response = await app.inject({ method: "POST", url: "/auth/account/email/request", headers: { origin, cookie: session.cookie, "x-csrf-token": session.csrf }, payload: { email: " New@Example.com ", password: currentPassword } });
    expect(response.statusCode).toBe(202);
    expect(repository.emailDisplay).toBe("Player@example.com");
    const issue = repository.emailIssues[0]!;
    expect(JSON.stringify(issue.encryptedEmail)).not.toContain("New@example.com");
    expect(decryptPendingEmail(issue.encryptedEmail, keys.emailChangeEncryptionKey)).toEqual({ display: "New@example.com", normalized: "new@example.com" });
    const mail = decryptTransactionalMail("email_change", issue.outbox, keys.outboxEncryptionKey);
    expect(mail.to).toBe("New@example.com");
    await app.close();
  });

  it("uses one generic collision error and atomically changes email with global revocation", async () => {
    const first = await recoveryApp();
    first.repository.collide = true;
    const firstSession = await login(first.app);
    const collision = await first.app.inject({ method: "POST", url: "/auth/account/email/request", headers: { origin, cookie: firstSession.cookie, "x-csrf-token": firstSession.csrf }, payload: { email: "owned@example.com", password: currentPassword } });
    expect(collision.statusCode).toBe(409);
    expect(collision.json()).toEqual({ error: "email_unavailable" });
    await first.app.close();

    const { app, repository } = await recoveryApp();
    const session = await login(app);
    await app.inject({ method: "POST", url: "/auth/account/email/request", headers: { origin, cookie: session.cookie, "x-csrf-token": session.csrf }, payload: { email: "new@example.com", password: currentPassword } });
    const issue = repository.emailIssues[0]!;
    const token = new URL(decryptTransactionalMail("email_change", issue.outbox, keys.outboxEncryptionKey).link).searchParams.get("token")!;
    const verified = await app.inject({ method: "POST", url: "/auth/account/email/verify", headers: { origin, cookie: session.cookie, "x-csrf-token": session.csrf }, payload: { token } });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toEqual({ status: "email_changed" });
    expect(verified.headers["set-cookie"]).toContain("Path=/auth");
    expect(verified.headers["set-cookie"]).not.toContain("Path=/auth/web");
    expect(verified.headers["set-cookie"]).toContain("Max-Age=0");
    expect(repository.emailDisplay).toBe("new@example.com");
    expect(repository.authVersion).toBe(2n);
    expect(repository.globallyRevoked).toBe(true);
    expect(JSON.stringify(repository.emailAudit)).not.toContain("new@example.com");
    const reused = await app.inject({ method: "POST", url: "/auth/account/email/verify", headers: { origin, cookie: session.cookie, "x-csrf-token": session.csrf }, payload: { token } });
    expect(reused.statusCode).toBe(409);
    await app.close();
  });
});
