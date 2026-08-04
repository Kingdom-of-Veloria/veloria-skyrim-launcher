import { createHash } from "node:crypto";
import { constantTimeEqualAscii } from "./constant-time.js";

export interface BreachedPasswordRequest {
  readonly method: "GET";
  readonly redirect: "error";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly signal: AbortSignal;
}

export interface BreachedPasswordResponse {
  readonly statusCode: number;
  readonly contentType: string | undefined;
  readonly url: string;
  readonly body: AsyncIterable<Uint8Array>;
}

export interface BreachedPasswordClient {
  readonly endpoint: string;
  request(request: BreachedPasswordRequest): Promise<BreachedPasswordResponse>;
}

const timeoutMs = 3_000;
const maximumResponseBytes = 1_048_576;
const maximumResponseLines = 10_000;
const maximumLineLength = 64;
const maximumCount = 2_147_483_647;
const suffixLength = 35;
const responseContentType = /^text\/plain(?:\s*;\s*charset=(?:utf-8|us-ascii))?$/i;
const responseLine = /^([0-9A-Fa-f]{35}):([0-9]{1,10})$/;

function unavailable(): never {
  throw new Error("breach_check_unavailable");
}

function rangeUrl(endpoint: string, prefix: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return unavailable();
  }

  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return unavailable();
  }

  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/${prefix}`;
  return url.toString();
}

function digestParts(digest: Buffer): { prefix: string; suffix: string } {
  const thirdByte = digest[2];
  if (thirdByte === undefined || digest.length !== 20) return unavailable();

  return {
    prefix: `${digest.subarray(0, 2).toString("hex")}${(thirdByte >>> 4).toString(16)}`.toUpperCase(),
    suffix: `${(thirdByte & 0x0f).toString(16)}${digest.subarray(3).toString("hex")}`.toUpperCase(),
  };
}

function awaitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));

  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

async function readBoundedBody(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): Promise<string> {
  if (body === null || typeof body !== "object" || !(Symbol.asyncIterator in body)) {
    return unavailable();
  }

  const iterator = body[Symbol.asyncIterator]();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const result = await awaitWithAbort(iterator.next(), signal);
      if (result.done) break;
      if (!(result.value instanceof Uint8Array)) return unavailable();

      totalBytes += result.value.byteLength;
      if (totalBytes > maximumResponseBytes) return unavailable();
      chunks.push(Buffer.from(result.value));
    }

    const combined = Buffer.concat(chunks, totalBytes);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(combined);
    } finally {
      combined.fill(0);
    }
  } finally {
    for (const chunk of chunks) chunk.fill(0);
    if (iterator.return !== undefined) {
      void Promise.resolve(iterator.return()).catch(() => undefined);
    }
  }
}

function parseResponse(body: string, candidateSuffix: string): "safe" | "breached" {
  if (!body || /\r(?!\n)/u.test(body)) return unavailable();

  const lines = body.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length < 1 || lines.length > maximumResponseLines) return unavailable();

  let breached = false;
  for (const line of lines) {
    if (line.length > maximumLineLength) return unavailable();
    const match = responseLine.exec(line);
    if (match === null) return unavailable();

    const receivedSuffix = match[1];
    const countText = match[2];
    if (receivedSuffix === undefined || countText === undefined) return unavailable();
    const count = Number(countText);
    if (!Number.isSafeInteger(count) || count < 0 || count > maximumCount) return unavailable();

    if (constantTimeEqualAscii(receivedSuffix.toUpperCase(), candidateSuffix, suffixLength) && count > 0) {
      breached = true;
    }
  }

  return breached ? "breached" : "safe";
}

export async function checkBreachedPassword(
  password: string,
  client: BreachedPasswordClient,
): Promise<"safe" | "breached"> {
  const passwordBytes = typeof password === "string" ? Buffer.from(password, "utf8") : Buffer.alloc(0);
  let digest = Buffer.alloc(0);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref();

  try {
    if (
      typeof password !== "string" ||
      passwordBytes.length < 1 ||
      passwordBytes.length > 1_024 ||
      client === null ||
      typeof client !== "object" ||
      typeof client.endpoint !== "string" ||
      typeof client.request !== "function"
    ) {
      return unavailable();
    }

    digest = createHash("sha1").update(passwordBytes).digest();
    const { prefix, suffix } = digestParts(digest);
    const url = rangeUrl(client.endpoint, prefix);
    const request: BreachedPasswordRequest = Object.freeze({
      method: "GET",
      redirect: "error",
      url,
      headers: Object.freeze({
        Accept: "text/plain",
        "Add-Padding": "true",
        "User-Agent": "Password-Range-Client/1.0",
      }),
      timeoutMs,
      maxResponseBytes: maximumResponseBytes,
      signal: controller.signal,
    });

    const response = await awaitWithAbort(Promise.resolve(client.request(request)), controller.signal);
    if (
      !Number.isSafeInteger(response.statusCode) ||
      response.statusCode < 200 ||
      response.statusCode > 299 ||
      response.url !== url ||
      typeof response.contentType !== "string" ||
      !responseContentType.test(response.contentType)
    ) {
      return unavailable();
    }

    const body = await readBoundedBody(response.body, controller.signal);
    return parseResponse(body, suffix);
  } catch {
    return unavailable();
  } finally {
    clearTimeout(timeout);
    passwordBytes.fill(0);
    digest.fill(0);
  }
}
