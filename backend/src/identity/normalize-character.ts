const characterNameError = "character_name_invalid";
const maximumCodePoints = 64;
const maximumUtf8Bytes = 128;
const forbiddenUnicode = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u;
const defaultIgnorable = /\p{Default_Ignorable_Code_Point}/u;
const trimUnicodeWhitespace = /^\p{White_Space}+|\p{White_Space}+$/gu;
const internalUnicodeWhitespace = /\p{White_Space}+/gu;
const allowedCharacter = /^[\p{L}\p{M}\p{N} '\-]+$/u;
const letterOrNumber = /[\p{L}\p{N}]/u;
const combiningMark = /\p{M}/u;

const apostropheVariants = /[‘’ʼʻ＇]/gu;
const hyphenVariants = /[‐‑‒–—−﹘﹣－]/gu;

const reservedSkeletons = new Set([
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

const scriptMatchers = [
  /\p{Script_Extensions=Latin}/u,
  /\p{Script_Extensions=Greek}/u,
  /\p{Script_Extensions=Cyrillic}/u,
  /\p{Script_Extensions=Armenian}/u,
  /\p{Script_Extensions=Hebrew}/u,
  /\p{Script_Extensions=Arabic}/u,
  /\p{Script_Extensions=Devanagari}/u,
  /\p{Script_Extensions=Han}/u,
  /\p{Script_Extensions=Hiragana}/u,
  /\p{Script_Extensions=Katakana}/u,
  /\p{Script_Extensions=Hangul}/u,
  /\p{Script_Extensions=Thai}/u,
  /\p{Script_Extensions=Georgian}/u,
  /\p{Script_Extensions=Deseret}/u,
];

const confusableToAscii: Readonly<Record<string, string>> = Object.freeze({
  "а": "a", "ɑ": "a", "α": "a",
  "ь": "b", "в": "b", "β": "b",
  "с": "c", "ϲ": "c",
  "ԁ": "d",
  "е": "e", "ε": "e",
  "ғ": "f",
  "ɡ": "g",
  "һ": "h", "н": "h", "η": "h",
  "і": "i", "ι": "i",
  "ј": "j",
  "κ": "k", "к": "k",
  "ӏ": "l", "ⅼ": "l",
  "м": "m", "μ": "m",
  "ո": "n",
  "о": "o", "ο": "o", "օ": "o",
  "р": "p", "ρ": "p",
  "զ": "q",
  "г": "r",
  "ѕ": "s",
  "т": "t", "τ": "t",
  "υ": "u",
  "ν": "v",
  "ԝ": "w", "ω": "w",
  "х": "x", "χ": "x",
  "у": "y", "γ": "y",
  "ᴢ": "z", "ζ": "z",
});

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
    .replace(/ß/gu, "ss")
    .replace(/ς/gu, "σ");
}

function scriptsIn(value: string): number {
  const letters = [...value].filter((character) => /\p{L}/u.test(character));
  return scriptMatchers.filter((matcher) => letters.some((character) => matcher.test(character))).length;
}

function reservedSkeleton(value: string): string {
  const folded = localeIndependentFold(value).normalize("NFKD").replace(/\p{M}/gu, "");
  let skeleton = "";
  for (const character of folded) {
    if (character === " " || character === "-" || character === "'") continue;
    skeleton += confusableToAscii[character] ?? character;
  }
  return skeleton;
}

function hasValidSequence(value: string): boolean {
  let hasBase = false;
  for (const character of value) {
    if (letterOrNumber.test(character)) {
      hasBase = true;
    } else if (combiningMark.test(character)) {
      if (!hasBase) return false;
    } else {
      if (!hasBase) return false;
      hasBase = false;
    }
  }
  return hasBase;
}

/**
 * Display is NFC with canonical ASCII separators. The lookup key is NFKC plus
 * locale-independent lowercase/case-fold fixes, encoded as deterministic UTF-8
 * for binary uniqueness. Compatibility variants therefore collide safely.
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
    !allowedCharacter.test(display) ||
    !hasValidSequence(display) ||
    scriptsIn(display) > 1
  ) {
    return invalidCharacterName();
  }

  const lookup = localeIndependentFold(display);
  if (reservedSkeletons.has(reservedSkeleton(lookup))) return invalidCharacterName();

  return {
    display,
    normalized: new TextEncoder().encode(lookup),
  };
}
