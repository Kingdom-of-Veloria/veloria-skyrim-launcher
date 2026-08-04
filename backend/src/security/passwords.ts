import argon2 from "argon2";

const minimumCharacters = 12;
const maximumUtf8Bytes = 1_024;
const forbiddenPasswordCodePoints = /[\p{Cc}\p{Cs}]/u;
const encodedArgon2id = /^\$argon2id\$v=19\$m=(\d{1,6}),p=(\d),t=(\d)\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/;
const minimumMemoryCost = 19_456;
const maximumMemoryCost = 131_072;
const minimumTimeCost = 2;
const maximumTimeCost = 5;
const maximumParallelism = 4;

const argon2Options = Object.freeze({
  type: argon2.argon2id,
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
  hashLength: 32,
});

function invalidPassword(): never {
  throw new Error("password_invalid");
}

export function validatePassword(password: string): void {
  if (
    typeof password !== "string" ||
    [...password].length < minimumCharacters ||
    Buffer.byteLength(password, "utf8") > maximumUtf8Bytes ||
    forbiddenPasswordCodePoints.test(password)
  ) {
    return invalidPassword();
  }
}

export async function hashPassword(password: string): Promise<string> {
  validatePassword(password);
  const passwordBytes = Buffer.from(password, "utf8");
  try {
    return await argon2.hash(passwordBytes, argon2Options);
  } catch {
    throw new Error("password_hash_unavailable");
  } finally {
    passwordBytes.fill(0);
  }
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  const encoded = typeof hash === "string" && hash.length <= 512
    ? encodedArgon2id.exec(hash)
    : null;
  const memoryCost = Number(encoded?.[1]);
  const parallelism = Number(encoded?.[2]);
  const timeCost = Number(encoded?.[3]);
  if (
    encoded === null ||
    !Number.isSafeInteger(memoryCost) ||
    memoryCost < minimumMemoryCost ||
    memoryCost > maximumMemoryCost ||
    !Number.isSafeInteger(parallelism) ||
    parallelism < 1 ||
    parallelism > maximumParallelism ||
    !Number.isSafeInteger(timeCost) ||
    timeCost < minimumTimeCost ||
    timeCost > maximumTimeCost ||
    typeof password !== "string" ||
    Buffer.byteLength(password, "utf8") > maximumUtf8Bytes ||
    forbiddenPasswordCodePoints.test(password)
  ) {
    return false;
  }

  const passwordBytes = Buffer.from(password, "utf8");
  try {
    return await argon2.verify(hash, passwordBytes);
  } catch {
    return false;
  } finally {
    passwordBytes.fill(0);
  }
}
