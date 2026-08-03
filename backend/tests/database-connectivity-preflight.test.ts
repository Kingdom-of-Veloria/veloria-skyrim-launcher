import { describe, expect, it } from "vitest";
import { verifyTlsConnection } from "../scripts/check-database-connectivity.mjs";

describe("database connectivity preflight TLS verification", () => {
  it("accepts an encrypted and authorized socket behind mysql2's promise wrapper", () => {
    expect(() =>
      verifyTlsConnection({
        connection: { stream: { encrypted: true, authorized: true } },
      }),
    ).not.toThrow();
  });

  it.each([
    { connection: { stream: { encrypted: false, authorized: true } } },
    { connection: { stream: { encrypted: true, authorized: false } } },
    { connection: {} },
    {},
  ])("rejects a missing, unencrypted, or unauthorized socket", (connection) => {
    expect(() => verifyTlsConnection(connection)).toThrow("tls_not_verified");
  });
});
