import { createHmac } from "node:crypto";

export type CanonicalRequestV1 = {
  method: string;
  normalizedTarget: string;
  bodySha256: string;
  timestamp: string;
  nonce: string;
  serverId: string;
  keyVersion: string;
};

function uppercasePercentEscapes(value: string): string {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== "%") continue;
    const escape = value.slice(index + 1, index + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(escape)) {
      throw new Error("canonical_request_invalid");
    }
    index += 2;
  }
  return value.replace(/%[0-9A-Fa-f]{2}/g, (escape) => escape.toUpperCase());
}

export function normalizeRequestTargetV1(rawTarget: string): string {
  if (!rawTarget.startsWith("/") || /[\r\n\0]/.test(rawTarget)) {
    throw new Error("canonical_request_invalid");
  }

  const withoutFragment = rawTarget.split("#", 1)[0];
  if (withoutFragment === undefined) throw new Error("canonical_request_invalid");
  const queryStart = withoutFragment.indexOf("?");
  const path = uppercasePercentEscapes(
    queryStart === -1 ? withoutFragment : withoutFragment.slice(0, queryStart),
  );
  if (queryStart === -1) return path;

  const query = withoutFragment.slice(queryStart + 1);
  if (query === "") return `${path}?`;
  const pairs = query.split("&").map((pair, position) => {
    const equals = pair.indexOf("=");
    const key = uppercasePercentEscapes(equals === -1 ? pair : pair.slice(0, equals));
    const value = uppercasePercentEscapes(equals === -1 ? "" : pair.slice(equals + 1));
    return { encoded: uppercasePercentEscapes(pair), key, value, position };
  });
  const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  pairs.sort((left, right) =>
    compare(left.key, right.key) || compare(left.value, right.value) || left.position - right.position,
  );
  return `${path}?${pairs.map(({ encoded }) => encoded).join("&")}`;
}

export function canonicalizeRequestV1(input: CanonicalRequestV1): string {
  return [
    "KOV-HMAC-V1",
    input.method,
    input.normalizedTarget,
    input.bodySha256,
    input.timestamp,
    input.nonce,
    input.serverId,
    input.keyVersion,
  ].join("\n");
}

export function signRequestV1(input: CanonicalRequestV1, secret: Uint8Array): string {
  return createHmac("sha256", secret).update(canonicalizeRequestV1(input), "utf8").digest("base64url");
}
