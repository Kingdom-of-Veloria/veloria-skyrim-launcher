const characterNameError = "character_name_invalid";
const maximumCodePoints = 64;
const maximumUtf8Bytes = 128;
const maximumLookupBytes = 320;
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

// V1 accepts only these reviewed scripts. Common punctuation, numbers, and
// inherited combining marks are handled separately and cannot add a script.
const supportedScriptMatchers = [
  /\p{Script_Extensions=Latin}/u,
  /\p{Script_Extensions=Greek}/u,
  /\p{Script_Extensions=Cyrillic}/u,
  /\p{Script_Extensions=Arabic}/u,
  /\p{Script_Extensions=Han}/u,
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
  "п": "n",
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

function supportedScript(value: string): number | null {
  const letters = [...value].filter((character) => /\p{L}/u.test(character));
  if (letters.length === 0) return 0;
  const scripts = new Set<number>();
  for (const letter of letters) {
    const matches = supportedScriptMatchers
      .map((matcher, index) => matcher.test(letter) ? index : -1)
      .filter((index) => index >= 0);
    if (matches.length !== 1) return null;
    scripts.add(matches[0]!);
  }
  return scripts.size === 1 ? [...scripts][0]! : null;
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

  const script = supportedScript(display);
  const codePoints = [...display].length;
  if (
    codePoints < 1 ||
    codePoints > maximumCodePoints ||
    Buffer.byteLength(display, "utf8") > maximumUtf8Bytes ||
    !allowedCharacter.test(display) ||
    !hasValidSequence(display) ||
    script === null
  ) {
    return invalidCharacterName();
  }

  const lookup = localeIndependentFold(display);
  const skeleton = reservedSkeleton(lookup);
  const isAsciiConfusableFromNonLatin = script !== 0 && /^[a-z0-9]{3,}$/u.test(skeleton);
  if (reservedSkeletons.has(skeleton) || isAsciiConfusableFromNonLatin) {
    return invalidCharacterName();
  }

  const normalized = new TextEncoder().encode(lookup);
  if (normalized.byteLength > maximumLookupBytes) return invalidCharacterName();

  return {
    display,
    normalized,
  };
}
