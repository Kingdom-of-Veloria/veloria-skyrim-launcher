import argon2 from "argon2";
import { describe, expect, it } from "vitest";
import * as passwordSecurity from "../src/security/passwords.js";
import {
  createPasswordService,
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

  it.each(["Password1234", "qwerty123456", "123456789012"])
    ("rejects a local common-password denylist match without revealing it %j", (password) => {
      expect(() => validatePassword(password)).toThrow("password_invalid");
    });
});

describe("Argon2id password hashing", () => {
  it("binds an injected cost policy once when the service is constructed", async () => {
    const service = createPasswordService({
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const hash = await service.hash("configured synthetic password");

    expect(hash.split("$")[3]?.split(",").sort()).toEqual(["m=19456", "p=1", "t=2"]);
    expect(service.needsRehash(hash)).toBe(false);
    await expect(service.verify(hash, "configured synthetic password")).resolves.toBe(true);
  });

  it("allow-lists configurable fields so an extra type cannot override Argon2id", async () => {
    const parameters = {
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
      type: argon2.argon2i,
    };
    const service = createPasswordService(parameters);
    const hash = await service.hash("allow list synthetic password");

    expect(hash).toMatch(/^\$argon2id\$/);
  });

  it("does not expose per-operation Argon2 policy selection", () => {
    const service = createPasswordService({ memoryCost: 19_456, timeCost: 2, parallelism: 1 });

    expect(hashPassword).toHaveLength(1);
    expect(passwordSecurity.needsRehash).toHaveLength(1);
    expect(service.hash).toHaveLength(1);
    expect(service.needsRehash).toHaveLength(1);
  });

  it("reports whether a bound policy requires a lifecycle upgrade", async () => {
    const password = "lifecycle synthetic password";
    const minimumService = createPasswordService({
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const minimumHash = await minimumService.hash(password);

    expect(minimumService.needsRehash(minimumHash)).toBe(false);
    expect(passwordSecurity.needsRehash(minimumHash)).toBe(true);
    expect(passwordSecurity.needsRehash("not-an-argon-hash")).toBe(true);
  });

  it("parses recognized Argon2id parameters without depending on their order", async () => {
    const password = "order synthetic password";
    const hash = await hashPassword(password);
    const parts = hash.split("$");
    const parameters = Object.fromEntries(parts[3]!.split(",").map((entry) => entry.split("=")));
    parts[3] = `t=${parameters.t},m=${parameters.m},p=${parameters.p}`;
    const reordered = parts.join("$");

    await expect(verifyPassword(reordered, password)).resolves.toBe(true);
    expect(passwordSecurity.needsRehash(reordered)).toBe(false);
  });

  it.each([
    { memoryCost: 19_455, timeCost: 2, parallelism: 1 },
    { memoryCost: 131_073, timeCost: 2, parallelism: 1 },
    { memoryCost: 65_536, timeCost: 1, parallelism: 1 },
    { memoryCost: 65_536, timeCost: 6, parallelism: 1 },
    { memoryCost: 65_536, timeCost: 3, parallelism: 0 },
    { memoryCost: 65_536, timeCost: 3, parallelism: 5 },
  ])("rejects an out-of-service-bounds Argon2 policy %#", async (parameters) => {
    expect(() => createPasswordService(parameters)).toThrow("password_hash_configuration_invalid");
  });

  it.each([
    "$argon2id$v=19$m=65536,m=65536,t=3$YWJj$YWJj",
    "$argon2id$v=19$m=65536,p=1,q=3$YWJj$YWJj",
    "$argon2id$v=16$m=65536,p=1,t=3$YWJj$YWJj",
  ])("treats malformed or unrecognized lifecycle hash %j as needing rehash", (hash) => {
    expect(passwordSecurity.needsRehash(hash)).toBe(true);
  });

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
    const hashes = await Promise.all(passwords.map((password) => hashPassword(password)));

    expect(new Set(hashes).size).toBe(2);
    await expect(Promise.all(hashes.map((hash, index) => verifyPassword(hash, passwords[index]!))))
      .resolves.toEqual([true, true]);
  });
});
