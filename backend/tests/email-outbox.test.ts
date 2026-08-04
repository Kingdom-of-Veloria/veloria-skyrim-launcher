import { describe, expect, it, vi } from "vitest";
import type { Mailer, VerificationMail } from "../src/mail/mailer.js";
import {
  EmailOutboxDispatcher,
  EmailOutboxWorker,
  decryptVerificationMail,
  encryptVerificationMail,
} from "../src/mail/outbox.js";
import type {
  ClaimedEmailOutbox,
  EmailOutboxRepository,
  NewEmailOutbox,
} from "../src/repositories/email-outbox.js";

const key = Buffer.alloc(32, 7);
const now = new Date("2026-08-03T12:00:00.000Z");
const mail: VerificationMail = {
  to: "Player@example.com",
  link: `https://kingdomsofveloria.com/account/verify?token=${"A".repeat(43)}`,
  idempotencyKey: "01987056-0000-7000-8000-000000000601",
};

describe("verification email outbox encryption", () => {
  it("round-trips the bounded mail while persisted fields reveal neither recipient nor raw token", () => {
    const encrypted = encryptVerificationMail(mail, key, Buffer.alloc(12, 3));

    expect(encrypted.nonce).toHaveLength(12);
    expect(encrypted.tag).toHaveLength(16);
    expect(JSON.stringify(encrypted)).not.toContain(mail.to);
    expect(JSON.stringify(encrypted)).not.toContain("A".repeat(43));
    expect(decryptVerificationMail(encrypted, key)).toEqual(mail);
  });

  it("rejects tampering with one generic error", () => {
    const encrypted = encryptVerificationMail(mail, key, Buffer.alloc(12, 3));
    const tampered = { ...encrypted, ciphertext: Buffer.from(encrypted.ciphertext) };
    tampered.ciphertext[0] = (tampered.ciphertext[0] ?? 0) ^ 1;

    expect(() => decryptVerificationMail(tampered, key)).toThrow("outbox_payload_invalid");
  });
});

class MemoryOutboxRepository implements EmailOutboxRepository {
  queue: ClaimedEmailOutbox[] = [];
  sent: string[] = [];
  failed: Array<{ id: string; errorCode: string; retryAt: Date }> = [];
  uncertain: string[] = [];
  begunAt: Date[] = [];
  markSentFailure?: Error;

  async claim(_leaseOwner: string, _now: Date, _leaseExpiresAt: Date): Promise<ClaimedEmailOutbox | null> {
    return this.queue.shift() ?? null;
  }

  async beginDelivery(_id: string, _leaseOwner: string, begunAt: Date): Promise<boolean> {
    this.begunAt.push(begunAt);
    return true;
  }

  async markSent(id: string): Promise<void> {
    if (this.markSentFailure) throw this.markSentFailure;
    this.sent.push(id);
  }

  async markFailed(id: string, _leaseOwner: string, errorCode: string, retryAt: Date): Promise<void> {
    this.failed.push({ id, errorCode, retryAt });
  }

  async markUncertain(id: string): Promise<void> { this.uncertain.push(id); }
}

class MemoryMailer implements Mailer {
  readonly sent: VerificationMail[] = [];
  readonly kinds: Array<string | undefined> = [];
  failure?: Error;
  closeCount = 0;

  async sendVerification(message: VerificationMail, kind?: string): Promise<void> {
    if (this.failure) throw this.failure;
    this.sent.push(structuredClone(message));
    this.kinds.push(kind);
  }

  async close(): Promise<void> { this.closeCount += 1; }
}

function queuedMail(attemptCount = 1): ClaimedEmailOutbox {
  const encrypted = encryptVerificationMail(mail, key, Buffer.alloc(12, 3));
  return {
    id: mail.idempotencyKey,
    leaseOwner: "01987056-0000-7000-8000-000000000602",
    attemptCount,
    ...encrypted,
  };
}

describe("bounded email outbox dispatch", () => {
  it("sends after claim with a stable idempotency key and marks the row sent", async () => {
    const repository = new MemoryOutboxRepository();
    repository.queue.push(queuedMail());
    const mailer = new MemoryMailer();
    const dispatcher = new EmailOutboxDispatcher({
      repository,
      mailer,
      encryptionKey: key,
      clock: { now: () => now },
      random: { uuidV7: () => "01987056-0000-7000-8000-000000000602" },
    });

    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    expect(mailer.sent).toEqual([mail]);
    expect(mailer.kinds).toEqual(["verification"]);
    expect(repository.sent).toEqual([mail.idempotencyKey]);
  });

  it("terminalizes an ambiguous SMTP failure without retrying the possibly delivered mail", async () => {
    const repository = new MemoryOutboxRepository();
    repository.queue.push(queuedMail(2));
    const mailer = new MemoryMailer();
    mailer.failure = new Error(`private smtp detail ${mail.link}`);
    const dispatcher = new EmailOutboxDispatcher({
      repository,
      mailer,
      encryptionKey: key,
      clock: { now: () => now },
      random: { uuidV7: () => "01987056-0000-7000-8000-000000000602" },
    });

    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    expect(repository.failed).toEqual([]);
    expect(repository.uncertain).toEqual([mail.idempotencyKey]);
    expect(JSON.stringify(repository.uncertain)).not.toContain(mail.link);
    expect(JSON.stringify(repository.uncertain)).not.toContain("private smtp detail");
  });

  it("never retries after SMTP succeeds when sent-state finalization fails", async () => {
    const repository = new MemoryOutboxRepository();
    repository.queue.push(queuedMail());
    repository.markSentFailure = new Error("private transient database detail");
    const mailer = new MemoryMailer();
    const dispatcher = new EmailOutboxDispatcher({
      repository,
      mailer,
      encryptionKey: key,
      clock: { now: () => now },
      random: { uuidV7: () => "01987056-0000-7000-8000-000000000602" },
    });

    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    expect(mailer.sent).toEqual([mail]);
    expect(repository.failed).toEqual([]);
    expect(repository.uncertain).toEqual([]);
  });

  it("rejects a valid encrypted payload moved to a different outbox row", async () => {
    const repository = new MemoryOutboxRepository();
    repository.queue.push({
      ...queuedMail(),
      id: "01987056-0000-7000-8000-000000000603",
    });
    const mailer = new MemoryMailer();
    const dispatcher = new EmailOutboxDispatcher({
      repository,
      mailer,
      encryptionKey: key,
      clock: { now: () => now },
      random: { uuidV7: () => "01987056-0000-7000-8000-000000000602" },
    });

    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    expect(mailer.sent).toEqual([]);
    expect(repository.failed).toEqual([expect.objectContaining({
      id: "01987056-0000-7000-8000-000000000603",
      errorCode: "delivery_failed",
    })]);
  });

  it("rechecks the lease boundary with a fresh clock after claim completes", async () => {
    const repository = new MemoryOutboxRepository();
    repository.queue.push(queuedMail());
    const times = [now, new Date(now.getTime() + 1_000), new Date(now.getTime() + 2_000)];
    const dispatcher = new EmailOutboxDispatcher({
      repository,
      mailer: new MemoryMailer(),
      encryptionKey: key,
      clock: { now: () => times.shift()! },
      random: { uuidV7: () => "01987056-0000-7000-8000-000000000602" },
    });

    await dispatcher.dispatchOnce();
    expect(repository.begunAt).toEqual([new Date("2026-08-03T12:00:01.000Z")]);
  });
});

describe("single-flight email outbox worker", () => {
  it("never overlaps dispatch ticks and drains the active dispatch before shutdown", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let dispatchCount = 0;
    let closeCount = 0;
    const worker = new EmailOutboxWorker({
      intervalMs: 5_000,
      dispatcher: {
        dispatchOnce: async () => {
          dispatchCount += 1;
          await gate;
          return 1;
        },
        close: async () => { closeCount += 1; },
      },
    });

    worker.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dispatchCount).toBe(1);
    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(closeCount).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dispatchCount).toBe(1);
    vi.useRealTimers();
  });
});

// Compile-time contract: registration repositories persist this shape atomically.
const _newOutboxShape: NewEmailOutbox = {
  id: mail.idempotencyKey,
  dedupeKey: Buffer.alloc(32),
  ...encryptVerificationMail(mail, key, Buffer.alloc(12, 3)),
  availableAt: now,
  createdAt: now,
};
void _newOutboxShape;
