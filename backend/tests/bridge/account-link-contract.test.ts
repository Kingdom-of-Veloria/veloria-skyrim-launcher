import { describe, expect, it } from "vitest";
import {
  AccountLinkContractError,
  decodeAdmissionChallengeCreated,
  decodeCreateAdmissionChallenge,
  toPublicAdmissionPrompt,
} from "../../src/bridge/admission/account-link-contract.js";

const challengeId = "01900000-0000-7000-8000-000000000001";
const deviceCode = Buffer.alloc(32, 0x41).toString("base64url");

describe("account-link admission contract", () => {
  it("keeps challenge persistence behind fixed digests and binary UUIDs", async () => {
    const repository = await import("../../src/bridge/repositories/admission-challenges.js");
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const connection = {
      execute: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return [{ affectedRows: 1 }];
      },
    };
    await repository.createAdmissionChallenge(connection as never, {
      id: challengeId,
      serverId: "01900000-0000-7000-8000-000000000002",
      deviceCodeDigest: Buffer.alloc(32, 0x11),
      userCodeDigest: Buffer.alloc(32, 0x22),
      connectionGuidDigest: Buffer.alloc(32, 0x33),
      expiresAt: new Date("2026-08-09T12:01:00.000Z"),
      createdAt: new Date("2026-08-09T12:00:00.000Z"),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values.filter(Buffer.isBuffer)).toHaveLength(5);
    expect(calls[0]?.values).not.toContain(deviceCode);
    expect(calls[0]?.values).not.toContain("KOV7-M2PX");
    expect(calls[0]?.values).not.toContain("76561198000000001");
    expect(JSON.stringify(calls)).not.toMatch(/deviceCode|userCode|connectionGuid/iu);
  });

  it("accepts a bounded RakNet GUID and rejects client-selected identity", () => {
    expect(decodeCreateAdmissionChallenge({
      schemaVersion: 1,
      connectionGuid: "76561198000000001",
    })).toEqual({ schemaVersion: 1, connectionGuid: "76561198000000001" });

    for (const invalid of [
      { schemaVersion: 1, connectionGuid: "76561198000000001", accountId: challengeId },
      { schemaVersion: 1, connectionGuid: "2c521baa-3222-4a7d-899a-0a5ec10353e1" },
      { schemaVersion: 1, connectionGuid: "-1" },
      { schemaVersion: 1, connectionGuid: "1".repeat(21) },
    ]) {
      expect(() => decodeCreateAdmissionChallenge(invalid)).toThrowError(
        new AccountLinkContractError("challenge_request_invalid"),
      );
    }
  });

  it("projects only public challenge material to the game", () => {
    const decoded = decodeAdmissionChallengeCreated({
      schemaVersion: 1,
      challengeId,
      deviceCode,
      userCode: "KOV7-M2PX",
      verificationUri: "https://account.kingdomsofveloria.com/link-game",
      expiresAt: "2026-08-09T12:01:00.000Z",
    });

    const prompt = toPublicAdmissionPrompt(decoded);
    expect(prompt).toEqual({
      schemaVersion: 1,
      userCode: "KOV7-M2PX",
      verificationUri: "https://account.kingdomsofveloria.com/link-game",
      expiresAt: "2026-08-09T12:01:00.000Z",
    });
    expect(JSON.stringify(prompt)).not.toContain("deviceCode");
    expect(JSON.stringify(prompt)).not.toContain("challengeId");
    expect(JSON.stringify(prompt).toLowerCase()).not.toContain("ticket");
  });

  it("fails closed on unsafe response fields, codes, origins, and timestamps", () => {
    const valid = {
      schemaVersion: 1,
      challengeId,
      deviceCode,
      userCode: "KOV7-M2PX",
      verificationUri: "https://account.kingdomsofveloria.com/link-game",
      expiresAt: "2026-08-09T12:01:00.000Z",
    };
    for (const invalid of [
      { ...valid, ticket: deviceCode },
      { ...valid, userCode: "kov7-m2px" },
      { ...valid, userCode: "KOV7M2PX" },
      { ...valid, verificationUri: "http://account.kingdomsofveloria.com/link-game" },
      { ...valid, verificationUri: "https://evil.example/link-game" },
      { ...valid, expiresAt: "2026-08-09 12:01:00" },
    ]) {
      expect(() => decodeAdmissionChallengeCreated(invalid)).toThrowError(
        new AccountLinkContractError("challenge_response_invalid"),
      );
    }
  });
});
