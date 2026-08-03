import argon2 from "argon2";
import { describe, expect, it } from "vitest";

describe("argon2 password hashing", () => {
  it("hashes and verifies a password", async () => {
    const password = "test-password-only";
    const hash = await argon2.hash(password);

    await expect(argon2.verify(hash, password)).resolves.toBe(true);
    await expect(argon2.verify(hash, "wrong-password")).resolves.toBe(false);
  });
});
