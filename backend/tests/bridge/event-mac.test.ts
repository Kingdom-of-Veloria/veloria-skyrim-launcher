import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAuthoritativePayloadV1,
  canonicalPayloadBytesV1,
  type BridgeObservationAcceptedPayloadV1,
} from "../../src/bridge/events/event-contract.js";
import {
  FileChannelKeyProvider,
  canonicalizeAuthoritativeEventV1,
  parseChannelKeyDocument,
  payloadSha256V1,
  signAuthoritativeEventV1,
  verifyAuthoritativeEventV1,
  type ChannelKeyProvider,
  type ChannelKeys,
} from "../../src/bridge/events/event-mac.js";

const eventId = "01989c50-0000-7000-8000-000000000203";
const streamId = "01989c50-0000-7000-8000-000000000204";
const createdAt = "2026-08-04T12:00:00.000Z";
const payload: BridgeObservationAcceptedPayloadV1 = {
  version: 1,
  actionType: "bridge.observation.v1",
  aggregateVersion: "1",
  bindingId: "01989c50-0000-7000-8000-000000000201",
  characterId: "01989c50-0000-7000-8000-000000000202",
  observationKind: "presence",
};
const expectedPayload = '{"actionType":"bridge.observation.v1","aggregateVersion":"1","bindingId":"01989c50-0000-7000-8000-000000000201","characterId":"01989c50-0000-7000-8000-000000000202","observationKind":"presence","version":1}';
const expectedDigest = "da11e328113a5a5bc49a9bb9ba03a3b10ec0f125e37f640c8503d1853930bf35";
const expectedCanonical = [
  "KOV-EVENT-V1",
  eventId,
  streamId,
  "1",
  "1",
  "bridge.observation.accepted.v1",
  createdAt,
  expectedDigest,
].join("\n");
const expectedMac = "QajpbvaHf6YPrALu-doa9EzuI15iSx13LSCofv984qc";
const current = { version: "channel-v1", secret: Buffer.alloc(32, 0x41) };
const next = { version: "channel-v2", secret: Buffer.alloc(32, 0x42) };
const temporaryDirectories: string[] = [];

function provider(keys: ChannelKeys): ChannelKeyProvider {
  return { getChannelKeys: async () => keys };
}

function unsigned() {
  return {
    eventId,
    streamId,
    sequence: "1",
    schemaVersion: 1 as const,
    eventType: "bridge.observation.accepted.v1" as const,
    createdAt,
    payload,
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("canonical authoritative event v1", () => {
  it("uses closed canonical payload bytes and the fixed digest vector", () => {
    expect(canonicalPayloadBytesV1("bridge.observation.accepted.v1", payload).toString("utf8"))
      .toBe(expectedPayload);
    expect(payloadSha256V1("bridge.observation.accepted.v1", payload)).toBe(expectedDigest);
  });

  it("covers exactly the approved event fields in the fixed MAC vector", async () => {
    const event = await signAuthoritativeEventV1(unsigned(), provider({ current }));
    expect(canonicalizeAuthoritativeEventV1(event)).toBe(expectedCanonical);
    expect(event).toEqual({
      ...unsigned(),
      payloadSha256: expectedDigest,
      keyVersion: "channel-v1",
      mac: expectedMac,
    });
    await expect(verifyAuthoritativeEventV1(event, provider({ current }))).resolves.toBe(true);
  });

  it("signs only with current and verifies current-next overlap", async () => {
    const currentEvent = await signAuthoritativeEventV1(unsigned(), provider({ current, next }));
    expect(currentEvent.keyVersion).toBe("channel-v1");

    const nextEvent = await signAuthoritativeEventV1(unsigned(), provider({ current: next }));
    await expect(verifyAuthoritativeEventV1(nextEvent, provider({ current, next }))).resolves.toBe(true);
    await expect(verifyAuthoritativeEventV1(nextEvent, provider({ current }))).resolves.toBe(false);
  });

  it("rejects modified payloads, metadata, digests, MACs, and unknown keys", async () => {
    const event = await signAuthoritativeEventV1(unsigned(), provider({ current }));
    const cases = [
      { ...event, payload: { ...payload, observationKind: "interaction" as const } },
      { ...event, sequence: "2" },
      { ...event, payloadSha256: "0".repeat(64) },
      { ...event, mac: `${event.mac.slice(0, -1)}A` },
      { ...event, keyVersion: "retired-v0" },
    ];
    for (const modified of cases) {
      await expect(verifyAuthoritativeEventV1(modified, provider({ current }))).resolves.toBe(false);
    }
  });

  it("rejects noncanonical, open, floating, unsafe, or version-mismatched payloads", () => {
    const invalid = [
      { ...payload, extra: "open" },
      { ...payload, version: 2 },
      { ...payload, aggregateVersion: "01" },
      { ...payload, aggregateVersion: "18446744073709551616" },
      { ...payload, unsafeNumber: Number.MAX_SAFE_INTEGER + 1 },
      { ...payload, floating: 1.5 },
    ];
    for (const candidate of invalid) {
      expect(() => canonicalPayloadBytesV1("bridge.observation.accepted.v1", candidate as never))
        .toThrow("authoritative_event_invalid");
    }
  });

  it("rejects symbol-keyed draft, payload, and event properties", async () => {
    const secret = Symbol("secret");
    const draft = {
      version: 1 as const,
      actionType: "bridge.observation.v1" as const,
      bindingId: payload.bindingId,
      characterId: payload.characterId,
      observationKind: "presence" as const,
      [secret]: "draft-secret",
    };
    expect(() => buildAuthoritativePayloadV1("bridge.observation.accepted.v1", draft, "1"))
      .toThrow("authoritative_event_invalid");

    const finalPayload = { ...payload, [secret]: "payload-secret" };
    expect(() => canonicalPayloadBytesV1("bridge.observation.accepted.v1", finalPayload))
      .toThrow("authoritative_event_invalid");

    const event = await signAuthoritativeEventV1(unsigned(), provider({ current }));
    await expect(verifyAuthoritativeEventV1({ ...event, [secret]: "event-secret" }, provider({ current })))
      .resolves.toBe(false);
    await expect(verifyAuthoritativeEventV1({
      ...event,
      payload: { ...event.payload, [secret]: "nested-secret" },
    }, provider({ current }))).resolves.toBe(false);
    await expect(signAuthoritativeEventV1({ ...unsigned(), [secret]: "unsigned-secret" }, provider({ current })))
      .rejects.toThrow("authoritative_event_invalid");
  });

  it("rejects hidden, accessor, and custom-prototype payload or event surprises", async () => {
    const hidden = { ...payload };
    Object.defineProperty(hidden, "hidden", { value: "secret", enumerable: false });
    expect(() => canonicalPayloadBytesV1("bridge.observation.accepted.v1", hidden))
      .toThrow("authoritative_event_invalid");

    const accessor = { ...payload };
    let accessorReads = 0;
    Object.defineProperty(accessor, "characterId", {
      enumerable: true,
      get: () => { accessorReads += 1; return payload.characterId; },
    });
    expect(() => canonicalPayloadBytesV1("bridge.observation.accepted.v1", accessor))
      .toThrow("authoritative_event_invalid");
    await expect(signAuthoritativeEventV1({ ...unsigned(), payload: accessor }, provider({ current })))
      .rejects.toThrow("authoritative_event_invalid");
    expect(accessorReads).toBe(0);

    const inherited = Object.assign(Object.create({ hidden: "secret" }) as object, payload);
    expect(() => canonicalPayloadBytesV1("bridge.observation.accepted.v1", inherited as never))
      .toThrow("authoritative_event_invalid");

    const event = await signAuthoritativeEventV1(unsigned(), provider({ current }));
    const hiddenEvent = { ...event };
    Object.defineProperty(hiddenEvent, "hidden", { value: "secret", enumerable: false });
    await expect(verifyAuthoritativeEventV1(hiddenEvent, provider({ current }))).resolves.toBe(false);

    const accessorEvent = { ...event };
    Object.defineProperty(accessorEvent, "streamId", { enumerable: true, get: () => event.streamId });
    await expect(verifyAuthoritativeEventV1(accessorEvent, provider({ current }))).resolves.toBe(false);

    const inheritedEvent = Object.assign(Object.create({ hidden: "secret" }) as object, event);
    await expect(verifyAuthoritativeEventV1(inheritedEvent, provider({ current }))).resolves.toBe(false);
  });

  it("parses exact external current-next keys and returns defensive secret copies", async () => {
    const document = {
      schemaVersion: 1,
      current: { version: current.version, secret: Buffer.from(current.secret).toString("base64url") },
      next: { version: next.version, secret: Buffer.from(next.secret).toString("base64url") },
    };
    expect(parseChannelKeyDocument(document)).toEqual({ current, next });

    const directory = await mkdtemp(join(tmpdir(), "veloria-channel-keys-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "channel-keys.json");
    await writeFile(filePath, JSON.stringify(document), "utf8");
    const fileProvider = new FileChannelKeyProvider(filePath);
    const first = await fileProvider.getChannelKeys();
    first.current.secret[0] = 0xff;
    const second = await fileProvider.getChannelKeys();
    expect(second.current.secret[0]).toBe(0x41);
    expect(second.next?.secret[0]).toBe(0x42);
  });

  it.each([
    null,
    {},
    { schemaVersion: 2, current },
    { schemaVersion: 1, current, unexpected: true },
    { schemaVersion: 1, current: { version: "channel-v1", secret: "short" } },
    { schemaVersion: 1, current: { version: "channel-v1", secret: Buffer.alloc(32).toString("base64") } },
    { schemaVersion: 1, current: { version: "same", secret: Buffer.alloc(32).toString("base64url") }, next: { version: "same", secret: Buffer.alloc(32, 1).toString("base64url") } },
  ])("fails closed on malformed channel key documents %#", (document) => {
    expect(() => parseChannelKeyDocument(document)).toThrow("channel_key_file_invalid");
  });
});
