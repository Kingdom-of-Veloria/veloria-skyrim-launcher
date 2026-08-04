import { createHmac } from "node:crypto";

export interface AccountSecurityKeys {
  readonly verificationDigestKey: Buffer;
  readonly passwordResetDigestKey: Buffer;
  readonly emailChangeDigestKey: Buffer;
  readonly emailChangeEncryptionKey: Buffer;
  readonly recoveryRequestEncryptionKey: Buffer;
  readonly outboxEncryptionKey: Buffer;
  readonly rateLimitKey: Buffer;
  readonly webSessionCsrfKey: Buffer;
  readonly launcherAccessDigestKey: Buffer;
  readonly launcherRefreshDigestKey: Buffer;
  readonly gameTicketDigestKey: Buffer;
  readonly auditSourceDigestKey: Buffer;
}

const derivationPrefix = "veloria:account-key:v1\0";
const verificationDigestPrefix = "veloria:verification-token:v1\0";

function derive(pepper: Buffer, purpose: string): Buffer {
  return createHmac("sha256", pepper)
    .update(derivationPrefix, "utf8")
    .update(purpose, "utf8")
    .digest();
}

export function deriveAccountSecurityKeys(tokenPepper: string): AccountSecurityKeys {
  const pepper = Buffer.from(tokenPepper, "utf8");
  if (pepper.byteLength < 32 || pepper.byteLength > 256) {
    pepper.fill(0);
    throw new Error("account_key_configuration_invalid");
  }
  try {
    return {
      verificationDigestKey: derive(pepper, "verification-digest"),
      passwordResetDigestKey: derive(pepper, "password-reset-digest"),
      emailChangeDigestKey: derive(pepper, "email-change-digest"),
      emailChangeEncryptionKey: derive(pepper, "email-change-encryption"),
      recoveryRequestEncryptionKey: derive(pepper, "password-recovery-request-encryption"),
      outboxEncryptionKey: derive(pepper, "email-outbox-encryption"),
      rateLimitKey: derive(pepper, "registration-rate-limit"),
      webSessionCsrfKey: derive(pepper, "web-session-csrf"),
      launcherAccessDigestKey: derive(pepper, "launcher-access-digest"),
      launcherRefreshDigestKey: derive(pepper, "launcher-refresh-digest"),
      gameTicketDigestKey: derive(pepper, "game-ticket-digest"),
      auditSourceDigestKey: derive(pepper, "audit-source-digest"),
    };
  } finally {
    pepper.fill(0);
  }
}

export function verificationTokenDigest(token: string, key: Uint8Array): Buffer {
  if (typeof token !== "string" || !(key instanceof Uint8Array) || key.byteLength !== 32) {
    throw new Error("account_key_configuration_invalid");
  }
  return createHmac("sha256", key)
    .update(verificationDigestPrefix, "utf8")
    .update(token, "utf8")
    .digest();
}

function credentialDigest(token: string, key: Uint8Array, domain: string): Buffer {
  if (typeof token !== "string" || !(key instanceof Uint8Array) || key.byteLength !== 32) {
    throw new Error("account_key_configuration_invalid");
  }
  return createHmac("sha256", key).update(domain, "utf8").update(token, "utf8").digest();
}

export function passwordResetTokenDigest(token: string, key: Uint8Array): Buffer {
  return credentialDigest(token, key, "veloria:password-reset-token:v1\0");
}

export function emailChangeTokenDigest(token: string, key: Uint8Array): Buffer {
  return credentialDigest(token, key, "veloria:email-change-token:v1\0");
}

export function pendingEmailDigest(normalizedEmail: string, key: Uint8Array): Buffer {
  return credentialDigest(normalizedEmail, key, "veloria:pending-email:v1\0");
}
