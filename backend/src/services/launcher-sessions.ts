import { createHmac } from "node:crypto";
import type { BridgeClock, BridgeRandom } from "../bridge/types.js";
import type { WhitelistState } from "../repositories/accounts.js";
import type { SessionRepository } from "../repositories/sessions.js";
import type { AuthenticatedAccount } from "./authenticate.js";

const accessDomain = "veloria:launcher-access:v1\0";
const refreshDomain = "veloria:launcher-refresh:v1\0";

export interface LauncherAccountView {
  username: string;
  role: "player";
  whitelisted: boolean;
  approvedCharacter: boolean;
}

export interface LauncherSessionView {
  accessToken: string;
  accessExpiresIn: number;
  refreshToken: string;
  refreshExpiresIn: number;
  account: LauncherAccountView;
}

export class LauncherSessionError extends Error {
  constructor(readonly code: "authentication_failed" | "session_unavailable") {
    super(code);
    this.name = "LauncherSessionError";
  }
}

function credential(random: BridgeRandom): string {
  const bytes = random.bytes(32);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) {
    throw new LauncherSessionError("session_unavailable");
  }
  return Buffer.from(bytes).toString("base64url");
}

function digest(value: string, key: Uint8Array, domain: string): Buffer {
  return createHmac("sha256", key).update(domain, "utf8").update(value, "utf8").digest();
}

function validCredential(value: string): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
}

function safeAccount(account: {
  characterName: string;
  gameReady: boolean;
  whitelistState: WhitelistState;
}): LauncherAccountView {
  return Object.freeze({
    username: account.characterName,
    role: "player",
    whitelisted: account.whitelistState === "approved",
    approvedCharacter: account.gameReady,
  });
}

export class LauncherSessionService {
  readonly #accessKey: Buffer;
  readonly #refreshKey: Buffer;

  constructor(private readonly options: {
    sessions: SessionRepository;
    clock: BridgeClock;
    random: BridgeRandom;
    accessDigestKey: Uint8Array;
    refreshDigestKey: Uint8Array;
    accessLifetimeSeconds: number;
    refreshLifetimeSeconds: number;
  }) {
    if (
      !(options.accessDigestKey instanceof Uint8Array) || options.accessDigestKey.byteLength !== 32 ||
      !(options.refreshDigestKey instanceof Uint8Array) || options.refreshDigestKey.byteLength !== 32 ||
      !Number.isSafeInteger(options.accessLifetimeSeconds) || options.accessLifetimeSeconds < 1 ||
      options.accessLifetimeSeconds > 900 ||
      !Number.isSafeInteger(options.refreshLifetimeSeconds) || options.refreshLifetimeSeconds < 1 ||
      options.refreshLifetimeSeconds > 2_592_000
    ) throw new LauncherSessionError("session_unavailable");
    this.#accessKey = Buffer.from(options.accessDigestKey);
    this.#refreshKey = Buffer.from(options.refreshDigestKey);
  }

  async issue(authenticated: AuthenticatedAccount): Promise<LauncherSessionView> {
    const now = this.options.clock.now();
    const accessToken = credential(this.options.random);
    const refreshToken = credential(this.options.random);
    if (accessToken === refreshToken) throw new LauncherSessionError("session_unavailable");
    const accessExpiresAt = new Date(now.getTime() + this.options.accessLifetimeSeconds * 1_000);
    const expiresAt = new Date(now.getTime() + this.options.refreshLifetimeSeconds * 1_000);
    try {
      const created = await this.options.sessions.createLauncherSession({
        id: this.options.random.uuidV7(),
        familyId: this.options.random.uuidV7(),
        accountId: authenticated.accountId,
        expectedAuthVersion: authenticated.authVersion,
        refreshDigest: digest(refreshToken, this.#refreshKey, refreshDomain),
        accessDigest: digest(accessToken, this.#accessKey, accessDomain),
        expiresAt,
        accessExpiresAt,
        createdAt: now,
      });
      if (!created) throw new LauncherSessionError("authentication_failed");
      return this.view(accessToken, refreshToken, {
        ...authenticated.account,
        whitelistState: authenticated.whitelistState,
      });
    } catch (error) {
      if (error instanceof LauncherSessionError) throw error;
      throw new LauncherSessionError("session_unavailable");
    }
  }

  async rotate(refreshToken: string): Promise<LauncherSessionView> {
    if (!validCredential(refreshToken)) throw new LauncherSessionError("authentication_failed");
    const now = this.options.clock.now();
    const accessToken = credential(this.options.random);
    const replacementRefreshToken = credential(this.options.random);
    if (accessToken === replacementRefreshToken || replacementRefreshToken === refreshToken) {
      throw new LauncherSessionError("session_unavailable");
    }
    try {
      const result = await this.options.sessions.rotateRefresh({
        refreshDigest: digest(refreshToken, this.#refreshKey, refreshDomain),
        replacement: {
          id: this.options.random.uuidV7(),
          refreshDigest: digest(replacementRefreshToken, this.#refreshKey, refreshDomain),
          accessDigest: digest(accessToken, this.#accessKey, accessDomain),
          expiresAt: new Date(now.getTime() + this.options.refreshLifetimeSeconds * 1_000),
          accessExpiresAt: new Date(now.getTime() + this.options.accessLifetimeSeconds * 1_000),
        },
        now,
      });
      if (result === "invalid" || result === "replay") {
        throw new LauncherSessionError("authentication_failed");
      }
      return this.view(accessToken, replacementRefreshToken, {
        characterName: result.account.characterNameDisplay,
        gameReady: result.account.gameReady,
        whitelistState: result.account.whitelistState,
      });
    } catch (error) {
      if (error instanceof LauncherSessionError) throw error;
      throw new LauncherSessionError("session_unavailable");
    }
  }

  async revoke(refreshToken: string): Promise<void> {
    if (!validCredential(refreshToken)) return;
    try {
      await this.options.sessions.revokeRefreshFamily(
        digest(refreshToken, this.#refreshKey, refreshDomain),
        this.options.clock.now(),
      );
    } catch {
      throw new LauncherSessionError("session_unavailable");
    }
  }

  private view(accessToken: string, refreshToken: string, account: {
    characterName: string;
    gameReady: boolean;
    whitelistState: WhitelistState;
  }): LauncherSessionView {
    const publicAccount = safeAccount(account);
    return {
      accessToken,
      accessExpiresIn: this.options.accessLifetimeSeconds,
      refreshToken,
      refreshExpiresIn: this.options.refreshLifetimeSeconds,
      account: publicAccount,
    };
  }
}
