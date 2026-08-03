import { createHash } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";

export const skyMpRawBodyLimit = 65_536;

declare module "fastify" {
  interface FastifyRequest {
    readonly rawBody?: Buffer;
    readonly rawBodySha256?: string;
  }
}

function captureRawBody(request: FastifyRequest, body: Buffer): void {
  Object.defineProperty(request, "rawBody", {
    value: Buffer.from(body), enumerable: false, writable: false, configurable: false,
  });
  Object.defineProperty(request, "rawBodySha256", {
    value: createHash("sha256").update(body).digest("hex"),
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

export const rawBodyDigestPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.removeContentTypeParser("application/json");
  fastify.addContentTypeParser(
    /^application\/(?:[A-Za-z0-9!#$&^_.+-]+\+)?json(?:\s*;.*)?$/i,
    { parseAs: "buffer", bodyLimit: skyMpRawBodyLimit },
    (request, body, done) => {
      const bytes = body as Buffer;
      captureRawBody(request, bytes);
      try {
        done(null, JSON.parse(bytes.toString("utf8")));
      } catch (error) {
        done(error as Error);
      }
    },
  );
};

Object.defineProperty(rawBodyDigestPlugin, Symbol.for("skip-override"), { value: true });
Object.defineProperty(rawBodyDigestPlugin, Symbol.for("fastify.display-name"), { value: "kov-raw-body-digest" });
