const characterNameError = "character_name_invalid";
const maximumCodePoints = 64;
const maximumUtf8Bytes = 128;
const maximumLookupBytes = 320;
const forbiddenUnicode = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u;
const defaultIgnorable = /\p{Default_Ignorable_Code_Point}/u;
const trimUnicodeWhitespace = /^\p{White_Space}+|\p{White_Space}+$/gu;
const internalUnicodeWhitespace = /\p{White_Space}+/gu;
const latinScript = /\p{Script_Extensions=Latin}/u;
const letter = /\p{L}/u;
const decimalDigit = /\p{Nd}/u;
const combiningMark = /\p{M}/u;

const apostropheVariants = /[\u2018\u2019\u02BC\u02BB\uFF07]/gu;
const hyphenVariants = /[\u2010\u2011\u2012\u2013\u2014\u2212\uFE58\uFE63\uFF0D]/gu;

const reservedNames = new Set([
  "admin",
  "administrator",
  "dev",
  "developer",
  "gamemaster",
  "gm",
  "kingdomsofveloria",
  "mod",
  "moderator",
  "owner",
  "staff",
  "support",
  "system",
  "veloria",
]);

function invalidCharacterName(): never {
  throw new Error(characterNameError);
}

function canonicalPunctuation(value: string): string {
  return value.replace(apostropheVariants, "'").replace(hyphenVariants, "-");
}

function localeIndependentFold(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ß/gu, "ss");
}

function reservedKey(value: string): string {
  return localeIndependentFold(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[ '\-]/gu, "");
}

function hasAsciiCompatibilityBase(character: string): boolean {
  const foldedBase = localeIndependentFold(
    character.normalize("NFKD").replace(/\p{M}/gu, ""),
  );
  return /^[a-z]+$/u.test(foldedBase);
}

/**
 * V1 character identities intentionally use a narrow, auditable repertoire:
 * Latin-script letters whose compatibility base folds to ASCII, decimal
 * digits, ordinary spaces, ASCII apostrophes, and ASCII hyphens. A combining
 * mark is accepted only as part of an NFC Latin-letter sequence and only when
 * Unicode assigns it to the Latin script.
 */
function hasValidLatinSequence(value: string): boolean {
  let hasBase = false;
  let hasLatinMarkBase = false;

  for (const character of value) {
    if (letter.test(character)) {
      if (!latinScript.test(character) || !hasAsciiCompatibilityBase(character)) return false;
      hasBase = true;
      hasLatinMarkBase = true;
    } else if (decimalDigit.test(character)) {
      hasBase = true;
      hasLatinMarkBase = false;
    } else if (combiningMark.test(character)) {
      if (!hasBase || !hasLatinMarkBase || !latinScript.test(character)) return false;
    } else if (character === " " || character === "-" || character === "'") {
      if (!hasBase) return false;
      hasBase = false;
      hasLatinMarkBase = false;
    } else {
      return false;
    }
  }

  return hasBase;
}

/**
 * Display is NFC with canonical ASCII separators. The lookup key is NFKC plus
 * locale-independent lowercase, encoded as deterministic UTF-8 for binary
 * uniqueness. Compatibility variants therefore collide safely.
 */
export function normalizeCharacterName(input: string): { display: string; normalized: Uint8Array } {
  if (
    typeof input !== "string" ||
    forbiddenUnicode.test(input) ||
    defaultIgnorable.test(input)
  ) {
    return invalidCharacterName();
  }

  let display: string;
  try {
    display = canonicalPunctuation(input.normalize("NFC"))
      .replace(trimUnicodeWhitespace, "")
      .replace(internalUnicodeWhitespace, " ");
  } catch {
    return invalidCharacterName();
  }

  const codePoints = [...display].length;
  if (
    codePoints < 1 ||
    codePoints > maximumCodePoints ||
    Buffer.byteLength(display, "utf8") > maximumUtf8Bytes ||
    !hasValidLatinSequence(display) ||
    reservedNames.has(reservedKey(display))
  ) {
    return invalidCharacterName();
  }

  const lookup = localeIndependentFold(display);
  const normalized = new TextEncoder().encode(lookup);
  if (normalized.byteLength > maximumLookupBytes) return invalidCharacterName();

  return {
    display,
    normalized,
  };
}
