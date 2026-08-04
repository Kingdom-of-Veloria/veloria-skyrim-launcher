import { describe, expect, it } from "vitest";
import { claimEvents } from "../../src/bridge/events/claim-events.js";
import { uuidToBuffer } from "../../src/db/uuid.js";

const owner = "01989c50-0000-7000-8000-000000000701";
const characterId = "01989c50-0000-7000-8000-000000000702";

function row(suffix: number, sequence: number, sharedExpiry: Date) {
  const value = String(suffix).padStart(12, "0");
  return {
    id: uuidToBuffer(`01989c50-0000-7000-8000-${value}`),
    stream_id: uuidToBuffer(`01989c51-0000-7000-8000-${value}`),
    sequence_number: String(sequence),
    event_type: "bridge.observation.accepted.v1",
    schema_version: 1,
    payload: {
      version: 1,
      actionType: "bridge.observation.v1",
      aggregateVersion: String(sequence),
      bindingId: `01989c52-0000-7000-8000-${value}`,
      characterId,
      observationKind: "presence",
    },
    payload_digest: Buffer.alloc(32),
    event_key_version: "v1",
    event_mac: Buffer.alloc(32),
    delivery_attempts: 0,
    created_at: new Date("2026-08-04T12:00:00.000Z"),
    lease_expires_at: sharedExpiry,
  };
}

describe("authoritative event claim expiry", () => {
  it("gives every sequentially updated row a fresh database lease", async () => {
    const sharedExpiry = new Date(Date.now() + 20);
    const candidates = [row(711, 1, sharedExpiry), row(712, 1, sharedExpiry)];
    let updates = 0;
    let readbacks = 0;
    const leased: Array<{ id: Uint8Array; token: Uint8Array }> = [];
    const connection = {
      execute: async (sql: string, values: unknown[] = []) => {
        if (sql.includes("FROM outbox_events AS candidate")) return [candidates];
        if (sql.includes("SET delivery_lease_expires_at = DATE_ADD") && !sql.includes("delivery_attempts = delivery_attempts + 1")) {
          return [{ affectedRows: 2 }];
        }
        if (sql.startsWith("UPDATE outbox_events")) {
          updates += 1;
          if (updates === 2) await new Promise((resolve) => setTimeout(resolve, 60));
          leased.push({ id: values[3] as Uint8Array, token: values[1] as Uint8Array });
          return [{ affectedRows: 1 }];
        }
        if (sql.includes("SELECT id, delivery_lease_token")) {
          return [leased.map((lease) => ({
            id: lease.id,
            delivery_lease_token: lease.token,
            delivery_lease_expires_at: new Date(Date.now() + 1_000),
            delivery_attempts: 1,
            lease_live: 1,
          }))];
        }
        if (sql.includes("delivery_lease_expires_at") && sql.includes("lease_live")) {
          readbacks += 1;
          return [[{
            delivery_lease_expires_at: new Date(Date.now() + (readbacks === 1 ? 20 : 1_000)),
            delivery_attempts: 1,
            lease_live: 1,
          }]];
        }
        throw new Error(`unexpected_sql:${sql}`);
      },
    };

    const claims = await claimEvents(connection as never, {
      leaseOwner: owner,
      leaseDurationSeconds: 1,
      limit: 2,
      maximumAttempts: 3,
    });
    expect(claims).toHaveLength(2);
    expect(claims.every((claim) => claim.leaseExpiresAt.getTime() > Date.now())).toBe(true);
  });
});
