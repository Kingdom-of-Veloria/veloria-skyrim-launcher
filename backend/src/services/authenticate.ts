import type { BridgeRandom } from "../bridge/types.js";
import { normalizeCharacterName } from "../identity/normalize-character.js";
import { normalizeEmail } from "../identity/normalize-email.js";
import type {
  AccountRepository,
  AccountWithPassword,
  NormalizedIdentity,
  WhitelistState,
} from "../repositories/accounts.js";
import type { PasswordService } from "../security/passwords.js";

export interface WebPublicAccount {
  email: string;
  characterName: string;
  emailVerified: boolean;
  gameReady: boolean;
}

export interface AuthenticatedAccount {
  accountId: string;
  authVersion: bigint;
  whitelistState: WhitelistState;
  account: WebPublicAccount;
}

export type Authenticate = (identity: string, password: string) => Promise<AuthenticatedAccount>;

export class AuthenticationError extends Error {
  constructor(readonly code: "authentication_failed" | "authentication_unavailable" | "request_invalid") {
    super(code);
    this.name = "AuthenticationError";
  }
}

function normalizedIdentity(identity: string): NormalizedIdentity {
  if (typeof identity !== "string") throw new AuthenticationError("authentication_failed");
  if (identity.includes("@")) {
    const email = normalizeEmail(identity);
    return { kind: "email", value: Buffer.from(email.normalized).toString("utf8") };
  }
  const characterName = normalizeCharacterName(identity);
  return {
    kind: "character_name",
    value: Buffer.from(characterName.normalized).toString("utf8"),
  };
}

function safeAccount(account: AccountWithPassword): WebPublicAccount {
  return Object.freeze({
    email: account.emailDisplay,
    characterName: account.characterNameDisplay,
    emailVerified: account.emailVerifiedAt !== null,
    gameReady: account.gameReady,
  });
}

export async function createAuthenticate(options: {
  accounts: AccountRepository;
  passwordService: PasswordService;
  random: BridgeRandom;
}): Promise<Authenticate> {
  let dummyPassword = Buffer.from(options.random.bytes(32)).toString("base64url");
  let dummyHash: string;
  try {
    dummyHash = await options.passwordService.hash(dummyPassword);
  } catch {
    throw new AuthenticationError("authentication_unavailable");
  } finally {
    dummyPassword = "";
  }

  return async (identity, password) => {
    let account: AccountWithPassword | null = null;
    try {
      if (
        typeof password !== "string" ||
        Buffer.byteLength(password, "utf8") > 1_024 ||
        /[\p{Cc}\p{Cs}]/u.test(password)
      ) {
        throw new AuthenticationError("request_invalid");
      }
      let normalized: NormalizedIdentity | undefined;
      try {
        normalized = normalizedIdentity(identity);
      } catch {
        // Invalid identities take the same password-verification path as missing identities.
      }
      account = normalized ? await options.accounts.findForLogin(normalized) : null;
      const verified = await options.passwordService.verify(
        account?.passwordHash ?? dummyHash,
        password,
      );
      if (
        !account ||
        !verified ||
        account.state !== "active" ||
        account.emailVerifiedAt === null
      ) {
        throw new AuthenticationError("authentication_failed");
      }
      return {
        accountId: account.id,
        authVersion: account.authVersion,
        whitelistState: account.whitelistState,
        account: safeAccount(account),
      };
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      throw new AuthenticationError("authentication_unavailable");
    }
  };
}
