import { createHash } from "node:crypto";
import type { DbTransaction } from "../../src/db/transaction.js";
import type {
  AccountRepository, AccountWithPassword, NewAccount, NormalizedIdentity, PublicAccount,
} from "../../src/repositories/accounts.js";
import type {
  ClaimedPasswordRecoveryRequest, EmailChangeIssue, NewPasswordRecoveryRequest,
  PasswordResetIssue, PendingEmailChange, RecoveryAudit, RecoveryRepository,
} from "../../src/repositories/recovery.js";
import type { SessionRepository } from "../../src/repositories/sessions.js";
import type { PasswordService } from "../../src/security/passwords.js";
import type { RegistrationRateLimitInput, RegistrationRateLimiter } from "../../src/services/registration.js";
import type { BreachedPasswordClient, BreachedPasswordRequest } from "../../src/security/breached-passwords.js";
import { buildApp } from "../../src/app.js";
import { deriveAccountSecurityKeys } from "../../src/security/account-keys.js";
import { PasswordRecoveryRequestDispatcher } from "../../src/services/recovery-requests.js";
import type { RecoveryAdmissionController } from "../../src/services/recovery-admission.js";

export const now = new Date("2026-08-03T12:00:00.000Z");
export const origin = "https://kingdomsofveloria.com";
export const currentPassword = "correct horse citadel 47";
export const newPassword = "new correct horse citadel 82";
export const accountId = "01987056-0000-7000-8000-000000000701";
export const keys = deriveAccountSecurityKeys("synthetic-token-pepper-that-is-at-least-thirty-two-bytes");

export function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function testAccount(overrides: Partial<AccountWithPassword> = {}): AccountWithPassword {
  return {
    id: accountId, emailDisplay: "Player@example.com", characterNameDisplay: "Elara Snow",
    emailVerifiedAt: now, state: "active", gameReady: true, version: 1n, authVersion: 1n,
    passwordHash: "$argon2id$synthetic-current", createdAt: now, updatedAt: now, ...overrides,
  };
}

export class TestAccounts implements AccountRepository {
  constructor(readonly value = testAccount()) {}
  async findForLogin(identity: NormalizedIdentity) {
    const match = (identity.kind === "email" && identity.value === this.value.emailDisplay.toLowerCase())
      || (identity.kind === "character_name" && identity.value === "elara snow");
    return match ? structuredClone(this.value) : null;
  }
  async create(_input: NewAccount, _tx: DbTransaction): Promise<PublicAccount> { throw new Error("unused"); }
  async markEmailVerified(): Promise<boolean> { return false; }
  async updatePasswordAndRevoke(): Promise<void> {}
}

export class TestSessions implements SessionRepository {
  readonly web = new Map<string, { account: AccountWithPassword; csrfDigest: Buffer; revoked: boolean }>();
  revokeAllCount = 0;
  constructor(readonly account: AccountWithPassword) {}
  async createWebSession(input: Parameters<SessionRepository["createWebSession"]>[0]) {
    this.web.set(input.sessionToken, { account: structuredClone(this.account), csrfDigest: digest(input.csrfToken), revoked: false });
    return input.sessionToken;
  }
  async findWebSession(token: string) {
    const row = this.web.get(token);
    if (!row || row.revoked) return null;
    return { accountId: row.account.id, account: structuredClone(row.account), csrfDigest: row.csrfDigest, expiresAt: new Date(now.getTime() + 60_000) };
  }
  async revokeWebSession(token: string) { const row = this.web.get(token); if (row) row.revoked = true; }
  async createLauncherSession(): Promise<boolean> { return true; }
  async rotateRefresh(): Promise<"invalid"> { return "invalid"; }
  async revokeRefreshFamily(): Promise<void> {}
  async revokeAllForAccount(): Promise<void> { this.revokeAllCount += 1; }
}

export class TestRecoveryRepository implements RecoveryRepository {
  requestEnqueues: NewPasswordRecoveryRequest[] = [];
  readonly #requestLeases = new Map<string, string>();
  resetIssues: PasswordResetIssue[] = [];
  emailIssues: EmailChangeIssue[] = [];
  resetPasswordHash?: string;
  resetAudit?: RecoveryAudit;
  emailAudit?: RecoveryAudit;
  emailDisplay = "Player@example.com";
  authVersion = 1n;
  globallyRevoked = false;
  collide = false;
  enqueueFailure?: Error;

  async enqueuePasswordRecoveryRequest(request: NewPasswordRecoveryRequest, capacity: number) {
    if (this.enqueueFailure) throw this.enqueueFailure;
    if (this.requestEnqueues.length >= capacity) return "full" as const;
    this.requestEnqueues.push(structuredClone(request));
    return "queued" as const;
  }
  async claimPasswordRecoveryRequest(owner: string): Promise<ClaimedPasswordRecoveryRequest | null> {
    const request = this.requestEnqueues.find((value) => !this.#requestLeases.has(value.id));
    if (!request) return null;
    this.#requestLeases.set(request.id, owner);
    return { ...structuredClone(request), leaseOwner: owner, attemptCount: 1 };
  }
  async completePasswordRecoveryRequest(id: string, owner: string, identity: NormalizedIdentity, at: Date,
    create: (accountId: string, emailDisplay: string) => PasswordResetIssue) {
    if (this.#requestLeases.get(id) !== owner) return "stale" as const;
    const request = this.requestEnqueues.find((value) => value.id === id);
    if (!request || request.expiresAt <= at) return "expired" as const;
    await this.replacePasswordReset(identity, create);
    this.requestEnqueues = this.requestEnqueues.filter((value) => value.id !== id);
    this.#requestLeases.delete(id);
    return "completed" as const;
  }
  async retryPasswordRecoveryRequest(id: string, owner: string) {
    if (this.#requestLeases.get(id) === owner) this.#requestLeases.delete(id);
  }
  async terminalizeExpiredPasswordRecoveryRequests(at: Date, limit: number) {
    const expired = this.requestEnqueues.filter((request) => request.expiresAt <= at).slice(0, limit);
    const ids = new Set(expired.map((request) => request.id));
    this.requestEnqueues = this.requestEnqueues.filter((request) => !ids.has(request.id));
    return expired.length;
  }
  async deleteExpiredPasswordRecoveryRequests() { return 0; }

  async replacePasswordReset(identity: NormalizedIdentity, create: (id: string, email: string) => PasswordResetIssue) {
    if ((identity.kind === "email" && identity.value !== "player@example.com")
      || (identity.kind === "character_name" && identity.value !== "elara snow")) return "ineligible" as const;
    this.resetIssues.forEach((issue) => { (issue as PasswordResetIssue & { consumed?: boolean }).consumed = true; });
    this.resetIssues.push(structuredClone(create(accountId, this.emailDisplay)));
    return "queued" as const;
  }
  async consumePasswordReset(candidate: Uint8Array, hash: string, at: Date, audit: RecoveryAudit) {
    const current = this.resetIssues.filter((issue) => !(issue as PasswordResetIssue & { consumed?: boolean }).consumed);
    const issue = current.find((value) => Buffer.from(value.tokenDigest).equals(Buffer.from(candidate)));
    if (!issue || current.length !== 1 || issue.expiresAt.getTime() <= at.getTime()) return false;
    (issue as PasswordResetIssue & { consumed?: boolean }).consumed = true;
    this.resetPasswordHash = hash; this.resetAudit = structuredClone(audit);
    this.authVersion += 1n; this.globallyRevoked = true;
    return true;
  }
  async issueEmailChange(issue: EmailChangeIssue) {
    if (this.collide) return "email_unavailable" as const;
    this.emailIssues.forEach((value) => { (value as EmailChangeIssue & { consumed?: boolean }).consumed = true; });
    this.emailIssues.push(structuredClone(issue));
    return "queued" as const;
  }
  async findPendingEmailChange(candidate: Uint8Array, at: Date): Promise<PendingEmailChange | null> {
    const issue = this.emailIssues.find((value) => !(value as EmailChangeIssue & { consumed?: boolean }).consumed
      && Buffer.from(value.tokenDigest).equals(Buffer.from(candidate)) && value.expiresAt > at);
    return issue ? { accountId: issue.accountId, ...structuredClone(issue.encryptedEmail) } : null;
  }
  async consumeEmailChange(id: string, _sessionToken: string, candidate: Uint8Array, display: string, _normalized: string, _at: Date, audit: RecoveryAudit) {
    if (this.collide) return "email_unavailable" as const;
    const issue = this.emailIssues.find((value) => !(value as EmailChangeIssue & { consumed?: boolean }).consumed
      && value.accountId === id && Buffer.from(value.tokenDigest).equals(Buffer.from(candidate)));
    if (!issue) return "invalid" as const;
    this.emailIssues.forEach((value) => { (value as EmailChangeIssue & { consumed?: boolean }).consumed = true; });
    this.resetIssues.forEach((value) => { (value as PasswordResetIssue & { consumed?: boolean }).consumed = true; });
    this.emailDisplay = display; this.emailAudit = structuredClone(audit);
    this.authVersion += 1n; this.globallyRevoked = true;
    return "changed" as const;
  }
}

export class TestLimiter implements RegistrationRateLimiter {
  readonly inputs: RegistrationRateLimitInput[] = [];
  async consume(input: RegistrationRateLimitInput) { this.inputs.push(structuredClone(input)); return "allowed" as const; }
}

export class TestRecoveryAdmission implements RecoveryAdmissionController {
  result: "allowed" | "limited" = "allowed";
  failure?: Error;
  calls = 0;
  async admit() {
    this.calls += 1;
    if (this.failure) throw this.failure;
    return this.result;
  }
}

export const passwords: PasswordService = {
  validate(value) { if ([...value].length < 12) throw new Error("password_invalid"); },
  hash: async (value) => `$argon2id$synthetic-${Buffer.byteLength(value)}`,
  verify: async (hash, value) => hash === "$argon2id$synthetic-current" && value === currentPassword,
  needsRehash: () => false,
};

async function* responseBody(value: string) { yield Buffer.from(value); }
export function safeBreachClient(): BreachedPasswordClient {
  return { endpoint: "https://breaches.example.test/range", request: async (request: BreachedPasswordRequest) => ({
    statusCode: 200, contentType: "text/plain", url: request.url, body: responseBody(`${"A".repeat(35)}:0\n`),
  }) };
}

export async function recoveryApp(options: {
  repository?: TestRecoveryRepository;
  breach?: BreachedPasswordClient;
  randomFailure?: "bytes" | "nonce" | "uuid";
  admission?: TestRecoveryAdmission;
} = {}) {
  const repository = options.repository ?? new TestRecoveryRepository();
  const account = testAccount();
  const accounts = new TestAccounts(account);
  const sessions = new TestSessions(account);
  const limiter = new TestLimiter();
  const admission = options.admission ?? new TestRecoveryAdmission();
  let byte = 20; let uuid = 700;
  let randomFailureArmed = false;
  const random = {
    bytes(length: number) {
      if (randomFailureArmed && options.randomFailure === "bytes") throw new Error("private random provider detail");
      byte += 1;
      return Buffer.alloc(randomFailureArmed && options.randomFailure === "nonce" && length === 12 ? 11 : length, byte);
    },
    uuidV7() {
      if (randomFailureArmed && options.randomFailure === "uuid") throw new Error("private UUID provider detail");
      uuid += 1;
      return `01987056-0000-7000-8000-${String(uuid).padStart(12, "0")}`;
    },
  };
  const app = await buildApp({
    mode: "test", passwordService: passwords,
    dependencies: { clock: { now: () => now }, random },
    webAuth: { accounts, sessions, csrfKey: keys.webSessionCsrfKey, websiteOrigins: [origin], sessionLifetimeSeconds: 3600 },
    recoveryApi: {
      repository, accounts, breachedPasswordClient: options.breach ?? safeBreachClient(), rateLimiter: limiter,
      admission, requestLifetimeSeconds: 900, queueCapacity: 100,
      globalAdmissionLimit: 200, globalAdmissionWindowSeconds: 60,
      requestBatchSize: 4, requestConcurrency: 2,
      resetDigestKey: keys.passwordResetDigestKey, emailChangeDigestKey: keys.emailChangeDigestKey,
      emailChangeEncryptionKey: keys.emailChangeEncryptionKey,
      recoveryRequestEncryptionKey: keys.recoveryRequestEncryptionKey,
      outboxEncryptionKey: keys.outboxEncryptionKey,
      rateLimitKey: keys.rateLimitKey,
    },
  });
  const requestDispatcher = new PasswordRecoveryRequestDispatcher({ repository,
    identityEncryptionKey: keys.recoveryRequestEncryptionKey, resetDigestKey: keys.passwordResetDigestKey,
    outboxEncryptionKey: keys.outboxEncryptionKey, clock: { now: () => now }, random,
    batchSize: 4, concurrency: 2 });
  return { app, repository, accounts, sessions, limiter, admission, requestDispatcher,
    armRandomFailure() { randomFailureArmed = true; } };
}

export async function login(app: Awaited<ReturnType<typeof buildApp>>) {
  const response = await app.inject({ method: "POST", url: "/auth/web/login", headers: { origin },
    payload: { identity: "player@example.com", password: currentPassword } });
  return { cookie: response.headers["set-cookie"]!.split(";")[0]!, csrf: response.json().csrfToken as string };
}
