import { describe, expect, it } from "vitest";
import type {
  ClaimedPasswordRecoveryRequest, PasswordRecoveryRequestIssue,
} from "../src/repositories/recovery.js";
import { encryptRecoveryIdentity } from "../src/security/recovery-identity.js";
import { PasswordRecoveryRequestDispatcher } from "../src/services/recovery-requests.js";
import { keys, now } from "./helpers/recovery.js";

class MemoryRecoveryQueue {
  request: ClaimedPasswordRecoveryRequest | null = null;
  issues: PasswordRecoveryRequestIssue[] = [];
  failures: Array<{ code: string; retryAt: Date }> = [];
  cleanupCalls: Array<{ before: Date; limit: number }> = [];
  privateFailure?: Error;

  async claimPasswordRecoveryRequest(owner: string) {
    if (!this.request) return null;
    return { ...structuredClone(this.request), leaseOwner: owner };
  }
  async completePasswordRecoveryRequest(
    _id: string, _owner: string, identity: { kind: string; value: string }, _at: Date,
    create: (accountId: string, email: string) => PasswordRecoveryRequestIssue,
  ) {
    if (this.privateFailure) { const failure = this.privateFailure; this.privateFailure = undefined; throw failure; }
    if (identity.value === "player@example.com") this.issues.push(create("01987056-0000-7000-8000-000000000701", "Player@example.com"));
    this.request = null;
    return "completed" as const;
  }
  async retryPasswordRecoveryRequest(_id: string, _owner: string, code: string, retryAt: Date) {
    this.failures.push({ code, retryAt });
  }
  async deleteExpiredPasswordRecoveryRequests(before: Date, limit: number) {
    this.cleanupCalls.push({ before, limit });
    return 0;
  }
}

function dispatcher(repository: MemoryRecoveryQueue) {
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
  });
}

describe("password recovery request worker", () => {
  it("decrypts one leased identity and atomically creates an eligible reset issue", async () => {
    const repository = new MemoryRecoveryQueue();
    repository.request = {
      id: "01987056-0000-7000-8000-000000000879", leaseOwner: "unused", attemptCount: 1,
      ...encryptRecoveryIdentity({ kind: "email", value: "player@example.com" },
        keys.recoveryRequestEncryptionKey, Buffer.alloc(12, 7)),
    };
    await expect(dispatcher(repository).dispatchOnce()).resolves.toBe(1);
    expect(repository.issues).toHaveLength(1);
    expect(repository.request).toBeNull();
    expect(repository.cleanupCalls).toEqual([{ before: new Date(now.getTime() - 7 * 86_400_000), limit: 100 }]);
    expect(JSON.stringify(repository.issues)).not.toContain("player@example.com");
  });

  it("retries a private repository failure with a sanitized bounded backoff", async () => {
    const repository = new MemoryRecoveryQueue();
    repository.privateFailure = new Error("mysql://private-user:private-password@private-host/recovery");
    repository.request = {
      id: "01987056-0000-7000-8000-000000000878", leaseOwner: "unused", attemptCount: 2,
      ...encryptRecoveryIdentity({ kind: "email", value: "unknown@example.com" },
        keys.recoveryRequestEncryptionKey, Buffer.alloc(12, 8)),
    };
    await expect(dispatcher(repository).dispatchOnce()).resolves.toBe(1);
    expect(repository.failures).toEqual([{
      code: "processing_failed", retryAt: new Date(now.getTime() + 120_000),
    }]);
    expect(JSON.stringify(repository.failures)).not.toContain("private-password");
  });
});
