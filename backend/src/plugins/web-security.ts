import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import type { FastifyInstance } from "fastify";

const productionWebsiteOrigin = "https://kingdomsofveloria.com";

function exactOrigin(value: string): string {
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      parsed.origin !== value
    ) {
      throw new Error("web_security_configuration_invalid");
    }
    return value;
  } catch {
    throw new Error("web_security_configuration_invalid");
  }
}

export function allowedWebsiteOrigins(
  mode: "development" | "production" | "test",
  origins: readonly string[],
): ReadonlySet<string> {
  if (origins.length < 1 || origins.length > 8 || new Set(origins).size !== origins.length) {
    throw new Error("web_security_configuration_invalid");
  }
  const allowed = new Set(origins.map(exactOrigin));
  if (mode === "production" && (
    allowed.size !== 1 || !allowed.has(productionWebsiteOrigin)
  )) {
    throw new Error("web_security_configuration_invalid");
  }
  return allowed;
}

export async function registerWebSecurity(app: FastifyInstance, options: {
  mode: "development" | "production" | "test";
  websiteOrigins: readonly string[];
}): Promise<ReadonlySet<string>> {
  const allowed = allowedWebsiteOrigins(options.mode, options.websiteOrigins);
  await app.register(cookie);
  await app.register(cors, {
    credentials: true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["content-type", "x-csrf-token"],
    origin(origin, callback) {
      callback(null, typeof origin === "string" && allowed.has(origin));
    },
  });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    frameguard: { action: "deny" },
    hsts: options.mode === "production"
      ? { maxAge: 31_536_000, includeSubDomains: true, preload: false }
      : false,
    noSniff: true,
    referrerPolicy: { policy: "no-referrer" },
  });
  return allowed;
}
