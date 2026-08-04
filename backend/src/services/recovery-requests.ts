import { createHmac } from "node:crypto";
import type { BridgeClock, BridgeRandom } from "../bridge/types.js";
import { encryptTransactionalMail } from "../mail/outbox.js";
import type { ClaimedPasswordRecoveryRequest, RecoveryRepository } from "../repositories/recovery.js";
import { passwordResetTokenDigest } from "../security/account-keys.js";
import { decryptRecoveryIdentity } from "../security/recovery-identity.js";

const leaseLifetimeMs = 60_000;
const resetLifetimeMs = 30 * 60_000;
const retentionMs = 7 * 86_400_000;
const resetLink = "https://kingdomsofveloria.com/account/password/reset?token=";

interface PasswordRecoveryRequestDispatcherDependencies {
  readonly repository: RecoveryRepository;
  readonly identityEncryptionKey: Uint8Array;
  readonly resetDigestKey: Uint8Array;
  readonly outboxEncryptionKey: Uint8Array;
  readonly clock: BridgeClock;
  readonly random: BridgeRandom;
  readonly batchSize: number;
  readonly concurrency: number;
}

export class PasswordRecoveryRequestDispatcher {
  constructor(private readonly dependencies: PasswordRecoveryRequestDispatcherDependencies) {
    for (const key of [dependencies.identityEncryptionKey, dependencies.resetDigestKey,
      dependencies.outboxEncryptionKey]) {
      if (!(key instanceof Uint8Array) || key.byteLength !== 32) {
        throw new Error("recovery_request_worker_configuration_invalid");
      }
    }
    if (!Number.isSafeInteger(dependencies.batchSize)
      || dependencies.batchSize < 1 || dependencies.batchSize > 32
      || !Number.isSafeInteger(dependencies.concurrency)
      || dependencies.concurrency < 1 || dependencies.concurrency > 4
      || dependencies.concurrency > dependencies.batchSize) {
      throw new Error("recovery_request_worker_configuration_invalid");
    }
  }

  async dispatchOnce(): Promise<0 | 1> {
    return await this.drain(1, 1) as 0 | 1;
  }

  async dispatchBatch(): Promise<number> {
    return this.drain(this.dependencies.batchSize, this.dependencies.concurrency);
  }

  private async drain(batchSize: number, concurrency: number): Promise<number> {
    const startedAt = this.dependencies.clock.now();
    const claimed: ClaimedPasswordRecoveryRequest[] = [];
    for (let index = 0; index < batchSize; index += 1) {
      try {
        const leaseOwner = this.dependencies.random.uuidV7();
        const request = await this.dependencies.repository.claimPasswordRecoveryRequest(
          leaseOwner, startedAt, new Date(startedAt.getTime() + leaseLifetimeMs),
        );
        if (!request) break;
        claimed.push(request);
      } catch (error) {
        if (claimed.length === 0) throw error;
        break;
      }
    }
    let next = 0;
    const runners = Array.from({ length: Math.min(concurrency, claimed.length) }, async () => {
      while (next < claimed.length) {
        const request = claimed[next++]!;
        await this.process(request);
      }
    });
    await Promise.all(runners);
    try {
      await this.dependencies.repository.terminalizeExpiredPasswordRecoveryRequests(
        this.dependencies.clock.now(), 100,
      );
    } catch {
      // Expiry cleanup is best-effort and cannot starve live queue processing.
    }
    try {
      await this.dependencies.repository.deleteExpiredPasswordRecoveryRequests(
        new Date(this.dependencies.clock.now().getTime() - retentionMs), 100,
      );
    } catch {
      // Retention is best-effort and cannot starve live queue processing.
    }
    return claimed.length;
  }

  private async process(claimed: ClaimedPasswordRecoveryRequest): Promise<void> {
    try {
      const identity = decryptRecoveryIdentity(claimed, this.dependencies.identityEncryptionKey);
      const tokenBytes = Buffer.from(this.dependencies.random.bytes(32));
      if (tokenBytes.byteLength !== 32) throw new Error("recovery_request_random_invalid");
      const token = tokenBytes.toString("base64url");
      tokenBytes.fill(0);
      const digest = passwordResetTokenDigest(token, this.dependencies.resetDigestKey);
      const completedAt = this.dependencies.clock.now();
      try {
        await this.dependencies.repository.completePasswordRecoveryRequest(
          claimed.id, claimed.leaseOwner, identity, completedAt, (accountId, emailDisplay) => {
            const id = this.dependencies.random.uuidV7();
            return {
              id,
              tokenDigest: digest,
              expiresAt: new Date(completedAt.getTime() + resetLifetimeMs),
              createdAt: completedAt,
              outbox: {
                id,
                kind: "password_reset",
                accountId,
                dedupeKey: createHmac("sha256", this.dependencies.outboxEncryptionKey)
                  .update("veloria:email-outbox-dedupe:v1\0", "utf8")
                  .update("password_reset\0", "utf8").update(digest).digest(),
                ...encryptTransactionalMail("password_reset", {
                  to: emailDisplay,
                  link: `${resetLink}${token}`,
                  idempotencyKey: id,
                }, this.dependencies.outboxEncryptionKey, this.dependencies.random.bytes(12)),
                availableAt: completedAt,
                createdAt: completedAt,
              },
            };
          },
        );
      } finally {
        digest.fill(0);
      }
    } catch {
      const failedAt = this.dependencies.clock.now();
      const exponent = Math.min(Math.max(claimed.attemptCount - 1, 0), 8);
      await this.dependencies.repository.retryPasswordRecoveryRequest(
        claimed.id, claimed.leaseOwner, "processing_failed",
        new Date(failedAt.getTime() + 60_000 * (2 ** exponent)),
      );
    }
  }
}

interface PasswordRecoveryRequestRunner {
  dispatchBatch(): Promise<number>;
}

export class PasswordRecoveryRequestWorker {
  #active: Promise<void> = Promise.resolve();
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly dependencies: {
    readonly dispatcher: PasswordRecoveryRequestRunner;
    readonly intervalMs: number;
  }) {
    if (!Number.isSafeInteger(dependencies.intervalMs)
      || dependencies.intervalMs < 1_000 || dependencies.intervalMs > 60_000) {
      throw new Error("recovery_request_worker_configuration_invalid");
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
      await this.dependencies.dispatcher.dispatchBatch();
    } catch {
      // The next bounded tick retries durable work; adapter details stay private.
    } finally {
      if (this.#running) this.schedule();
    }
  }
}
