import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { uuidToBuffer } from "../src/db/uuid.js";
import { MySqlSessionRepository } from "../src/repositories/sessions.js";

const token = "synthetic-repository-web-session";
const csrf = "synthetic-repository-csrf-token";
const accountId = "01987056-0000-7000-8000-000000000650";
const now = new Date("2026-08-03T12:00:00.000Z");
const expiresAt = new Date("2026-08-03T20:00:00.000Z");

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

describe("web-session repository boundary", () => {
  it("finds only a digest-addressed active session and never sends the credential to SQL", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const pool = {
      async execute(sql: string, values: unknown[]) {
        calls.push({ sql, values });
        return [[{
          account_id: uuidToBuffer(accountId),
          csrf_digest: sha256(csrf),
          expires_at: expiresAt,
          id: uuidToBuffer(accountId),
          email_display: "Player@Example.com",
          character_name_display: "Elara Snow",
          email_verified_at: now,
          state: "active",
          game_ready: 1,
          whitelist_state: "approved",
          version: "1",
          auth_version: "1",
          created_at: now,
          updated_at: now,
        }] as RowDataPacket[], []];
      },
    } as unknown as Pool;
    const repository = new MySqlSessionRepository(pool);

    await expect(repository.findWebSession(token, now)).resolves.toEqual({
      accountId,
      account: {
        id: accountId,
        emailDisplay: "Player@Example.com",
        characterNameDisplay: "Elara Snow",
        emailVerifiedAt: now,
        state: "active",
        gameReady: true,
        whitelistState: "approved",
        version: 1n,
        authVersion: 1n,
        createdAt: now,
        updatedAt: now,
      },
      csrfDigest: sha256(csrf),
      expiresAt,
    });
    expect(calls[0]?.values).toEqual([sha256(token), now]);
    expect(JSON.stringify(calls)).not.toContain(token);
  });

  it("defensively rejects a session row whose account is no longer email verified", async () => {
    const pool = {
      async execute() {
        return [[{
          account_id: uuidToBuffer(accountId),
          csrf_digest: sha256(csrf),
          expires_at: expiresAt,
          id: uuidToBuffer(accountId),
          email_display: "Player@Example.com",
          character_name_display: "Elara Snow",
          email_verified_at: null,
          state: "active",
          game_ready: 1,
          version: "1",
          auth_version: "2",
          created_at: now,
          updated_at: now,
        }] as RowDataPacket[], []];
      },
    } as unknown as Pool;

    await expect(new MySqlSessionRepository(pool).findWebSession(token, now)).resolves.toBeNull();
  });

  it("revokes by digest idempotently without returning existence", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const pool = {
      async execute(sql: string, values: unknown[]) {
        calls.push({ sql, values });
        return [{ affectedRows: calls.length === 1 ? 1 : 0 }, []];
      },
    } as unknown as Pool;
    const repository = new MySqlSessionRepository(pool);
    await expect(repository.revokeWebSession(token, now)).resolves.toBeUndefined();
    await expect(repository.revokeWebSession(token, now)).resolves.toBeUndefined();
    expect(calls.map((call) => call.values)).toEqual([
      [now, sha256(token)],
      [now, sha256(token)],
    ]);
    expect(JSON.stringify(calls)).not.toContain(token);
  });
});
