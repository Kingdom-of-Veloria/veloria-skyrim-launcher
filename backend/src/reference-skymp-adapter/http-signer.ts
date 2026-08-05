import { createHash, randomBytes } from "node:crypto";
import { normalizeRequestTargetV1, signRequestV1 } from "../bridge/protocol/canonical-request.js";

export interface ReferenceHttpRequest {
  method: string;
  target: string;
  headers: Readonly<Record<string, string>>;
  body: Buffer;
}

export interface ReferenceHttpResponse {
  statusCode: number;
  body: Uint8Array;
}

export interface ReferenceHttpTransport {
  request(request: ReferenceHttpRequest): Promise<ReferenceHttpResponse>;
}

export interface ReferenceAdapterRandom {
  nonce(): string;
  uuidV7(): string;
}

const serverIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const keyVersionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const noncePattern = /^[A-Za-z0-9_-]{16,128}$/u;

export class ReferenceHttpSigner {
  readonly #serverId: string;
  readonly #keyVersion: string;
  readonly #secret: Buffer;
  readonly #clock: { now(): Date };
  readonly #random: Pick<ReferenceAdapterRandom, "nonce">;

  constructor(options: {
    serverId: string;
    keyVersion: string;
    secret: Uint8Array;
    clock?: { now(): Date };
    random?: Pick<ReferenceAdapterRandom, "nonce">;
  }) {
    if (!serverIdPattern.test(options.serverId) || !keyVersionPattern.test(options.keyVersion)
      || !(options.secret instanceof Uint8Array) || options.secret.byteLength < 32) {
      throw new Error("reference_adapter_configuration_invalid");
    }
    this.#serverId = options.serverId;
    this.#keyVersion = options.keyVersion;
    this.#secret = Buffer.from(options.secret);
    this.#clock = options.clock ?? { now: () => new Date() };
    this.#random = options.random ?? { nonce: () => randomBytes(24).toString("base64url") };
  }

  get serverId(): string { return this.#serverId; }

  sign(method: string, target: string, exactBody: Uint8Array): ReferenceHttpRequest {
    const upperMethod = method.toUpperCase();
    const normalizedTarget = normalizeRequestTargetV1(target);
    const body = Buffer.from(exactBody);
    const now = this.#clock.now();
    const nonce = this.#random.nonce();
    if (!Number.isFinite(now.getTime()) || !noncePattern.test(nonce)) {
      throw new Error("reference_adapter_configuration_invalid");
    }
    const timestamp = String(Math.floor(now.getTime() / 1_000));
    const signature = signRequestV1({
      method: upperMethod,
      normalizedTarget,
      bodySha256: createHash("sha256").update(body).digest("hex"),
      timestamp,
      nonce,
      serverId: this.#serverId,
      keyVersion: this.#keyVersion,
    }, this.#secret);
    return {
      method: upperMethod,
      target: normalizedTarget,
      headers: Object.freeze({
        ...(upperMethod === "POST" ? { "content-type": "application/json" } : {}),
        "x-kov-server-id": this.#serverId,
        "x-kov-key-version": this.#keyVersion,
        "x-kov-timestamp": timestamp,
        "x-kov-nonce": nonce,
        "x-kov-signature": signature,
      }),
      body,
    };
  }
}

export function decodeJsonResponse(response: ReferenceHttpResponse): unknown {
  try {
    return JSON.parse(Buffer.from(response.body).toString("utf8")) as unknown;
  } catch {
    throw new ReferenceAdapterHttpError("response_invalid", response.statusCode);
  }
}

export class ReferenceAdapterHttpError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
    this.name = "ReferenceAdapterHttpError";
  }
}

export function responseError(response: ReferenceHttpResponse): ReferenceAdapterHttpError {
  const parsed = decodeJsonResponse(response);
  const code = typeof parsed === "object" && parsed !== null && Object.keys(parsed).length === 1
    && typeof (parsed as { code?: unknown }).code === "string"
    ? (parsed as { code: string }).code
    : "request_failed";
  return new ReferenceAdapterHttpError(code, response.statusCode);
}
