import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { BridgeClock, BridgeRandom } from "../bridge/types.js";
import type {
  ClaimedEmailOutbox,
  EmailOutboxRepository,
  EncryptedEmailOutboxPayload,
} from "../repositories/email-outbox.js";
import type { Mailer, TransactionalMailKind, VerificationMail } from "./mailer.js";

const aadByKind: Readonly<Record<TransactionalMailKind, Buffer>> = Object.freeze({
  verification: Buffer.from("veloria:verification-email:v1", "utf8"),
  password_reset: Buffer.from("veloria:password-reset-email:v1", "utf8"),
  email_change: Buffer.from("veloria:email-change-email:v1", "utf8"),
});
const emailPattern = /^[^\s@]{1,254}@[^\s@]{1,253}$/;
const linkPatterns: Readonly<Record<TransactionalMailKind, RegExp>> = Object.freeze({
  verification: /^https:\/\/kingdomsofveloria\.com\/account\/verify\?token=[A-Za-z0-9_-]{43}$/,
  password_reset: /^https:\/\/kingdomsofveloria\.com\/account\/password\/reset\?token=[A-Za-z0-9_-]{43}$/,
  email_change: /^https:\/\/kingdomsofveloria\.com\/account\/email\/verify\?token=[A-Za-z0-9_-]{43}$/,
});
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validKey(key: Uint8Array): Buffer {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw new Error("outbox_payload_invalid");
  return Buffer.from(key);
}

function validateMail(value: unknown, kind: TransactionalMailKind): VerificationMail {
  if (typeof value !== "object" || value === null) throw new Error("outbox_payload_invalid");
  const candidate = value as Partial<VerificationMail>;
  if (typeof candidate.to !== "string" || !emailPattern.test(candidate.to)
    || typeof candidate.link !== "string" || !linkPatterns[kind].test(candidate.link)
    || typeof candidate.idempotencyKey !== "string" || !uuidPattern.test(candidate.idempotencyKey)) {
    throw new Error("outbox_payload_invalid");
  }
  return { to: candidate.to, link: candidate.link, idempotencyKey: candidate.idempotencyKey };
}

export function encryptVerificationMail(
  mail: VerificationMail,
  encryptionKey: Uint8Array,
  nonce: Uint8Array = randomBytes(12),
): EncryptedEmailOutboxPayload {
  return encryptTransactionalMail("verification", mail, encryptionKey, nonce);
}

export function encryptTransactionalMail(
  kind: TransactionalMailKind,
  mail: VerificationMail,
  encryptionKey: Uint8Array,
  nonce: Uint8Array = randomBytes(12),
): EncryptedEmailOutboxPayload {
  const checked = validateMail(mail, kind);
  if (!(nonce instanceof Uint8Array) || nonce.byteLength !== 12) throw new Error("outbox_payload_invalid");
  try {
    const cipher = createCipheriv("aes-256-gcm", validKey(encryptionKey), nonce);
    cipher.setAAD(aadByKind[kind]);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(checked), "utf8"),
      cipher.final(),
    ]);
    return { nonce: Buffer.from(nonce), ciphertext, tag: cipher.getAuthTag() };
  } catch (error) {
    if (error instanceof Error && error.message === "outbox_payload_invalid") throw error;
    throw new Error("outbox_payload_invalid");
  }
}

export function decryptVerificationMail(
  payload: EncryptedEmailOutboxPayload,
  encryptionKey: Uint8Array,
): VerificationMail {
  return decryptTransactionalMail("verification", payload, encryptionKey);
}

export function decryptTransactionalMail(
  kind: TransactionalMailKind,
  payload: EncryptedEmailOutboxPayload,
  encryptionKey: Uint8Array,
): VerificationMail {
  try {
    if (payload.nonce.byteLength !== 12 || payload.tag.byteLength !== 16 || payload.ciphertext.byteLength > 2_048) {
      throw new Error("outbox_payload_invalid");
    }
    const decipher = createDecipheriv("aes-256-gcm", validKey(encryptionKey), payload.nonce);
    decipher.setAAD(aadByKind[kind]);
    decipher.setAuthTag(payload.tag);
    const plaintext = Buffer.concat([decipher.update(payload.ciphertext), decipher.final()]);
    if (plaintext.byteLength > 1_024) throw new Error("outbox_payload_invalid");
    return validateMail(JSON.parse(plaintext.toString("utf8")), kind);
  } catch {
    throw new Error("outbox_payload_invalid");
  }
}

interface EmailOutboxDispatcherDependencies {
  readonly repository: EmailOutboxRepository;
  readonly mailer: Mailer;
  readonly encryptionKey: Uint8Array;
  readonly clock: BridgeClock;
  readonly random: Pick<BridgeRandom, "uuidV7">;
}

export class EmailOutboxDispatcher {
  constructor(private readonly dependencies: EmailOutboxDispatcherDependencies) {}

  async dispatchOnce(): Promise<0 | 1> {
    const now = this.dependencies.clock.now();
    const leaseOwner = this.dependencies.random.uuidV7();
    const claimed = await this.dependencies.repository.claim(
      leaseOwner,
      now,
      new Date(now.getTime() + 60_000),
    );
    if (!claimed) return 0;
    const deliveryAt = this.dependencies.clock.now();
    if (!await this.dependencies.repository.beginDelivery(claimed.id, claimed.leaseOwner, deliveryAt)) return 0;
    await this.deliver(claimed);
    return 1;
  }

  async close(): Promise<void> {
    await this.dependencies.mailer.close?.();
  }

  private async deliver(claimed: ClaimedEmailOutbox): Promise<void> {
    let message: VerificationMail;
    try {
      message = decryptTransactionalMail(claimed.kind ?? "verification", claimed, this.dependencies.encryptionKey);
      if (message.idempotencyKey !== claimed.id) throw new Error("outbox_payload_invalid");
    } catch {
      const failedAt = this.dependencies.clock.now();
      const exponent = Math.min(Math.max(claimed.attemptCount - 1, 0), 8);
      await this.dependencies.repository.markFailed(
        claimed.id,
        claimed.leaseOwner,
        "delivery_failed",
        new Date(failedAt.getTime() + (60_000 * (2 ** exponent))),
      );
      return;
    }
    try {
      await this.dependencies.mailer.sendVerification(message, claimed.kind ?? "verification");
    } catch {
      await this.dependencies.repository.markUncertain(
        claimed.id,
        claimed.leaseOwner,
        this.dependencies.clock.now(),
      );
      return;
    }
    try {
      await this.dependencies.repository.markSent(
        claimed.id,
        claimed.leaseOwner,
        this.dependencies.clock.now(),
      );
    } catch {
      // SMTP already succeeded. Preserve sending for lease-expiry reconciliation;
      // retrying could duplicate an accepted message.
    }
  }
}

interface EmailOutboxDispatchRunner {
  dispatchOnce(): Promise<0 | 1>;
  close(): Promise<void>;
}

interface EmailOutboxWorkerDependencies {
  readonly dispatcher: EmailOutboxDispatchRunner;
  readonly intervalMs: number;
}

export class EmailOutboxWorker {
  #active: Promise<void> = Promise.resolve();
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly dependencies: EmailOutboxWorkerDependencies) {
    if (!Number.isSafeInteger(dependencies.intervalMs)
      || dependencies.intervalMs < 1_000 || dependencies.intervalMs > 60_000) {
      throw new Error("outbox_worker_configuration_invalid");
    }
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#active;
    await this.dependencies.dispatcher.close();
  }

  private schedule(): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#active = this.runOnce();
    }, this.dependencies.intervalMs);
    this.#timer.unref();
  }

  private async runOnce(): Promise<void> {
    try {
      await this.dependencies.dispatcher.dispatchOnce();
    } catch {
      // The next bounded tick retries durable work; adapter errors stay private.
    } finally {
      if (this.#running) this.schedule();
    }
  }
}
