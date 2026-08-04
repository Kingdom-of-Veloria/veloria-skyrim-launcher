import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import {
  BridgeChannelCredentialService,
  ChannelCredentialError,
  type ChannelCredentialRecord,
  type ChannelCredentialRepository,
} from "../../src/bridge/security/channel-credentials.js";
import {
  ActiveChannelRegistry,
  authorizeChannelUpgrade,
  isSecureBridgeTransport,
} from "../../src/bridge/events/channel-session.js";
import { AcknowledgementService } from "../../src/bridge/events/acknowledge.js";
import { ReplayService } from "../../src/bridge/events/replay.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const serverId = "01989c70-0000-7000-8000-000000000001";
const otherServerId = "01989c70-0000-7000-8000-000000000002";
const credential = Buffer.alloc(32, 0x41).toString("base64url");
const requestSecret = Buffer.from("task-seven-request-secret-32bytes", "utf8");

class MemoryCredentials implements ChannelCredentialRepository {
  records: ChannelCredentialRecord[] = [];
  reservations = new Map<string, { token: string; expiresAt: Date }>();

  async insert(record: ChannelCredentialRecord): Promise<void> {
    this.records.push({ ...record, credentialDigest: Buffer.from(record.credentialDigest) });
  }

  async reserve(input: {
    credentialDigest: Uint8Array;
    serverId: string;
    environment: "development" | "test" | "production";
    reservationToken: string;
    reservedAt: Date;
    reservationExpiresAt: Date;
  }): Promise<ChannelCredentialRecord | null> {
    const found = this.records.find((record) =>
      Buffer.from(record.credentialDigest).equals(Buffer.from(input.credentialDigest)) &&
      record.serverId === input.serverId && record.environment === input.environment &&
      record.revokedAt === null && record.expiresAt > input.reservedAt,
    );
    if (!found) return null;
    const current = this.reservations.get(found.id);
    if (current && current.expiresAt > input.reservedAt) return null;
    this.reservations.set(found.id, { token: input.reservationToken, expiresAt: input.reservationExpiresAt });
    return { ...found, credentialDigest: Buffer.from(found.credentialDigest) };
  }

  async commitReservation(input: { credentialId: string; reservationToken: string; consumedAt: Date }): Promise<boolean> {
    const found = this.records.find((record) => record.id === input.credentialId && record.revokedAt === null);
    if (!found || this.reservations.get(found.id)?.token !== input.reservationToken) return false;
    found.revokedAt = input.consumedAt;
    this.reservations.delete(found.id);
    return true;
  }

  async releaseReservation(input: { credentialId: string; reservationToken: string }): Promise<void> {
    if (this.reservations.get(input.credentialId)?.token === input.reservationToken) {
      this.reservations.delete(input.credentialId);
    }
  }
}

function service(repository = new MemoryCredentials(), status: "active" | "disabled" = "active") {
  return {
    repository,
    service: new BridgeChannelCredentialService({
      repository,
      clock: { now: () => new Date(now) },
      random: {
        bytes: (length) => Buffer.alloc(length, 0x41),
        uuidV7: () => "01989c70-0000-7000-8000-000000000010",
      },
      servers: {
        async findServerById(requested) {
          return requested === serverId ? {
            id: serverId,
            environment: "test" as const,
            status,
            publicName: "Task Seven",
            currentKeyVersion: "request-v1",
            nextKeyVersion: null,
            capabilities: ["events"],
          } : null;
        },
      },
    }),
  };
}

describe("SkyMP channel credentials", () => {
  it("issues through normal HMAC HTTPS with no-store and never places the credential in a URL", async () => {
    const repository = new MemoryCredentials();
    const credentials = service(repository).service;
    const app = await buildApp({
      mode: "test",
      dependencies: { clock: { now: () => new Date(now) } },
      skyMpAuthentication: {
        serverKeys: { async getServerKeys() { return { serverId, current: { version: "request-v1", secret: requestSecret } }; } },
        servers: { async findServerById(requested) { return requested === serverId ? { id: serverId, environment: "test", status: "active", publicName: "Task Seven", currentKeyVersion: "request-v1", nextKeyVersion: null, capabilities: ["events"] } : null; } },
      },
      skyMpEventChannels: {
        issue: credentials,
        credentials,
        acknowledgements: new AcknowledgementService({ async getCursor() { return 0n; }, async advanceCursor() {} }),
        replay: new ReplayService({ async canConsume() { return false; }, async getCursor() { return 0n; }, async readPage() { return { events: [], nextSequence: 1n }; }, async listConsumerStreams() { return []; } }),
        registry: new ActiveChannelRegistry(1),
      },
    });
    const body = Buffer.from("{}", "utf8");
    const target = "/internal/skymp/v1/channels";
    const timestamp = String(Math.floor(now.getTime() / 1_000));
    const nonce = "task-seven-channel-route-nonce-0001";
    const canonical = [
      "KOV-HMAC-V1", "POST", target, createHash("sha256").update(body).digest("hex"),
      timestamp, nonce, serverId, "request-v1",
    ].join("\n");
    const response = await app.inject({
      method: "POST",
      url: target,
      headers: {
        "content-type": "application/json",
        "x-kov-server-id": serverId,
        "x-kov-key-version": "request-v1",
        "x-kov-timestamp": timestamp,
        "x-kov-nonce": nonce,
        "x-kov-signature": createHmac("sha256", requestSecret).update(canonical).digest("base64url"),
      },
      payload: body,
    });
    expect(response.statusCode).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ credential, expiresAt: "2026-08-04T12:00:30.000Z", scopes: ["events:read", "events:ack"] });
    expect(target).not.toContain(credential);
    const queryAttempt = await app.inject({
      method: "GET",
      url: `/internal/skymp/v1/events/socket?credential=${credential}`,
      headers: { "x-kov-server-id": serverId },
    });
    expect(queryAttempt.statusCode).toBe(401);
    expect(queryAttempt.body).not.toContain(credential);
    await app.close();
  });

  it("issues an exact 30-second, server/environment/scope-bound credential and stores only its digest", async () => {
    const setup = service();
    const issued = await setup.service.issue({
      server: {
        id: serverId,
        environment: "test",
        publicName: "Task Seven",
        capabilities: ["events"],
        keyVersion: "request-v1",
      } as never,
    });

    expect(issued).toEqual({
      credential,
      expiresAt: "2026-08-04T12:00:30.000Z",
      scopes: ["events:read", "events:ack"],
    });
    expect(setup.repository.records).toHaveLength(1);
    expect(setup.repository.records[0]).toMatchObject({
      serverId,
      environment: "test",
      scopes: ["events:read", "events:ack"],
      createdAt: now,
      expiresAt: new Date("2026-08-04T12:00:30.000Z"),
      revokedAt: null,
    });
    expect(Buffer.from(setup.repository.records[0]!.credentialDigest).toString("hex"))
      .toBe(createHash("sha256").update("veloria:bridge-channel:v1\0").update(credential).digest("hex"));
    expect(JSON.stringify(setup.repository.records)).not.toContain(credential);
  });

  it("atomically permits one exact upgrade and rejects replay, wrong server, wrong environment, and expiry", async () => {
    const setup = service();
    await setup.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
    await expect(setup.service.consume({ credential, serverId, environment: "test" }))
      .resolves.toMatchObject({ serverId, environment: "test", scopes: ["events:read", "events:ack"] });
    await expect(setup.service.consume({ credential, serverId, environment: "test" }))
      .rejects.toBeInstanceOf(ChannelCredentialError);

    for (const mismatch of [
      { serverId: otherServerId, environment: "test" as const },
      { serverId, environment: "production" as const },
    ]) {
      const fresh = service();
      await fresh.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
      await expect(fresh.service.consume({ credential, ...mismatch })).rejects.toMatchObject({ code: "channel_denied" });
    }

    const expired = service();
    await expired.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
    expired.repository.records[0]!.expiresAt = now;
    await expect(expired.service.consume({ credential, serverId, environment: "test" }))
      .rejects.toMatchObject({ code: "channel_denied" });
  });

  it("exclusively reserves, refunds, and then consumes one credential", async () => {
    const setup = service();
    await setup.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
    const reserved = await setup.service.reserve({ credential, serverId, environment: "test" });
    await expect(setup.service.reserve({ credential, serverId, environment: "test" }))
      .rejects.toMatchObject({ code: "channel_denied" });
    expect(setup.repository.records[0]?.revokedAt).toBeNull();

    await reserved.release();
    const retried = await setup.service.reserve({ credential, serverId, environment: "test" });
    await expect(retried.commit()).resolves.toMatchObject({ serverId, scopes: ["events:read", "events:ack"] });
    expect(setup.repository.records[0]?.revokedAt).toEqual(now);
    await expect(setup.service.reserve({ credential, serverId, environment: "test" }))
      .rejects.toMatchObject({ code: "channel_denied" });
  });

  it("rejects a stored credential whose durable scopes were narrowed or reordered", async () => {
    for (const scopes of [
      ["events:read"],
      ["events:ack", "events:read"],
    ] as const) {
      const setup = service();
      await setup.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
      setup.repository.records[0]!.scopes = scopes as never;
      await expect(setup.service.consume({ credential, serverId, environment: "test" }))
        .rejects.toMatchObject({ code: "channel_denied" });
    }
  });

  it("does not let mutable server metadata move an issued credential into another environment", async () => {
    const repository = new MemoryCredentials();
    let environment: "test" | "production" = "test";
    const credentials = new BridgeChannelCredentialService({
      repository,
      clock: { now: () => new Date(now) },
      random: { bytes: (length) => Buffer.alloc(length, 0x41), uuidV7: () => "01989c70-0000-7000-8000-000000000010" },
      servers: { async findServerById() { return { id: serverId, environment, status: "active", publicName: "Task Seven", currentKeyVersion: "v1", nextKeyVersion: null, capabilities: ["events"] }; } },
    });
    await credentials.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
    environment = "production";
    await expect(credentials.consume({ credential, serverId, environment: "production" }))
      .rejects.toMatchObject({ code: "channel_denied" });
    expect(repository.records[0]).toMatchObject({ environment: "test", scopes: ["events:read", "events:ack"] });
  });

  it("rejects a disabled server at issuance and at upgrade", async () => {
    await expect(service(undefined, "disabled").service.issue({
      server: { id: serverId, environment: "test", capabilities: ["events"] } as never,
    })).rejects.toMatchObject({ code: "channel_denied" });

    const setup = service();
    await setup.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
    const disabledConsumer = new BridgeChannelCredentialService({
      repository: setup.repository,
      clock: { now: () => new Date(now) },
      random: { bytes: () => Buffer.alloc(32), uuidV7: () => serverId },
      servers: { async findServerById() { return { id: serverId, environment: "test", status: "disabled", publicName: "disabled", currentKeyVersion: "v1", nextKeyVersion: null, capabilities: ["events"] }; } },
    });
    await expect(disabledConsumer.consume({ credential, serverId, environment: "test" }))
      .rejects.toMatchObject({ code: "channel_denied" });
  });

  it("enforces one live channel per server and releases the slot on disconnect", () => {
    const registry = new ActiveChannelRegistry(1);
    const first = registry.open(serverId);
    expect(() => registry.open(serverId)).toThrow("channel_limit_reached");
    first.close();
    expect(registry.open(serverId).serverId).toBe(serverId);
  });

  it("accepts only an Authorization header, never a query credential, and consumes before reserving a channel", async () => {
    const setup = service();
    await setup.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
    const registry = new ActiveChannelRegistry(1);
    await expect(authorizeChannelUpgrade({
      authorization: `BridgeChannel ${credential}`,
      requestTarget: "/internal/skymp/v1/events/socket",
      serverId,
      environment: "test",
      credentials: setup.service,
      registry,
    })).resolves.toMatchObject({ serverId, scopes: ["events:read", "events:ack"] });

    const fresh = service();
    await fresh.service.issue({ server: { id: serverId, environment: "test", capabilities: ["events"] } as never });
    await expect(authorizeChannelUpgrade({
      authorization: undefined,
      requestTarget: `/internal/skymp/v1/events/socket?credential=${credential}`,
      serverId,
      environment: "test",
      credentials: fresh.service,
      registry: new ActiveChannelRegistry(1),
    })).rejects.toMatchObject({ code: "channel_denied" });
    expect(JSON.stringify({ requestTarget: "/internal/skymp/v1/events/socket" })).not.toContain(credential);
  });

  it("requires direct TLS or an exact trusted HTTPS proxy marker in production", () => {
    expect(isSecureBridgeTransport("production", { encrypted: true })).toBe(true);
    expect(isSecureBridgeTransport("production", { encrypted: false, forwardedProto: "https", trustedProxy: true })).toBe(true);
    expect(isSecureBridgeTransport("production", { encrypted: false, forwardedProto: "https", trustedProxy: false })).toBe(false);
    expect(isSecureBridgeTransport("production", { encrypted: false, forwardedProto: "http", trustedProxy: true })).toBe(false);
    expect(isSecureBridgeTransport("test", { encrypted: false })).toBe(true);
  });
});
