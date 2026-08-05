import type { FastifyPluginAsync } from "fastify";
import type { BridgeClock } from "../bridge/types.js";
import type { RedisStore } from "../redis/redis-store.js";
import {
  SkyMpAuthenticationError,
  type AuthenticatedSkyMpServer,
  type SkyMpServerMetadataProvider,
  verifySkyMpRequest,
} from "../bridge/security/hmac.js";
import type { ServerKeyProvider } from "../bridge/security/server-keys.js";
import { applyCapturedBodySemantics, SkyMpBodyError } from "./raw-body-digest.js";
import type { BridgeTelemetry } from "../bridge/observability/metrics.js";

export interface SkyMpAuthPluginOptions {
  serverKeys: ServerKeyProvider;
  servers: SkyMpServerMetadataProvider;
  redis: RedisStore;
  clock: BridgeClock;
  expectedEnvironment: "development" | "test" | "production";
  telemetry?: BridgeTelemetry;
}

declare module "fastify" {
  interface FastifyContextConfig {
    skyMpAuthenticated?: boolean;
    skyMpJsonBody?: boolean;
  }
  interface FastifyRequest {
    readonly skyMpServer?: AuthenticatedSkyMpServer;
  }
}

export const skyMpAuthPlugin: FastifyPluginAsync<SkyMpAuthPluginOptions> = async (fastify, options) => {
  fastify.addHook("preValidation", async (request, reply) => {
    if (request.routeOptions.config.skyMpAuthenticated !== true) return;
    try {
      const authenticated = await verifySkyMpRequest({
        method: request.method,
        target: request.raw.url ?? request.url,
        rawBody: request.rawBodyCaptureComplete && request.rawBody
          ? request.rawBody
          : (() => { throw new SkyMpAuthenticationError("invalid_request"); })(),
        headers: request.headers,
        rawHeaders: request.raw.rawHeaders,
        clock: options.clock,
        redis: options.redis,
        serverKeys: options.serverKeys,
        servers: options.servers,
        expectedEnvironment: options.expectedEnvironment,
      });
      Object.defineProperty(request, "skyMpServer", {
        value: authenticated,
        enumerable: false,
        writable: false,
        configurable: false,
      });
      if (request.routeOptions.config.skyMpJsonBody === true) {
        const contentType = request.headers["content-type"];
        if (
          typeof contentType !== "string" ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)
        ) {
          return reply.code(415).send({ code: "unsupported_media_type" });
        }
      }
      try {
        applyCapturedBodySemantics(request);
      } catch (error) {
        if (error instanceof SkyMpBodyError) {
          return reply.code(error.statusCode).send({ code: error.code });
        }
        return reply.code(400).send({ code: "invalid_body" });
      }
    } catch (error) {
      if (error instanceof SkyMpAuthenticationError && error.code !== "authentication_unavailable") {
        options.telemetry?.observe("hmac_rejection_total", 1, {
          outcomeCode: "rejected", environment: options.expectedEnvironment,
        });
        if (error.code === "nonce_reused") {
          options.telemetry?.observe("nonce_replay_total", 1, {
            outcomeCode: "rejected", environment: options.expectedEnvironment,
          });
        }
      }
      if (!(error instanceof SkyMpAuthenticationError)) {
        return reply.code(401).send({ code: "skymp_auth_failed" });
      }
      return reply.code(error.code === "authentication_unavailable" ? 503 : 401).send({
        code: "skymp_auth_failed",
      });
    }
  });
};

Object.defineProperty(skyMpAuthPlugin, Symbol.for("skip-override"), { value: true });
Object.defineProperty(skyMpAuthPlugin, Symbol.for("fastify.display-name"), { value: "kov-skymp-auth" });
