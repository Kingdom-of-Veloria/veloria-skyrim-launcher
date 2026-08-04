import argon2 from "argon2";
import { describe, expect, it } from "vitest";
import {
  hashPassword,
  validatePassword,
  verifyPassword,
} from "../src/security/passwords.js";

describe("password policy", () => {
  it("counts Unicode code points for the 12-character minimum", () => {
    expect(() => validatePassword("a".repeat(11))).toThrow("password_invalid");
    expect(() => validatePassword(`${"🛡️".repeat(6)}x`)).not.toThrow();
  });

  it("enforces the 1,024 UTF-8 byte maximum before hashing", async () => {
    expect(() => validatePassword("a".repeat(1_024))).not.toThrow();
    expect(() => validatePassword("é".repeat(513))).toThrow("password_invalid");
    await expect(hashPassword("é".repeat(513))).rejects.toThrow("password_invalid");
  });

  it.each(["valid-length\u0000", "valid-length\n", `valid-length${String.fromCharCode(0xd800)}`])
    ("rejects null, control, and unpaired-surrogate input", (value) => {
      expect(() => validatePassword(value)).toThrow("password_invalid");
    });

  it("does not impose composition rules", () => {
    expect(() => validatePassword("correct horse")).not.toThrow();
  });
});

describe("Argon2id password hashing", () => {
  it("encodes bounded reviewed Argon2id parameters and verifies safely", async () => {
    const password = "synthetic password only";
    const hash = await hashPassword(password);

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,p=1,t=3\$/);
    await expect(verifyPassword(hash, password)).resolves.toBe(true);
    await expect(verifyPassword(hash, "different synthetic password")).resolves.toBe(false);
  });

  it.each(["", "not-an-argon-hash", "$argon2i$v=19$m=65536,t=3,p=1$bad$bad", "$argon2id$bad"])
    ("returns false for malformed or unrecognized encoded hash %j", async (hash) => {
      await expect(verifyPassword(hash, "synthetic password only")).resolves.toBe(false);
    });

  it("rejects encoded Argon2id work factors below the reviewed service bounds", async () => {
    const password = "legacy synthetic password";
    const lowCostHash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 8_192,
      timeCost: 2,
      parallelism: 1,
    });

    await expect(verifyPassword(lowCostHash, password)).resolves.toBe(false);
  });

  it("supports a small concurrent load with independent salts", async () => {
    const passwords = ["first synthetic password", "second synthetic password"];
    const hashes = await Promise.all(passwords.map(hashPassword));

    expect(new Set(hashes).size).toBe(2);
    await expect(Promise.all(hashes.map((hash, index) => verifyPassword(hash, passwords[index]!))))
      .resolves.toEqual([true, true]);
  });
});
