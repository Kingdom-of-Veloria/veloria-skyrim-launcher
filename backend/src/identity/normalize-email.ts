const emailError = "email_invalid";
const asciiEmail = /^[\x00-\x7f]+$/;
const forbiddenUnicode = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u;
const unicodeWhitespace = /\p{White_Space}/u;
const trimUnicodeWhitespace = /^\p{White_Space}+|\p{White_Space}+$/gu;
const localAtom = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const domainLabel = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function invalidEmail(): never {
  throw new Error(emailError);
}

/**
 * Email lookup policy is deliberately provider-neutral and ASCII-only:
 * NFC display input, lowercase ASCII domain for display, and lowercase the
 * complete address for VARBINARY lookup. Dot and plus semantics are untouched.
 */
export function normalizeEmail(input: string): { display: string; normalized: Uint8Array } {
  if (typeof input !== "string" || forbiddenUnicode.test(input)) return invalidEmail();

  let value: string;
  try {
    value = input.normalize("NFC").replace(trimUnicodeWhitespace, "");
  } catch {
    return invalidEmail();
  }

  if (!value || !asciiEmail.test(value) || unicodeWhitespace.test(value)) return invalidEmail();
  if (value.includes("(") || value.includes(")")) return invalidEmail();

  const firstAt = value.indexOf("@");
  if (firstAt < 1 || firstAt !== value.lastIndexOf("@") || firstAt === value.length - 1) {
    return invalidEmail();
  }

  const local = value.slice(0, firstAt);
  const domain = value.slice(firstAt + 1);
  if (
    local.length > 64 ||
    !localAtom.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..")
  ) {
    return invalidEmail();
  }

  const labels = domain.split(".");
  if (domain.length > 253 || labels.length < 2 || labels.some((label) => !domainLabel.test(label))) {
    return invalidEmail();
  }

  const display = `${local}@${domain.toLowerCase()}`;
  if (Buffer.byteLength(display, "utf8") > 254) return invalidEmail();

  return {
    display,
    normalized: new TextEncoder().encode(display.toLowerCase()),
  };
}
