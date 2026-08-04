import { createCipheriv, createDecipheriv } from "node:crypto";

const aad = Buffer.from("veloria:pending-email-change:v1", "utf8");

export interface PendingEmailPayload {
  readonly display: string;
  readonly normalized: string;
}

export interface EncryptedPendingEmail {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

function keyBytes(key: Uint8Array): Buffer {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw new Error("pending_email_invalid");
  return Buffer.from(key);
}

function validPayload(value: unknown): PendingEmailPayload {
  if (typeof value !== "object" || value === null) throw new Error("pending_email_invalid");
  const candidate = value as Partial<PendingEmailPayload>;
  if (typeof candidate.display !== "string" || typeof candidate.normalized !== "string"
    || Buffer.byteLength(candidate.display, "utf8") > 320
    || Buffer.byteLength(candidate.normalized, "utf8") > 320) {
    throw new Error("pending_email_invalid");
  }
  return { display: candidate.display, normalized: candidate.normalized };
}

export function encryptPendingEmail(
  email: PendingEmailPayload,
  key: Uint8Array,
  nonce: Uint8Array,
): EncryptedPendingEmail {
  const value = validPayload(email);
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 12) throw new Error("pending_email_invalid");
  try {
    const cipher = createCipheriv("aes-256-gcm", keyBytes(key), nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    if (ciphertext.byteLength > 1_024) throw new Error("pending_email_invalid");
    return { nonce: Buffer.from(nonce), ciphertext, tag: cipher.getAuthTag() };
  } catch {
    throw new Error("pending_email_invalid");
  }
}

export function decryptPendingEmail(payload: EncryptedPendingEmail, key: Uint8Array): PendingEmailPayload {
  try {
    if (payload.nonce.byteLength !== 12 || payload.tag.byteLength !== 16
      || payload.ciphertext.byteLength < 1 || payload.ciphertext.byteLength > 1_024) {
      throw new Error("pending_email_invalid");
    }
    const decipher = createDecipheriv("aes-256-gcm", keyBytes(key), payload.nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(payload.tag);
    return validPayload(JSON.parse(Buffer.concat([
      decipher.update(payload.ciphertext), decipher.final(),
    ]).toString("utf8")));
  } catch {
    throw new Error("pending_email_invalid");
  }
}
