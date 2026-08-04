import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkBreachedPassword,
  type BreachedPasswordClient,
  type BreachedPasswordRequest,
  type BreachedPasswordResponse,
} from "../src/security/breached-passwords.js";

const encoder = new TextEncoder();
const endpoint = "https://breaches.example.test/range";

async function* chunks(...values: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const value of values) yield value;
}

function response(
  request: BreachedPasswordRequest,
  body: string,
  overrides: Partial<BreachedPasswordResponse> = {},
): BreachedPasswordResponse {
  return {
    statusCode: 200,
    contentType: "text/plain; charset=utf-8",
    url: request.url,
    body: chunks(encoder.encode(body)),
    ...overrides,
  };
}

function syntheticClient(
  handler: (request: BreachedPasswordRequest) => Promise<BreachedPasswordResponse>,
): BreachedPasswordClient {
  return { endpoint, request: handler };
}

function sha1Parts(password: string): { digest: string; prefix: string; suffix: string } {
  const digest = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
  return { digest, prefix: digest.slice(0, 5), suffix: digest.slice(5) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("breached-password k-anonymity request", () => {
  it("sends exactly the five uppercase SHA-1 prefix characters with bounded request controls", async () => {
    const password = "synthetic password only";
    const { prefix } = sha1Parts(password);
    let captured: BreachedPasswordRequest | undefined;
    const client = syntheticClient(async (request) => {
      captured = request;
      return response(request, `${"A".repeat(35)}:0\r\n`);
    });

    await expect(checkBreachedPassword(password, client)).resolves.toBe("safe");
    expect(captured).toMatchObject({
      method: "GET",
      redirect: "error",
      url: `${endpoint}/${prefix}`,
      timeoutMs: 3_000,
      maxResponseBytes: 1_048_576,
      headers: { "Add-Padding": "true" },
    });
    expect(new URL(captured!.url).pathname.split("/").at(-1)).toMatch(/^[0-9A-F]{5}$/);
    expect(captured).not.toHaveProperty("body");
    expect(captured!.signal).toBeInstanceOf(AbortSignal);
  });

  it("never sends or rethrows the password, complete digest, or suffix", async () => {
    const password = "private synthetic password";
    const { digest, suffix } = sha1Parts(password);
    let serializedRequest = "";
    const client = syntheticClient(async (request) => {
      serializedRequest = JSON.stringify(request);
      throw new Error(`network detail ${password} ${digest} ${suffix}`);
    });

    const failure = await checkBreachedPassword(password, client).catch((error: unknown) => error);

    expect(failure).toEqual(new Error("breach_check_unavailable"));
    expect(JSON.stringify(failure)).not.toContain(password);
    expect(JSON.stringify(failure)).not.toContain(digest);
    expect(JSON.stringify(failure)).not.toContain(suffix);
    expect(serializedRequest).not.toContain(password);
    expect(serializedRequest).not.toContain(digest);
    expect(serializedRequest).not.toContain(suffix);
  });

  it("does not cache responses by password or complete digest", async () => {
    const password = "repeat synthetic password";
    const { digest, suffix } = sha1Parts(password);
    const requests: string[] = [];
    const client = syntheticClient(async (request) => {
      requests.push(JSON.stringify(request));
      return response(request, `${"B".repeat(35)}:0\n`);
    });

    await checkBreachedPassword(password, client);
    await checkBreachedPassword(password, client);

    expect(requests).toHaveLength(2);
    expect(requests.join("\n")).not.toContain(password);
    expect(requests.join("\n")).not.toContain(digest);
    expect(requests.join("\n")).not.toContain(suffix);
  });
});

describe("breached-password bounded response parsing", () => {
  it("matches suffixes case-insensitively and treats only positive counts as breached", async () => {
    const password = "matching synthetic password";
    const { suffix } = sha1Parts(password);
    const positive = syntheticClient(async (request) => response(request, `${suffix.toLowerCase()}:42\r\n`));
    const zero = syntheticClient(async (request) => response(request, `${suffix}:0\n`));

    await expect(checkBreachedPassword(password, positive)).resolves.toBe("breached");
    await expect(checkBreachedPassword(password, zero)).resolves.toBe("safe");
  });

  it("returns safe for a valid bounded no-match response", async () => {
    const client = syntheticClient(async (request) => response(request, `${"C".repeat(35)}:123\r\n`));

    await expect(checkBreachedPassword("safe synthetic password", client)).resolves.toBe("safe");
  });

  it.each([
    `${"A".repeat(34)}:1`,
    `${"G".repeat(35)}:1`,
    `${"A".repeat(35)}:-1`,
    `${"A".repeat(35)}:1.5`,
    `${"A".repeat(35)}:2147483648`,
    `${"A".repeat(35)}:00000000000`,
    `${"A".repeat(65)}:1`,
  ])("fails closed on malformed or out-of-bounds line %j", async (body) => {
    const client = syntheticClient(async (request) => response(request, body));

    await expect(checkBreachedPassword("malformed synthetic password", client))
      .rejects.toThrow("breach_check_unavailable");
  });

  it("fails closed on oversized and too-many-line responses", async () => {
    const oversized = syntheticClient(async (request) => response(request, "A".repeat(1_048_577)));
    const tooManyLines = syntheticClient(async (request) =>
      response(request, `${`${"D".repeat(35)}:0\n`.repeat(10_001)}`));

    await expect(checkBreachedPassword("oversized synthetic password", oversized))
      .rejects.toThrow("breach_check_unavailable");
    await expect(checkBreachedPassword("too many lines password", tooManyLines))
      .rejects.toThrow("breach_check_unavailable");
  });

  it("fails closed on invalid response encoding", async () => {
    const client = syntheticClient(async (request) => response(request, "", {
      body: chunks(new Uint8Array([0xff])),
    }));

    await expect(checkBreachedPassword("encoding synthetic password", client))
      .rejects.toThrow("breach_check_unavailable");
  });
});

describe("breached-password dependency failures", () => {
  it("fails closed for a non-integer HTTP status", async () => {
    const client = syntheticClient(async (request) => response(request, `${"A".repeat(35)}:0`, {
      statusCode: Number.NaN,
    }));

    await expect(checkBreachedPassword("status type synthetic password", client))
      .rejects.toThrow("breach_check_unavailable");
  });

  it.each([301, 302, 404, 429, 500])("fails closed for HTTP status %d", async (statusCode) => {
    const client = syntheticClient(async (request) => response(request, "", { statusCode }));

    await expect(checkBreachedPassword("status synthetic password", client))
      .rejects.toThrow("breach_check_unavailable");
  });

  it("rejects followed cross-origin redirects even when the final status is 200", async () => {
    const client = syntheticClient(async (request) => response(request, `${"A".repeat(35)}:0`, {
      url: "https://redirected.example.test/range/ABCDE",
    }));

    await expect(checkBreachedPassword("redirect synthetic password", client))
      .rejects.toThrow("breach_check_unavailable");
  });

  it.each(["application/json", "text/html", "", "text/plain, application/json"])
    ("rejects wrong or ambiguous content type %j", async (contentType) => {
      const client = syntheticClient(async (request) => response(request, "", { contentType }));

      await expect(checkBreachedPassword("content synthetic password", client))
        .rejects.toThrow("breach_check_unavailable");
    });

  it("uses an abort signal to enforce the request timeout", async () => {
    vi.useFakeTimers();
    const client = syntheticClient(async (request) => new Promise<BreachedPasswordResponse>((_resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(new Error("private timeout detail")), { once: true });
    }));

    const result = checkBreachedPassword("timeout synthetic password", client);
    const expectedFailure = expect(result).rejects.toThrow("breach_check_unavailable");
    await vi.advanceTimersByTimeAsync(3_001);

    await expectedFailure;
  });

  it.each([
    new Error("private network detail"),
    new DOMException("private abort detail", "AbortError"),
  ])("maps network and abort errors to the stable failure", async (failure) => {
    const client = syntheticClient(async () => { throw failure; });

    const result = await checkBreachedPassword("failure synthetic password", client)
      .catch((error: unknown) => error);
    expect(result).toEqual(new Error("breach_check_unavailable"));
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it.each([
    "http://breaches.example.test/range",
    "https://user:pass@breaches.example.test/range",
    "https://breaches.example.test/range?prefix=",
    "https://breaches.example.test/range#prefix",
  ])("rejects unsafe configured endpoint %j", async (unsafeEndpoint) => {
    const client: BreachedPasswordClient = {
      endpoint: unsafeEndpoint,
      request: async (request) => response(request, ""),
    };

    await expect(checkBreachedPassword("endpoint synthetic password", client))
      .rejects.toThrow("breach_check_unavailable");
  });
});
