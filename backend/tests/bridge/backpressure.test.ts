import { describe, expect, it } from "vitest";
import {
  BoundedWebSocketQueue,
  SlowConsumerError,
  type QueuedWebSocket,
} from "../../src/workers/outbox-dispatcher.js";

class ControlledSocket implements QueuedWebSocket {
  readonly sent: string[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  readonly callbacks: Array<(error?: Error) => void> = [];
  send(frame: string, callback: (error?: Error) => void): void {
    this.sent.push(frame);
    this.callbacks.push(callback);
  }
  close(code: number, reason: string): void { this.closes.push({ code, reason }); }
}

class FailingSocket implements QueuedWebSocket {
  readonly closes: Array<{ code: number; reason: string }> = [];
  send(_frame: string, callback: (error?: Error) => void): void {
    callback(new Error("synthetic_transport_failure"));
  }
  close(code: number, reason: string): void { this.closes.push({ code, reason }); }
}

describe("bounded WebSocket backpressure", () => {
  it("disconnects a slow consumer with a retryable code at the message limit", async () => {
    const socket = new ControlledSocket();
    const queue = new BoundedWebSocketQueue({ socket, maximumMessages: 1, maximumBytes: 64 });
    const first = queue.send("committed-event-1");
    const overflow = queue.send("committed-event-2");

    await expect(overflow).rejects.toBeInstanceOf(SlowConsumerError);
    await expect(first).rejects.toBeInstanceOf(SlowConsumerError);
    expect(socket.closes).toEqual([{ code: 1013, reason: "slow_consumer" }]);
  });

  it("enforces UTF-8 queue bytes without splitting or losing the committed event", async () => {
    const socket = new ControlledSocket();
    const queue = new BoundedWebSocketQueue({ socket, maximumMessages: 4, maximumBytes: 4 });

    await expect(queue.send("three-💾-bytes-over-limit")).rejects.toBeInstanceOf(SlowConsumerError);
    expect(socket.sent).toEqual([]);
    expect(socket.closes).toEqual([{ code: 1013, reason: "slow_consumer" }]);
  });

  it("allows replay recovery on a fresh bounded queue after a slow-consumer disconnect", async () => {
    const slowSocket = new ControlledSocket();
    const slowQueue = new BoundedWebSocketQueue({ socket: slowSocket, maximumMessages: 1, maximumBytes: 128 });
    const unsent = slowQueue.send("committed-event-1");
    await expect(slowQueue.send("committed-event-2")).rejects.toBeInstanceOf(SlowConsumerError);
    await expect(unsent).rejects.toBeInstanceOf(SlowConsumerError);

    const socket = new ControlledSocket();
    const recoveredQueue = new BoundedWebSocketQueue({ socket, maximumMessages: 2, maximumBytes: 128 });
    const replay = recoveredQueue.send("committed-event-1");
    socket.callbacks[0]?.();

    await expect(replay).resolves.toBeUndefined();
    expect(socket.sent).toEqual(["committed-event-1"]);
    expect(socket.closes).toEqual([]);
  });

  it("closes and rejects the frame when the transport reports a send failure", async () => {
    const socket = new FailingSocket();
    const queue = new BoundedWebSocketQueue({ socket, maximumMessages: 2, maximumBytes: 128 });

    await expect(queue.send("committed-event-1")).rejects.toBeInstanceOf(SlowConsumerError);
    expect(socket.closes).toEqual([{ code: 1013, reason: "slow_consumer" }]);
  });

  it("disconnects when the transport never completes a send", async () => {
    const socket = new ControlledSocket();
    const queue = new BoundedWebSocketQueue({
      socket,
      maximumMessages: 2,
      maximumBytes: 128,
      sendTimeoutMs: 5,
    });

    await expect(queue.send("committed-event-1")).rejects.toBeInstanceOf(SlowConsumerError);
    expect(socket.closes).toEqual([{ code: 1013, reason: "slow_consumer" }]);
  });
});
