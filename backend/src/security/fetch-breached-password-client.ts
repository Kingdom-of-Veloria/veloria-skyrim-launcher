import type { BreachedPasswordClient, BreachedPasswordRequest, BreachedPasswordResponse } from "./breached-passwords.js";

export function createFetchBreachedPasswordClient(endpoint: string): BreachedPasswordClient {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("breach_client_configuration_invalid");
  }
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password
    || parsed.search || parsed.hash) throw new Error("breach_client_configuration_invalid");
  return Object.freeze({
    endpoint: parsed.toString().replace(/\/$/u, ""),
    async request(request: BreachedPasswordRequest): Promise<BreachedPasswordResponse> {
      try {
        const response = await fetch(request.url, {
          method: request.method,
          redirect: request.redirect,
          headers: request.headers,
          signal: request.signal,
        });
        if (!response.body) throw new Error("breach_client_unavailable");
        return {
          statusCode: response.status,
          contentType: response.headers.get("content-type") ?? undefined,
          url: response.url,
          body: response.body as AsyncIterable<Uint8Array>,
        };
      } catch {
        throw new Error("breach_client_unavailable");
      }
    },
  });
}
