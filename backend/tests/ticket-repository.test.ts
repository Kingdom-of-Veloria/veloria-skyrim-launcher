import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { uuidToBuffer } from "../src/db/uuid.js";
import { MySqlTicketRepository } from "../src/repositories/tickets.js";

describe("game-ticket repository access boundary", () => {
  it("fails closed when a populated legacy database has an ambiguous access digest", async () => {
    const now = new Date("2026-08-04T12:00:00.000Z");
    const accountId = "01987056-0000-7000-8000-000000000851";
    const row = {
      account_id: uuidToBuffer(accountId),
      session_auth_version: "1",
      access_expires_at: new Date("2026-08-04T12:15:00.000Z"),
      used_at: null,
      revoked_at: null,
      account_auth_version: "1",
      state: "active",
      email_verified_at: now,
      game_ready: 1,
    } as RowDataPacket;
    let executeCount = 0;
    const transaction = {
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      async execute() {
        executeCount += 1;
        return [[row, { ...row }] as RowDataPacket[], []];
      },
    } as unknown as PoolConnection;
    const pool = { getConnection: async () => transaction } as unknown as Pool;
    const repository = new MySqlTicketRepository(pool);

    await expect(repository.issue({
      id: "01987056-0000-7000-8000-000000000852",
      accessDigest: Buffer.alloc(32, 0x51),
      ticketDigest: Buffer.alloc(32, 0x52),
      purpose: "admission",
      audience: "skymp:test:veloria-one",
      environment: "test",
      expiresAt: new Date("2026-08-04T12:01:00.000Z"),
      createdAt: now,
      audit: {
        id: "01987056-0000-7000-8000-000000000853",
        correlationId: "01987056-0000-7000-8000-000000000854",
        sourceHash: null,
      },
    })).resolves.toBe("invalid_access");
    expect(executeCount).toBe(1);
  });
});
