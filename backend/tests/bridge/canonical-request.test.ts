import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  canonicalizeRequestV1,
  normalizeRequestTargetV1,
  signRequestV1,
} from "../../src/bridge/protocol/canonical-request.js";

interface Vector {
  name: string;
  method: string;
  normalizedTarget: string;
  bodyUtf8: string;
  bodyBase64: string;
  bodySha256: string;
  timestamp: string;
  nonce: string;
  serverId: string;
  keyVersion: string;
  canonical: string;
  signature: string;
}

const fixture = JSON.parse(
  await readFile(new URL("../fixtures/skymp-hmac-v1.json", import.meta.url), "utf8"),
) as { schemaVersion: number; secretBase64Url: string; vectors: Vector[] };

describe("KOV-HMAC-V1 canonical requests", () => {
  it.each(fixture.vectors)("matches the fixed $name vector", (vector) => {
    const body = Buffer.from(vector.bodyBase64, "base64");
    expect(body.toString("utf8")).toBe(vector.bodyUtf8);
    expect(createHash("sha256").update(body).digest("hex")).toBe(vector.bodySha256);
    const input = {
      method: vector.method,
      normalizedTarget: vector.normalizedTarget,
      bodySha256: vector.bodySha256,
      timestamp: vector.timestamp,
      nonce: vector.nonce,
      serverId: vector.serverId,
      keyVersion: vector.keyVersion,
    };
    expect(canonicalizeRequestV1(input)).toBe(vector.canonical);
    expect(signRequestV1(input, Buffer.from(fixture.secretBase64Url, "base64url"))).toBe(
      vector.signature,
    );
  });

  it("normalizes encoded query pairs without treating plus as a space", () => {
    expect(
      normalizeRequestTargetV1(
        "/internal/bridge/v1/action/%7e?tag=b&plus=a+b&tag=a&escaped=%2f#ignored",
      ),
    ).toBe("/internal/bridge/v1/action/%7E?escaped=%2F&plus=a+b&tag=a&tag=b");
  });

  it.each(["/path/%", "/path/%2", "/path/%GG", "/path?bad=%Q0"])(
    "rejects malformed percent encoding in %s",
    (target) => {
      expect(() => normalizeRequestTargetV1(target)).toThrow("canonical_request_invalid");
    },
  );

  it("preserves duplicate and empty query entries while sorting encoded key then value", () => {
    expect(normalizeRequestTargetV1("/path?b=2&a=2&a=1&a=1&empty=&flag")).toBe(
      "/path?a=1&a=1&a=2&b=2&empty=&flag",
    );
  });

  it("proves reordered JSON bytes have distinct digests and signatures", () => {
    const [, original, reordered] = fixture.vectors;
    expect(original?.bodySha256).not.toBe(reordered?.bodySha256);
    expect(original?.signature).not.toBe(reordered?.signature);
  });
});
