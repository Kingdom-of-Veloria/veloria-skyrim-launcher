import { createHash } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";

export const skyMpRawBodyLimit = 65_536;

export class SkyMpBodyError extends Error {
  constructor(
    readonly code: "invalid_body" | "unsupported_media_type",
    readonly statusCode: 400 | 415,
  ) {
    super(code);
    this.name = "SkyMpBodyError";
  }
}

declare module "fastify" {
  interface FastifyRequest {
    readonly rawBody?: Buffer;
    readonly rawBodySha256?: string;
    readonly rawBodyCaptureComplete?: true;
  }
}

function captureRawBody(request: FastifyRequest, body: Buffer): void {
  if (request.rawBodyCaptureComplete) return;
  const exactBytes = Buffer.from(body);
  Object.defineProperty(request, "rawBody", {
    value: exactBytes, enumerable: false, writable: false, configurable: false,
  });
  Object.defineProperty(request, "rawBodySha256", {
    value: createHash("sha256").update(exactBytes).digest("hex"),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(request, "rawBodyCaptureComplete", {
    value: true, enumerable: false, writable: false, configurable: false,
  });
}

function mediaType(request: FastifyRequest): string | undefined {
  const header = request.headers["content-type"];
  if (typeof header !== "string") return undefined;
  return header.split(";", 1)[0]?.trim().toLowerCase();
}

export function applyCapturedBodySemantics(request: FastifyRequest): void {
  const body = request.rawBody;
  if (!request.rawBodyCaptureComplete || !body) {
    throw new SkyMpBodyError("invalid_body", 400);
  }
  const contentType = mediaType(request);
  if (body.length === 0 && contentType === undefined) {
    request.body = undefined;
    return;
  }
  if (contentType === "application/json" || contentType?.endsWith("+json")) {
    try {
      request.body = JSON.parse(body.toString("utf8"));
      return;
    } catch {
      throw new SkyMpBodyError("invalid_body", 400);
    }
  }
  if (contentType === "text/plain") {
    request.body = body.toString("utf8");
    return;
  }
  if (contentType === "application/octet-stream") {
    request.body = Buffer.from(body);
    return;
  }
  throw new SkyMpBodyError("unsupported_media_type", 415);
}

export const rawBodyDigestPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: skyMpRawBodyLimit },
    (request, body, done) => {
      const bytes = body as Buffer;
      captureRawBody(request, bytes);
      done(null, bytes);
    },
  );

  fastify.addHook("preValidation", async (request, reply) => {
    if (!request.rawBodyCaptureComplete && request.body === undefined) {
      captureRawBody(request, Buffer.alloc(0));
    }
    if (request.routeOptions.config.skyMpAuthenticated === true) return;
    try {
      applyCapturedBodySemantics(request);
    } catch (error) {
      if (error instanceof SkyMpBodyError) {
        return reply.code(error.statusCode).send({
          error: error.code === "invalid_body" ? "request_invalid" : "unsupported_media_type",
        });
      }
      return reply.code(400).send({ error: "request_invalid" });
    }
  });
};

Object.defineProperty(rawBodyDigestPlugin, Symbol.for("skip-override"), { value: true });
Object.defineProperty(rawBodyDigestPlugin, Symbol.for("fastify.display-name"), { value: "kov-raw-body-digest" });
