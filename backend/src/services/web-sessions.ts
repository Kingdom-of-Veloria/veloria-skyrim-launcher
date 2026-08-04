import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { BridgeClock, BridgeRandom } from "../bridge/types.js";
import type { SessionRepository } from "../repositories/sessions.js";
import type { AuthenticatedAccount, WebPublicAccount } from "./authenticate.js";
import type { ActiveWebSession } from "../repositories/sessions.js";

const csrfDomain = "veloria:web-session-csrf:v1\0";

export class WebSessionError extends Error {
  constructor(readonly code: "authentication_failed" | "authentication_required" | "csrf_invalid" | "session_unavailable") {
    super(code);
    this.name = "WebSessionError";
  }
}

export interface WebSessionView {
  account: WebPublicAccount;
  csrfToken: string;
}

function validCredential(value: string): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
}

function csrfFor(sessionToken: string, key: Uint8Array): string {
  return createHmac("sha256", key)
    .update(csrfDomain, "utf8")
    .update(sessionToken, "utf8")
    .digest("base64url");
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export class WebSessionService {
  readonly #csrfKey: Buffer;

  constructor(private readonly options: {
    sessions: SessionRepository;
    clock: BridgeClock;
    random: BridgeRandom;
    csrfKey: Uint8Array;
    sessionLifetimeSeconds: number;
  }) {
    if (
      !(options.csrfKey instanceof Uint8Array) ||
      options.csrfKey.byteLength !== 32 ||
      !Number.isSafeInteger(options.sessionLifetimeSeconds) ||
      options.sessionLifetimeSeconds < 300 ||
      options.sessionLifetimeSeconds > 86_400
    ) {
      throw new WebSessionError("session_unavailable");
    }
    this.#csrfKey = Buffer.from(options.csrfKey);
  }

  async issue(authenticated: AuthenticatedAccount): Promise<{ sessionToken: string; view: WebSessionView }> {
    const now = this.options.clock.now();
    const sessionToken = Buffer.from(this.options.random.bytes(32)).toString("base64url");
    const csrfToken = csrfFor(sessionToken, this.#csrfKey);
    const expiresAt = new Date(now.getTime() + this.options.sessionLifetimeSeconds * 1_000);
    try {
      const created = await this.options.sessions.createWebSession({
        id: this.options.random.uuidV7(),
        accountId: authenticated.accountId,
        expectedAuthVersion: authenticated.authVersion,
        sessionToken,
        csrfToken,
        expiresAt,
        createdAt: now,
      });
      if (created === null) throw new WebSessionError("authentication_failed");
      return { sessionToken, view: { account: authenticated.account, csrfToken } };
    } catch (error) {
      if (error instanceof WebSessionError) throw error;
      throw new WebSessionError("session_unavailable");
    }
  }

  async get(sessionToken: string): Promise<WebSessionView> {
    if (!validCredential(sessionToken)) throw new WebSessionError("authentication_required");
    try {
      const session = await this.options.sessions.findWebSession(sessionToken, this.options.clock.now());
      if (!session) throw new WebSessionError("authentication_required");
      const csrfToken = csrfFor(sessionToken, this.#csrfKey);
      const expectedDigest = digest(csrfToken);
      if (
        session.csrfDigest.byteLength !== expectedDigest.byteLength ||
        !timingSafeEqual(Buffer.from(session.csrfDigest), expectedDigest)
      ) {
        throw new WebSessionError("authentication_required");
      }
      return {
        account: {
          email: session.account.emailDisplay,
          characterName: session.account.characterNameDisplay,
          emailVerified: session.account.emailVerifiedAt !== null,
          gameReady: session.account.gameReady,
        },
        csrfToken,
      };
    } catch (error) {
      if (error instanceof WebSessionError) throw error;
      throw new WebSessionError("session_unavailable");
    }
  }

  async revoke(sessionToken: string, csrfToken: string): Promise<void> {
    if (!validCredential(sessionToken) || !validCredential(csrfToken)) {
      throw new WebSessionError("csrf_invalid");
    }
    const expected = Buffer.from(csrfFor(sessionToken, this.#csrfKey), "utf8");
    const supplied = Buffer.from(csrfToken, "utf8");
    if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) {
      throw new WebSessionError("csrf_invalid");
    }
    try {
      await this.options.sessions.revokeWebSession(sessionToken, this.options.clock.now());
    } catch {
      throw new WebSessionError("session_unavailable");
    }
  }

  async authorizeMutation(sessionToken: string, csrfToken: string): Promise<ActiveWebSession> {
    if (!validCredential(sessionToken)) throw new WebSessionError("authentication_required");
    if (!validCredential(csrfToken)) throw new WebSessionError("csrf_invalid");
    const expected = Buffer.from(csrfFor(sessionToken, this.#csrfKey), "utf8");
    const supplied = Buffer.from(csrfToken, "utf8");
    if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) {
      throw new WebSessionError("csrf_invalid");
    }
    try {
      const session = await this.options.sessions.findWebSession(sessionToken, this.options.clock.now());
      if (!session) throw new WebSessionError("authentication_required");
      return session;
    } catch (error) {
      if (error instanceof WebSessionError) throw error;
      throw new WebSessionError("session_unavailable");
    }
  }
}
