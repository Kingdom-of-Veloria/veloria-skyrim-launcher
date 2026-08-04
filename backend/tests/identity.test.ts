import { describe, expect, it } from "vitest";
import { normalizeCharacterName } from "../src/identity/normalize-character.js";
import { normalizeEmail } from "../src/identity/normalize-email.js";

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("email identity normalization", () => {
  it("trims display whitespace and uses case-insensitive ASCII lookup bytes", () => {
    const mixed = normalizeEmail(" User@Example.com ");

    expect(mixed.display).toBe("User@example.com");
    expect(mixed.normalized).toEqual(normalizeEmail("user@example.com").normalized);
    expect(mixed.normalized).toEqual(utf8("user@example.com"));
    expect(mixed.normalized).toBeInstanceOf(Uint8Array);
  });

  it.each([
    "userexample.com",
    "user@@example.com",
    "@example.com",
    "user@",
    ".user@example.com",
    "user..name@example.com",
    "user@example..com",
    "user@-example.com",
    "user@example-.com",
  ])("rejects malformed email %j", (value) => {
    expect(() => normalizeEmail(value)).toThrow("email_invalid");
  });

  it.each([
    "us er@example.com",
    "user\n@example.com",
    "user\u0000@example.com",
    "user(comment)@example.com",
    "usér@example.com",
    "user@éxample.com",
  ])("rejects whitespace, controls, comments, and non-ASCII policy input %j", (value) => {
    expect(() => normalizeEmail(value)).toThrow("email_invalid");
  });

  it("enforces local, label, and total email length limits", () => {
    expect(() => normalizeEmail(`${"a".repeat(65)}@example.com`)).toThrow("email_invalid");
    expect(() => normalizeEmail(`user@${"a".repeat(64)}.com`)).toThrow("email_invalid");
    expect(() => normalizeEmail(`${"a".repeat(64)}@${`${"b".repeat(63)}.`.repeat(3)}example`))
      .toThrow("email_invalid");
  });
});

describe("character identity normalization", () => {
  it("preserves an ordinary name and emits deterministic lookup bytes", () => {
    const name = normalizeCharacterName("D'Arcy Vale");

    expect(name.display).toBe("D'Arcy Vale");
    expect(name.normalized).toEqual(utf8("d'arcy vale"));
    expect(name.normalized).toEqual(normalizeCharacterName("d'arcy vale").normalized);
    expect(name.normalized).toBeInstanceOf(Uint8Array);
  });

  it("retains an ordinary numeric-only character name", () => {
    expect(normalizeCharacterName("1234").display).toBe("1234");
  });

  it("uses NFC display, compatibility lookup normalization, and collapsed Unicode spaces", () => {
    expect(normalizeCharacterName("  E\u0301lara\u00a0\u2003Snow  ").display).toBe("Élara Snow");
    expect(normalizeCharacterName("Ｅｌａｒａ").normalized)
      .toEqual(normalizeCharacterName("Elara").normalized);
  });

  it("canonicalizes approved apostrophe and hyphen variants", () => {
    expect(normalizeCharacterName("D’Arcy‑Vale").display).toBe("D'Arcy-Vale");
    expect(normalizeCharacterName("DʼArcy‐Vale").normalized)
      .toEqual(normalizeCharacterName("d'arcy-vale").normalized);
  });

  it.each([
    "Admin\u202E",
    "Hero\u0000Name",
    "Hero\nName",
    "Hero\u200BName",
    "Hero\u2066Name",
    "Hero\uFE0FName",
    "Hero\uE000Name",
    "Hero\uD800Name",
  ])("rejects controls, bidi, zero-width, variation, private, and surrogate input %j", (value) => {
    expect(() => normalizeCharacterName(value)).toThrow("character_name_invalid");
  });

  it.each(["", "   ", "\u00a0\u2003", "\u0301", "-Hero", "Hero-", "Hero--Name", "Hero!Name"])
    ("rejects visual emptiness, orphan marks, and unsafe punctuation %j", (value) => {
      expect(() => normalizeCharacterName(value)).toThrow("character_name_invalid");
    });

  it.each(["admin", "Ad-M'in", "SYSTEM", "Game Master", "Аdmin", "admın", "ɑdmin"])
    ("rejects reserved or confusable staff identity %j", (value) => {
      expect(() => normalizeCharacterName(value)).toThrow("character_name_invalid");
    });

  it("accepts Latin-script letters with legitimate diacritics", () => {
    expect(normalizeCharacterName("Zoë d'Árcy").display).toBe("Zoë d'Árcy");
    expect(normalizeCharacterName("  E\u0301lara Snow  ").display).toBe("Élara Snow");
    expect(normalizeCharacterName("Élise Peña Müller").display).toBe("Élise Peña Müller");
  });

  it.each([
    "Еlara",
    "Элара Снег",
    "界",
    "ԁеѵ",
    "Elara\u0483",
    "Elara\u0651",
  ])("rejects non-Latin scripts and non-Latin combining marks %j", (value) => {
    expect(() => normalizeCharacterName(value)).toThrow("character_name_invalid");
  });

  it.each([
    "оԝпег",
    "раураӏ",
    "AᎪ",
  ])("rejects reserved-role, same-script, and unsupported-script confusables %j", (value) => {
    expect(() => normalizeCharacterName(value)).toThrow("character_name_invalid");
  });

  it("enforces independent code-point and UTF-8 byte maximums", () => {
    expect(normalizeCharacterName("A".repeat(64)).display).toHaveLength(64);
    expect(() => normalizeCharacterName("A".repeat(65))).toThrow("character_name_invalid");
    expect(normalizeCharacterName("Ḁ".repeat(42)).normalized.byteLength).toBe(126);
    expect(() => normalizeCharacterName("Ḁ".repeat(43))).toThrow("character_name_invalid");
  });

  it("enforces the persisted VARBINARY(320) limit after compatibility folding", () => {
    expect(() => normalizeCharacterName("ﷺ".repeat(42)))
      .toThrow("character_name_invalid");
  });
});
