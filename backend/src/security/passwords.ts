import argon2 from "argon2";

const minimumCharacters = 12;
const maximumUtf8Bytes = 1_024;
const forbiddenPasswordCodePoints = /[\p{Cc}\p{Cs}]/u;
const encodedBase64 = /^[A-Za-z0-9+/]{8,}={0,2}$/;
const commonPasswords = new Set([
  "123456789012",
  "abc123456789",
  "admin12345678",
  "changeme1234",
  "dragon123456",
  "football1234",
  "iloveyou12345",
  "letmein123456",
  "monkey123456",
  "password1234",
  "password12345",
  "password123456",
  "princess1234",
  "qwerty123456",
  "welcome12345",
]);
const minimumMemoryCost = 19_456;
const maximumMemoryCost = 131_072;
const minimumTimeCost = 2;
const maximumTimeCost = 5;
const maximumParallelism = 4;

export interface Argon2Parameters {
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

export interface PasswordService {
  readonly validate: (password: string) => void;
  readonly hash: (password: string) => Promise<string>;
  readonly verify: (hash: string, password: string) => Promise<boolean>;
  readonly needsRehash: (hash: string) => boolean;
}

const defaultArgon2Parameters: Argon2Parameters = Object.freeze({
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
});

interface ParsedArgon2Hash {
  readonly canonical: string;
  readonly parameters: Argon2Parameters;
}

function parametersWithinBounds(parameters: Argon2Parameters): boolean {
  return Number.isSafeInteger(parameters.memoryCost) &&
    parameters.memoryCost >= minimumMemoryCost &&
    parameters.memoryCost <= maximumMemoryCost &&
    Number.isSafeInteger(parameters.timeCost) &&
    parameters.timeCost >= minimumTimeCost &&
    parameters.timeCost <= maximumTimeCost &&
    Number.isSafeInteger(parameters.parallelism) &&
    parameters.parallelism >= 1 &&
    parameters.parallelism <= maximumParallelism;
}

function validatedArgon2Parameters(
  parameters: Argon2Parameters = defaultArgon2Parameters,
): Argon2Parameters {
  if (
    parameters === null ||
    typeof parameters !== "object" ||
    !parametersWithinBounds(parameters)
  ) {
    throw new Error("password_hash_configuration_invalid");
  }

  return Object.freeze({
    memoryCost: parameters.memoryCost,
    timeCost: parameters.timeCost,
    parallelism: parameters.parallelism,
  });
}

function parseArgon2id(hash: string): ParsedArgon2Hash | null {
  if (typeof hash !== "string" || hash.length > 512) return null;
  const parts = hash.split("$");
  if (
    parts.length !== 6 ||
    parts[0] !== "" ||
    parts[1] !== "argon2id" ||
    parts[2] !== "v=19" ||
    parts[3] === undefined ||
    parts[4] === undefined ||
    parts[5] === undefined ||
    !encodedBase64.test(parts[4]) ||
    !encodedBase64.test(parts[5])
  ) {
    return null;
  }

  const parsedParameters: Partial<Record<"m" | "p" | "t", number>> = {};
  for (const entry of parts[3].split(",")) {
    const match = /^(m|p|t)=(\d{1,6})$/.exec(entry);
    if (match === null) return null;
    const key = match[1] as "m" | "p" | "t";
    if (parsedParameters[key] !== undefined) return null;
    parsedParameters[key] = Number(match[2]);
  }

  if (
    parsedParameters.m === undefined ||
    parsedParameters.p === undefined ||
    parsedParameters.t === undefined
  ) {
    return null;
  }

  const parameters: Argon2Parameters = {
    memoryCost: parsedParameters.m,
    parallelism: parsedParameters.p,
    timeCost: parsedParameters.t,
  };
  if (!parametersWithinBounds(parameters)) return null;

  return {
    canonical: `$argon2id$v=19$m=${parameters.memoryCost},p=${parameters.parallelism},t=${parameters.timeCost}$${parts[4]}$${parts[5]}`,
    parameters,
  };
}

function invalidPassword(): never {
  throw new Error("password_invalid");
}

export function validatePassword(password: string): void {
  if (
    typeof password !== "string" ||
    [...password].length < minimumCharacters ||
    Buffer.byteLength(password, "utf8") > maximumUtf8Bytes ||
    forbiddenPasswordCodePoints.test(password) ||
    commonPasswords.has(password.toLowerCase())
  ) {
    return invalidPassword();
  }
}

async function hashPasswordWithPolicy(
  password: string,
  parameters: Argon2Parameters,
): Promise<string> {
  validatePassword(password);
  const passwordBytes = Buffer.from(password, "utf8");
  try {
    return await argon2.hash(passwordBytes, {
      type: argon2.argon2id,
      ...parameters,
      hashLength: 32,
    });
  } catch {
    throw new Error("password_hash_unavailable");
  } finally {
    passwordBytes.fill(0);
  }
}

function needsRehashWithPolicy(
  hash: string,
  parameters: Argon2Parameters,
): boolean {
  const encoded = parseArgon2id(hash);
  if (encoded === null) return true;
  try {
    return argon2.needsRehash(encoded.canonical, { ...parameters, version: 0x13 });
  } catch {
    return true;
  }
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  const encoded = parseArgon2id(hash);
  if (
    encoded === null ||
    typeof password !== "string" ||
    Buffer.byteLength(password, "utf8") > maximumUtf8Bytes ||
    forbiddenPasswordCodePoints.test(password)
  ) {
    return false;
  }

  const passwordBytes = Buffer.from(password, "utf8");
  try {
    return await argon2.verify(encoded.canonical, passwordBytes);
  } catch {
    return false;
  } finally {
    passwordBytes.fill(0);
  }
}

/**
 * Validates and captures one immutable hashing policy for the service lifetime.
 * Business operations receive no parameter that can weaken or fork that policy.
 */
export function createPasswordService(
  parameters: Argon2Parameters = defaultArgon2Parameters,
): PasswordService {
  const policy = validatedArgon2Parameters(parameters);
  return Object.freeze({
    validate: validatePassword,
    hash: (password: string) => hashPasswordWithPolicy(password, policy),
    verify: (hash: string, password: string) => verifyPassword(hash, password),
    needsRehash: (hash: string) => needsRehashWithPolicy(hash, policy),
  });
}

const defaultPasswordService = createPasswordService();

export function hashPassword(password: string): Promise<string> {
  return defaultPasswordService.hash(password);
}

export function needsRehash(hash: string): boolean {
  return defaultPasswordService.needsRehash(hash);
}
