import { describe, expect, it } from "vitest";
import { createSafeLogger } from "../src/server/safe-log.js";

describe("safe structured logging", () => {
  it("drops credentials and unknown fields before serialization", () => {
    const lines: string[] = [];
    createSafeLogger(lines.push.bind(lines)).info("admission_failed", {
      correlationId: "01900000-0000-7000-8000-000000000001",
      reasonCode: "challenge_expired",
      ticket: "opaque-ticket",
      requestSecret: "private-key",
      nested: { authorization: "Bearer hidden" },
    });

    const output = lines.join("\n");
    expect(output).not.toContain("opaque-ticket");
    expect(output).not.toContain("private-key");
    expect(output).not.toContain("Bearer hidden");
    expect(JSON.parse(output)).toEqual({
      level: "info",
      event: "admission_failed",
      correlationId: "01900000-0000-7000-8000-000000000001",
      reasonCode: "challenge_expired",
    });
  });

  it("serializes every allowed field and no other field", () => {
    const lines: string[] = [];
    createSafeLogger(lines.push.bind(lines)).warn("stream_reconnecting", {
      correlationId: "correlation-1",
      connectionId: "connection-1",
      bindingId: "binding-1",
      characterId: "character-1",
      state: "reconnecting",
      reasonCode: "response_lost",
      streamId: "stream-1",
      sequence: "42",
      durationMs: 125,
      ignored: "drop-me",
    });

    expect(JSON.parse(lines[0]!)).toEqual({
      level: "warn",
      event: "stream_reconnecting",
      correlationId: "correlation-1",
      connectionId: "connection-1",
      bindingId: "binding-1",
      characterId: "character-1",
      state: "reconnecting",
      reasonCode: "response_lost",
      streamId: "stream-1",
      sequence: "42",
      durationMs: 125,
    });
  });

  it("does not serialize object values through an allowed field", () => {
    const lines: string[] = [];
    createSafeLogger(lines.push.bind(lines)).error("binding_failed", {
      bindingId: { ticket: "nested-ticket" },
      durationMs: Number.NaN,
    });

    expect(JSON.parse(lines[0]!)).toEqual({ level: "error", event: "binding_failed" });
    expect(lines[0]).not.toContain("nested-ticket");
  });
});
