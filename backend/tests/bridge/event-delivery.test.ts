import { describe, expect, it } from "vitest";
import {
  AcknowledgementError,
  AcknowledgementService,
  type AcknowledgementRepository,
  type DeliveredEventProof,
} from "../../src/bridge/events/acknowledge.js";
import { EventChannelSession } from "../../src/bridge/events/channel-session.js";
import { ReplayError, ReplayService, type ReplayRepository } from "../../src/bridge/events/replay.js";
import type { AuthoritativeEventV1 } from "../../src/bridge/events/event-contract.js";
import type { ClaimedAuthoritativeEvent } from "../../src/bridge/events/claim-events.js";

const serverId = "01989c70-0000-7000-8000-000000000001";
const streamId = "01989c70-0000-7000-8000-000000000101";

function event(sequence: number): AuthoritativeEventV1 {
  return {
    eventId: `01989c70-0000-7000-8000-${String(sequence).padStart(12, "0")}`,
    streamId,
    sequence: String(sequence),
    schemaVersion: 1,
    eventType: "bridge.observation.accepted.v1",
    createdAt: new Date(Date.parse("2026-08-04T12:00:00.000Z") + sequence * 1_000).toISOString(),
    payload: {
      version: 1,
      actionType: "bridge.observation.v1",
      aggregateVersion: String(sequence),
      bindingId: "01989c70-0000-7000-8000-000000000201",
      characterId: "01989c70-0000-7000-8000-000000000301",
      observationKind: "presence",
    },
    payloadSha256: "a".repeat(64),
    keyVersion: "channel-v1",
    mac: Buffer.alloc(32, sequence).toString("base64url"),
  };
}

class MemoryAcks implements AcknowledgementRepository {
  cursor = 0n;
  writes: bigint[] = [];
  completed: string[] = [];
  released: string[] = [];
  reconciliations: Array<{ deliveredFrom: bigint; deliveredThrough: bigint; deliveredEvents: readonly DeliveredEventProof[] }> = [];
  async getCursor(): Promise<bigint> { return this.cursor; }
  async reconcileAcknowledgement(input: {
    acknowledgedSequence: bigint;
    deliveredFrom: bigint;
    deliveredThrough: bigint;
    deliveredEvents: readonly DeliveredEventProof[];
  }): Promise<bigint> {
    if (input.acknowledgedSequence <= this.cursor) return this.cursor;
    this.reconciliations.push(input);
    this.cursor = this.cursor > input.acknowledgedSequence ? this.cursor : input.acknowledgedSequence;
    this.writes.push(input.acknowledgedSequence);
    this.completed.push(...input.deliveredEvents.filter((proof) => proof.mode === "claimed").map((proof) => proof.eventId));
    return this.cursor;
  }
  async releaseClaims(input: { claims: readonly ClaimedAuthoritativeEvent[]; disposition: "retry" | "shutdown" }): Promise<void> {
    this.released.push(...input.claims.map((claim) => claim.event.eventId));
  }
}

function claim(sequence: number, deliveryAttempts = 1): ClaimedAuthoritativeEvent {
  return {
    event: event(sequence),
    leaseOwner: "01989c70-0000-7000-8000-000000000401",
    leaseToken: `01989c70-0000-7000-8000-${String(500 + sequence).padStart(12, "0")}`,
    leaseExpiresAt: new Date("2026-08-04T12:01:00.000Z"),
    deliveryAttempts,
  };
}

class MemoryReplay implements ReplayRepository {
  events = [event(1), event(2), event(3)];
  nextSequence = 4n;
  acknowledgedSequence = 0n;
  async canConsume(input: { serverId: string; streamId: string }): Promise<boolean> {
    return input.serverId === serverId && input.streamId === streamId;
  }
  async getCursor(): Promise<bigint> { return this.acknowledgedSequence; }
  async readPage(input: { expectedSequence: bigint; limit: number }): Promise<{ events: AuthoritativeEventV1[]; nextSequence: bigint }> {
    return {
      events: this.events.filter((item) => BigInt(item.sequence) >= input.expectedSequence).slice(0, input.limit),
      nextSequence: this.nextSequence,
    };
  }
  async listConsumerStreams(): Promise<Array<{ streamId: string; acknowledgedSequence: bigint }>> {
    return [{ streamId, acknowledgedSequence: this.acknowledgedSequence }];
  }
}

describe("authoritative event delivery", () => {
  it("sends replay pages in strict sequence order and advances only after an explicit acknowledgement", async () => {
    const frames: unknown[] = [];
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: (frame) => { frames.push(JSON.parse(frame)); },
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
    });

    await session.receive(JSON.stringify({ type: "replay_request", version: 1, streamId, expectedSequence: "1" }));
    expect(frames).toEqual([1, 2, 3].map((sequence) => ({ type: "event", version: 1, event: event(sequence) })));
    await session.receive(JSON.stringify({ type: "replay_request", version: 1, streamId, expectedSequence: "1" }));
    expect(frames.slice(3)).toEqual([1, 2, 3].map((sequence) => ({ type: "event", version: 1, event: event(sequence) })));
    expect(acknowledgements.cursor).toBe(0n);
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "3" }));
    expect(acknowledgements.cursor).toBe(3n);
  });

  it("resends duplicates after acknowledgement loss and resumes after reconnect from the durable cursor", async () => {
    const replaySource = new MemoryReplay();
    const replay = new ReplayService(replaySource);
    const acknowledgements = new MemoryAcks();
    const firstFrames: unknown[] = [];
    const first = new EventChannelSession({ serverId, acknowledgements: new AcknowledgementService(acknowledgements), replay, send: (value) => firstFrames.push(JSON.parse(value)), clock: { now: () => new Date() } });
    await first.receive(JSON.stringify({ type: "replay_request", version: 1, streamId, expectedSequence: "1" }));
    expect(firstFrames).toHaveLength(3);

    const reconnectFrames: unknown[] = [];
    const reconnect = new EventChannelSession({ serverId, acknowledgements: new AcknowledgementService(acknowledgements), replay, send: (value) => reconnectFrames.push(JSON.parse(value)), clock: { now: () => new Date() } });
    await reconnect.resume();
    expect(reconnectFrames).toHaveLength(3);
    await reconnect.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "2" }));
    replaySource.acknowledgedSequence = acknowledgements.cursor;

    const finalFrames: unknown[] = [];
    const final = new EventChannelSession({ serverId, acknowledgements: new AcknowledgementService(acknowledgements), replay, send: (value) => finalFrames.push(JSON.parse(value)), clock: { now: () => new Date() } });
    await final.resume();
    expect(finalFrames).toEqual([{ type: "event", version: 1, event: event(3) }]);
  });

  it("ignores an older acknowledgement and rejects acknowledgement beyond the delivered contiguous frontier", async () => {
    const repository = new MemoryAcks();
    repository.cursor = 2n;
    const service = new AcknowledgementService(repository);
    await expect(service.acknowledge({ serverId, streamId, sequence: "1", deliveredFrom: "1", deliveredThrough: "3", updatedAt: new Date() }))
      .resolves.toBe("2");
    expect(repository.writes).toEqual([]);
    await expect(service.acknowledge({ serverId, streamId, sequence: "4", deliveredFrom: "1", deliveredThrough: "3", updatedAt: new Date() }))
      .rejects.toBeInstanceOf(AcknowledgementError);
  });

  it("pauses on a missing retained sequence instead of skipping to a later event", async () => {
    const source = new MemoryReplay();
    source.events = [event(2), event(3)];
    const replay = new ReplayService(source);
    await expect(replay.loadPage({ serverId, streamId, expectedSequence: "1", limit: 100 }))
      .rejects.toBeInstanceOf(ReplayError);
    source.acknowledgedSequence = 1n;
    await expect(replay.loadPage({ serverId, streamId, expectedSequence: "2", limit: 100 }))
      .resolves.toEqual([event(2), event(3)]);
  });

  it("rejects a replay request that would skip ahead of the durable contiguous cursor", async () => {
    const source = new MemoryReplay();
    source.acknowledgedSequence = 0n;
    await expect(new ReplayService(source).loadPage({
      serverId,
      streamId,
      expectedSequence: "2",
      limit: 100,
    })).rejects.toMatchObject({ code: "replay_gap" });
  });

  it("rejects a first delivered event ahead of the durable cursor and cannot acknowledge across the gap", async () => {
    const acknowledgements = new MemoryAcks();
    const frames: Array<{ type: string; code?: string }> = [];
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: (value) => frames.push(JSON.parse(value)),
      clock: { now: () => new Date() },
    });

    await session.deliver([event(10)]);
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "10" }));

    expect(frames).toEqual([
      { type: "error", version: 1, code: "replay_gap" },
      { type: "error", version: 1, code: "acknowledgement_invalid" },
    ]);
    expect(acknowledgements.cursor).toBe(0n);
    expect(acknowledgements.writes).toEqual([]);
  });

  it("does not serialize an outgoing event that fails its TypeBox envelope", async () => {
    const sent: string[] = [];
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(new MemoryAcks()),
      replay: new ReplayService(new MemoryReplay()),
      send: (value) => sent.push(value),
      clock: { now: () => new Date() },
    });
    const invalid = { ...event(1), payloadSha256: "not-a-digest" } as AuthoritativeEventV1;
    await expect(session.deliver([invalid])).rejects.toThrow("frame_invalid");
    expect(sent).toEqual([]);
  });

  it("uses TypeBox-exact ack, replay_request, heartbeat, and error envelopes", async () => {
    const frames: Array<{ type?: string; code?: string }> = [];
    const session = new EventChannelSession({ serverId, acknowledgements: new AcknowledgementService(new MemoryAcks()), replay: new ReplayService(new MemoryReplay()), send: (value) => frames.push(JSON.parse(value)), clock: { now: () => new Date("2026-08-04T12:00:00.000Z") } });
    await session.heartbeat();
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "1", extra: true }));
    expect(frames).toEqual([
      { type: "heartbeat", version: 1, sentAt: "2026-08-04T12:00:00.000Z" },
      { type: "error", version: 1, code: "frame_invalid" },
    ]);
  });

  it("completes fenced outbox claims with the durable acknowledgement and releases them on disconnect", async () => {
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({ serverId, acknowledgements: new AcknowledgementService(acknowledgements), replay: new ReplayService(new MemoryReplay()), send: () => {}, clock: { now: () => new Date() } });
    await session.deliverClaimed([claim(1), claim(2)]);
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "2" }));
    expect(acknowledgements.completed).toEqual([event(1).eventId, event(2).eventId]);
    expect(acknowledgements.cursor).toBe(2n);

    const disconnected = new EventChannelSession({ serverId, acknowledgements: new AcknowledgementService(acknowledgements), replay: new ReplayService(new MemoryReplay()), send: () => {}, clock: { now: () => new Date() } });
    await disconnected.deliverClaimed([claim(3)]);
    await disconnected.close();
    expect(acknowledgements.released).toEqual([event(3).eventId]);
  });

  it("records socket-local replay and claimed proofs only after send and supplies an exact contiguous range", async () => {
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: () => {},
      clock: { now: () => new Date() },
    });

    await session.deliverClaimed([claim(1)]);
    await session.deliver([event(1), event(2)]);
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "2" }));

    expect(acknowledgements.reconciliations).toEqual([expect.objectContaining({
      deliveredFrom: 1n,
      deliveredThrough: 2n,
      deliveredEvents: [
        {
          mode: "claimed",
          eventId: event(1).eventId,
          streamId,
          sequence: "1",
          leaseOwner: claim(1).leaseOwner,
          leaseToken: claim(1).leaseToken,
          deliveryAttempts: 1,
        },
        { mode: "replay", eventId: event(2).eventId, streamId, sequence: "2" },
      ],
    })]);
  });

  it("keeps the newest successfully sent claim fence without allowing replay to downgrade it", async () => {
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: () => {},
      clock: { now: () => new Date() },
    });
    const first = claim(1, 1);
    const reclaimed = {
      ...claim(1, 2),
      leaseToken: "01989c70-0000-7000-8000-000000000599",
    };

    await session.deliverClaimed([first]);
    await session.deliverClaimed([reclaimed]);
    await session.deliver([event(1)]);
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "1" }));

    expect(acknowledgements.reconciliations[0]?.deliveredEvents).toEqual([expect.objectContaining({
      mode: "claimed",
      leaseToken: reclaimed.leaseToken,
      deliveryAttempts: 2,
    })]);
  });

  it("does not create a delivery proof when the socket queue rejects the event", async () => {
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: async () => { throw new Error("synthetic_queue_rejection"); },
      clock: { now: () => new Date() },
    });

    await expect(session.deliverClaimed([claim(1)])).rejects.toThrow("synthetic_queue_rejection");
    expect(acknowledgements.reconciliations).toEqual([]);
  });

  it("prunes acknowledged proofs and bounds each stream to one hundred outstanding events", async () => {
    const frames: Array<{ type: string; code?: string }> = [];
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: (value) => { frames.push(JSON.parse(value)); },
      clock: { now: () => new Date() },
    });
    const events = Array.from({ length: 101 }, (_, index) => event(index + 1));

    await session.deliver(events);
    expect(frames.filter((frame) => frame.type === "event")).toHaveLength(100);
    expect(frames.at(-1)).toEqual({ type: "error", version: 1, code: "temporarily_unavailable" });
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "100" }));
    await session.deliver([event(101)]);
    await session.receive(JSON.stringify({ type: "ack", version: 1, streamId, sequence: "101" }));

    expect(acknowledgements.reconciliations.at(-1)).toMatchObject({
      deliveredFrom: 101n,
      deliveredThrough: 101n,
      deliveredEvents: [{ mode: "replay", eventId: event(101).eventId, streamId, sequence: "101" }],
    });
  });

  it("rejects duplicated or wrong-stream proof ranges before repository mutation", async () => {
    const repository = new MemoryAcks();
    const service = new AcknowledgementService(repository);
    const proof = { mode: "replay", eventId: event(1).eventId, streamId, sequence: "1" } as const;

    for (const deliveredEvents of [
      [proof, proof],
      [{ ...proof, streamId: "01989c70-0000-7000-8000-000000000999" }],
    ]) {
      await expect(service.acknowledge({
        serverId, streamId, sequence: "1", deliveredFrom: "1", deliveredThrough: "1",
        deliveredEvents, updatedAt: new Date(),
      })).rejects.toBeInstanceOf(AcknowledgementError);
    }
    expect(repository.reconciliations).toEqual([]);
  });

  it("keeps a transport-failed claim fenced for dispatcher quarantine", async () => {
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: async () => { throw new Error("synthetic_transport_failure"); },
      clock: { now: () => new Date() },
    });

    await expect(session.deliverClaimed([claim(1)])).rejects.toThrow("synthetic_transport_failure");
    await session.close();
    expect(acknowledgements.released).toEqual([]);
  });

  it("quarantines a fifth delivery that disconnects before acknowledgement", async () => {
    const acknowledgements = new MemoryAcks();
    const quarantined: string[] = [];
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      quarantine: { recordFailure: async (input) => { quarantined.push(input.eventId); return true; } },
      send: () => {},
      clock: { now: () => new Date("2026-08-04T12:05:00.000Z") },
    });
    await session.deliverClaimed([claim(1, 5)]);
    await session.close();

    expect(quarantined).toEqual([event(1).eventId]);
    expect(acknowledgements.released).toEqual([]);
  });

  it("never reschedules a fifth genuine failure when quarantine is temporarily unavailable", async () => {
    const acknowledgements = new MemoryAcks();
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      send: () => {},
      clock: { now: () => new Date("2026-08-04T12:05:00.000Z") },
    });
    await session.deliverClaimed([claim(1, 5)]);

    await session.close("retry");

    expect(acknowledgements.released).toEqual([]);
  });

  it("releases a fifth reserved attempt without quarantine during graceful shutdown", async () => {
    const acknowledgements = new MemoryAcks();
    const quarantined: string[] = [];
    const session = new EventChannelSession({
      serverId,
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(new MemoryReplay()),
      quarantine: { recordFailure: async (input) => { quarantined.push(input.eventId); return true; } },
      send: () => {},
      clock: { now: () => new Date("2026-08-04T12:05:00.000Z") },
    });
    await session.deliverClaimed([claim(1, 5)]);

    await session.close("shutdown");

    expect(quarantined).toEqual([]);
    expect(acknowledgements.released).toEqual([event(1).eventId]);
  });
});
