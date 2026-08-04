import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { BridgeClock } from "../types.js";
import type { RedisStore } from "../../redis/redis-store.js";
import { normalizeRequestTargetV1, canonicalizeRequestV1 } from "../protocol/canonical-request.js";
import { NonceGuard, NonceGuardError } from "./nonce-guard.js";
import type { ServerKeyProvider, ServerKeys } from "./server-keys.js";

export type SkyMpServerStatus = "active" | "disabled" | "draining";

export interface SkyMpServerMetadata {
  id: string;
  environment: "development" | "test" | "production";
  status: SkyMpServerStatus;
  publicName: string;
  currentKeyVersion: string;
  nextKeyVersion: string | null;
  capabilities: readonly string[];
}

export interface SkyMpServerMetadataProvider {
  findServerById(serverId: string): Promise<SkyMpServerMetadata | null>;
}

export interface AuthenticatedSkyMpServer {
  readonly id: string;
  readonly environment: SkyMpServerMetadata["environment"];
  readonly publicName: string;
  readonly capabilities: readonly string[];
  readonly keyVersion: string;
  readonly requestDigest: Uint8Array;
  readonly requestTimestamp: Date;
  readonly nonceDigest: Uint8Array;
  readonly nonceExpiresAt: Date;
}

export type SkyMpAuthenticationErrorCode =
  | "invalid_request"
  | "unknown_server"
  | "server_disabled"
  | "key_version_rejected"
  | "timestamp_rejected"
  | "signature_rejected"
  | "nonce_reused"
  | "authentication_unavailable";

export class SkyMpAuthenticationError extends Error {
  constructor(readonly code: SkyMpAuthenticationErrorCode) {
    super("skymp_auth_failed");
    this.name = "SkyMpAuthenticationError";
  }
}

export interface SkyMpVerificationContext {
  method: string;
  target: string;
  rawBody: Uint8Array;
  headers: Record<string, string | string[] | undefined>;
  rawHeaders?: readonly string[];
  clock: BridgeClock;
  redis: RedisStore;
  serverKeys: ServerKeyProvider;
  servers: SkyMpServerMetadataProvider;
  expectedEnvironment: SkyMpServerMetadata["environment"];
}

const signingHeaders = [
  "x-kov-server-id",
  "x-kov-key-version",
  "x-kov-timestamp",
  "x-kov-nonce",
  "x-kov-signature",
] as const;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const noncePattern = /^[A-Za-z0-9_-]{16,128}$/;
const signaturePattern = /^[A-Za-z0-9_-]{1,128}$/;
const timestampPattern = /^(0|[1-9][0-9]{0,10})$/;
const maximumBodyBytes = 65_536;

function reject(code: SkyMpAuthenticationErrorCode): never {
  throw new SkyMpAuthenticationError(code);
}

function singleHeader(context: SkyMpVerificationContext, name: string): string {
  if (context.rawHeaders) {
    const values: string[] = [];
    for (let index = 0; index < context.rawHeaders.length; index += 2) {
      if (context.rawHeaders[index]?.toLowerCase() === name) {
        const value = context.rawHeaders[index + 1];
        if (value !== undefined) values.push(value);
      }
    }
    if (values.length !== 1) return reject("invalid_request");
    return values[0] as string;
  }

  const value = context.headers[name];
  if (typeof value !== "string" || value.length === 0) return reject("invalid_request");
  return value;
}

function validatedHeaders(context: SkyMpVerificationContext) {
  if (context.rawBody.byteLength > maximumBodyBytes) return reject("invalid_request");
  const [serverId, keyVersion, timestamp, nonce, signature] = signingHeaders.map((name) =>
    singleHeader(context, name),
  );
  if (
    !uuidPattern.test(serverId as string) ||
    !versionPattern.test(keyVersion as string) ||
    (timestamp as string).length > 32 ||
    !noncePattern.test(nonce as string) ||
    !signaturePattern.test(signature as string)
  ) {
    return reject("invalid_request");
  }
  return {
    serverId: serverId as string,
    keyVersion: keyVersion as string,
    timestamp: timestamp as string,
    nonce: nonce as string,
    signature: signature as string,
  };
}

function selectSecret(
  keys: ServerKeys,
  server: SkyMpServerMetadata,
  version: string,
): Uint8Array | null {
  if (version === server.currentKeyVersion && keys.current.version === version) {
    return keys.current.secret.byteLength >= 32 ? keys.current.secret : null;
  }
  if (
    server.nextKeyVersion === version &&
    keys.next?.version === version &&
    keys.next.secret.byteLength >= 32
  ) {
    return keys.next.secret;
  }
  return null;
}

function signatureMatches(canonical: string, secret: Uint8Array, encodedSignature: string): boolean {
  const expected = createHmac("sha256", secret).update(canonical, "utf8").digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(encodedSignature, "base64url");
  } catch {
    supplied = Buffer.alloc(0);
  }
  const fixedLengthSupplied = Buffer.alloc(32);
  supplied.copy(fixedLengthSupplied, 0, 0, 32);
  const equal = timingSafeEqual(expected, fixedLengthSupplied);
  return supplied.length === 32 && supplied.toString("base64url") === encodedSignature && equal;
}

export async function verifySkyMpRequest(
  context: SkyMpVerificationContext,
): Promise<AuthenticatedSkyMpServer> {
  const headers = validatedHeaders(context);

  let server: SkyMpServerMetadata | null;
  try {
    server = await context.servers.findServerById(headers.serverId);
  } catch {
    return reject("authentication_unavailable");
  }
  if (!server) return reject("unknown_server");
  if (server.status !== "active" || server.environment !== context.expectedEnvironment) {
    return reject("server_disabled");
  }

  const allowedVersion = headers.keyVersion === server.currentKeyVersion ||
    (server.nextKeyVersion !== null && headers.keyVersion === server.nextKeyVersion);
  if (!allowedVersion) return reject("key_version_rejected");

  const requestSeconds = Number(headers.timestamp);
  const nowSeconds = Math.floor(context.clock.now().getTime() / 1_000);
  if (
    !timestampPattern.test(headers.timestamp) ||
    !Number.isSafeInteger(requestSeconds) ||
    Math.abs(nowSeconds - requestSeconds) > 30
  ) {
    return reject("timestamp_rejected");
  }

  const bodySha256 = createHash("sha256").update(context.rawBody).digest("hex");
  let normalizedTarget: string;
  try {
    normalizedTarget = normalizeRequestTargetV1(context.target);
  } catch {
    return reject("invalid_request");
  }
  const canonical = canonicalizeRequestV1({
    method: context.method.toUpperCase(),
    normalizedTarget,
    bodySha256,
    timestamp: headers.timestamp,
    nonce: headers.nonce,
    serverId: headers.serverId,
    keyVersion: headers.keyVersion,
  });

  let keys: ServerKeys | null;
  try {
    keys = await context.serverKeys.getServerKeys(headers.serverId);
  } catch {
    return reject("authentication_unavailable");
  }
  if (!keys || keys.serverId !== server.id) return reject("key_version_rejected");
  const secret = selectSecret(keys, server, headers.keyVersion);
  if (!secret) return reject("key_version_rejected");
  if (!signatureMatches(canonical, secret, headers.signature)) return reject("signature_rejected");

  let nonceReservation;
  try {
    nonceReservation = await new NonceGuard(context.redis, context.clock).reserve(server.id, headers.nonce);
  } catch (error) {
    if (error instanceof NonceGuardError && error.code === "nonce_reused") return reject("nonce_reused");
    return reject("authentication_unavailable");
  }

  const capabilities = Object.freeze([...server.capabilities]);
  const authenticated: AuthenticatedSkyMpServer = {
    id: server.id,
    environment: server.environment,
    publicName: server.publicName,
    capabilities,
    keyVersion: headers.keyVersion,
  } as AuthenticatedSkyMpServer;
  Object.defineProperties(authenticated, {
    requestDigest: {
      value: Buffer.from(bodySha256, "hex"), enumerable: false, writable: false, configurable: false,
    },
    requestTimestamp: {
      value: new Date(requestSeconds * 1_000), enumerable: false, writable: false, configurable: false,
    },
    nonceDigest: {
      value: Buffer.from(nonceReservation.nonceDigest), enumerable: false, writable: false, configurable: false,
    },
    nonceExpiresAt: {
      value: new Date(nonceReservation.expiresAt), enumerable: false, writable: false, configurable: false,
    },
  });
  return Object.freeze(authenticated);
}
