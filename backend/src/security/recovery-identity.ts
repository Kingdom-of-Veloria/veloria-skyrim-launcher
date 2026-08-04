import { createCipheriv, createDecipheriv } from "node:crypto";
import type { NormalizedIdentity } from "../repositories/accounts.js";

const aad = Buffer.from("veloria:password-recovery-request:v1\0", "utf8");

export interface EncryptedRecoveryIdentity {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

function keyBytes(key: Uint8Array): Buffer {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) {
    throw new Error("recovery_identity_key_invalid");
  }
  return Buffer.from(key);
}

function nonceBytes(nonce: Uint8Array): Buffer {
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 12) {
    throw new Error("recovery_identity_payload_invalid");
  }
  return Buffer.from(nonce);
}

export function encryptRecoveryIdentity(
  identity: NormalizedIdentity,
  key: Uint8Array,
  nonce: Uint8Array,
): EncryptedRecoveryIdentity {
  const plaintext = Buffer.from(JSON.stringify(identity), "utf8");
  try {
    const cipher = createCipheriv("aes-256-gcm", keyBytes(key), nonceBytes(nonce));
    cipher.setAAD(aad);
    return {
      nonce: nonceBytes(nonce),
      ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final()]),
      tag: cipher.getAuthTag(),
    };
  } finally {
    plaintext.fill(0);
  }
}

export function decryptRecoveryIdentity(
  payload: EncryptedRecoveryIdentity,
  key: Uint8Array,
): NormalizedIdentity {
  let plaintext: Buffer | undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyBytes(key), nonceBytes(payload.nonce));
    if (!(payload.ciphertext instanceof Uint8Array) || payload.ciphertext.byteLength < 1
      || !(payload.tag instanceof Uint8Array) || payload.tag.byteLength !== 16) {
      throw new Error("recovery_identity_payload_invalid");
    }
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(payload.tag));
    plaintext = Buffer.concat([decipher.update(payload.ciphertext), decipher.final()]);
    const parsed = JSON.parse(plaintext.toString("utf8")) as Partial<NormalizedIdentity>;
    if ((parsed.kind !== "email" && parsed.kind !== "character_name")
      || typeof parsed.value !== "string" || parsed.value.length < 1 || parsed.value.length > 320) {
      throw new Error("recovery_identity_payload_invalid");
    }
    return { kind: parsed.kind, value: parsed.value };
  } catch {
    throw new Error("recovery_identity_payload_invalid");
  } finally {
    plaintext?.fill(0);
  }
}
