import { describe, expect, it } from "vitest";
import type {
  ClaimedPasswordRecoveryRequest, PasswordRecoveryRequestIssue,
} from "../src/repositories/recovery.js";
import { encryptRecoveryIdentity } from "../src/security/recovery-identity.js";
import { PasswordRecoveryRequestDispatcher } from "../src/services/recovery-requests.js";
import { keys, now } from "./helpers/recovery.js";

class MemoryRecoveryQueue {
  requests: ClaimedPasswordRecoveryRequest[] = [];
  issues: PasswordRecoveryRequestIssue[] = [];
  failures: Array<{ code: string; retryAt: Date }> = [];
  cleanupCalls: Array<{ before: Date; limit: number }> = [];
  expiryCleanupCalls: Array<{ now: Date; limit: number }> = [];
  privateFailure?: Error;
  cleanupFailure?: Error;
  completionGate?: Promise<void>;
  active = 0;
  maxActive = 0;
  onConcurrency?: () => void;

  async claimPasswordRecoveryRequest(owner: string) {
    const request = this.requests.shift();
    if (!request) return null;
    return { ...structuredClone(request), leaseOwner: owner };
  }
  async completePasswordRecoveryRequest(
    _id: string, _owner: string, identity: { kind: string; value: string }, _at: Date,
    create: (accountId: string, email: string) => PasswordRecoveryRequestIssue,
  ) {
    if (this.privateFailure) { const failure = this.privateFailure; this.privateFailure = undefined; throw failure; }
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    if (this.active === 2) this.onConcurrency?.();
    try {
      await this.completionGate;
      if (identity.value === "player@example.com") this.issues.push(create("01987056-0000-7000-8000-000000000701", "Player@example.com"));
      return "completed" as const;
    } finally {
      this.active -= 1;
    }
  }
  async retryPasswordRecoveryRequest(_id: string, _owner: string, code: string, retryAt: Date) {
    this.failures.push({ code, retryAt });
  }
  async deleteExpiredPasswordRecoveryRequests(before: Date, limit: number) {
    if (this.cleanupFailure) throw this.cleanupFailure;
    this.cleanupCalls.push({ before, limit });
    return 0;
  }
  async terminalizeExpiredPasswordRecoveryRequests(now: Date, limit: number) {
    if (this.cleanupFailure) throw this.cleanupFailure;
    this.expiryCleanupCalls.push({ now, limit });
    return 0;
  }
}

function dispatcher(repository: MemoryRecoveryQueue, batchSize = 4, concurrency = 2) {
  let uuid = 880;
  return new PasswordRecoveryRequestDispatcher({
    repository: repository as never,
    identityEncryptionKey: keys.recoveryRequestEncryptionKey,
    resetDigestKey: keys.passwordResetDigestKey,
    outboxEncryptionKey: keys.outboxEncryptionKey,
    clock: { now: () => now },
    random: {
      bytes: (length) => Buffer.alloc(length, length),
      uuidV7: () => `01987056-0000-7000-8000-${String(++uuid).padStart(12, "0")}`,
    },
    batchSize,
    concurrency,
  });
}

describe("password recovery request worker", () => {
  it("decrypts one leased identity and atomically creates an eligible reset issue", async () => {
    const repository = new MemoryRecoveryQueue();
    repository.requests = [{
      id: "01987056-0000-7000-8000-000000000879", leaseOwner: "unused", attemptCount: 1,
      expiresAt: new Date(now.getTime() + 900_000),
      ...encryptRecoveryIdentity({ kind: "email", value: "player@example.com" },
        keys.recoveryRequestEncryptionKey, Buffer.alloc(12, 7)),
    }];
    await expect(dispatcher(repository).dispatchBatch()).resolves.toBe(1);
    expect(repository.issues).toHaveLength(1);
    expect(repository.requests).toHaveLength(0);
    expect(repository.cleanupCalls).toEqual([{ before: new Date(now.getTime() - 7 * 86_400_000), limit: 100 }]);
    expect(repository.expiryCleanupCalls).toEqual([{ now, limit: 100 }]);
    expect(JSON.stringify(repository.issues)).not.toContain("player@example.com");
  });

  it("retries a private repository failure with a sanitized bounded backoff", async () => {
    const repository = new MemoryRecoveryQueue();
    repository.privateFailure = new Error("mysql://private-user:private-password@private-host/recovery");
    repository.requests = [{
      id: "01987056-0000-7000-8000-000000000878", leaseOwner: "unused", attemptCount: 2,
      expiresAt: new Date(now.getTime() + 900_000),
      ...encryptRecoveryIdentity({ kind: "email", value: "unknown@example.com" },
        keys.recoveryRequestEncryptionKey, Buffer.alloc(12, 8)),
    }];
    await expect(dispatcher(repository).dispatchBatch()).resolves.toBe(1);
    expect(repository.failures).toEqual([{
      code: "processing_failed", retryAt: new Date(now.getTime() + 120_000),
    }]);
    expect(JSON.stringify(repository.failures)).not.toContain("private-password");
  });

  it("dispatches live work even when terminal retention cleanup fails", async () => {
    const repository = new MemoryRecoveryQueue();
    repository.cleanupFailure = new Error("private cleanup database detail");
    repository.requests = [{
      id: "01987056-0000-7000-8000-000000000877", leaseOwner: "unused", attemptCount: 1,
      expiresAt: new Date(now.getTime() + 900_000),
      ...encryptRecoveryIdentity({ kind: "email", value: "player@example.com" },
        keys.recoveryRequestEncryptionKey, Buffer.alloc(12, 9)),
    }];
    await expect(dispatcher(repository).dispatchBatch()).resolves.toBe(1);
    expect(repository.issues).toHaveLength(1);
  });

  it("drains only the configured batch with conservative bounded concurrency", async () => {
    const repository = new MemoryRecoveryQueue();
    repository.requests = Array.from({ length: 6 }, (_, index) => ({
      id: `01987056-0000-7000-8000-${String(900 + index).padStart(12, "0")}`,
      leaseOwner: "unused", attemptCount: 1, expiresAt: new Date(now.getTime() + 900_000),
      ...encryptRecoveryIdentity({ kind: "email", value: `unknown-${index}@example.com` },
        keys.recoveryRequestEncryptionKey, Buffer.alloc(12, 20 + index)),
    }));
    let release!: () => void;
    repository.completionGate = new Promise<void>((resolve) => { release = resolve; });
    const concurrencyReached = new Promise<void>((resolve) => { repository.onConcurrency = resolve; });
    const first = dispatcher(repository, 4, 2).dispatchBatch();
    await concurrencyReached;
    expect(repository.maxActive).toBe(2);
    release();
    await expect(first).resolves.toBe(4);
    expect(repository.requests).toHaveLength(2);
    await expect(dispatcher(repository, 4, 2).dispatchBatch()).resolves.toBe(2);
    expect(repository.requests).toHaveLength(0);
  });
});
