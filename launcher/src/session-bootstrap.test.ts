import { describe, expect, it, vi } from "vitest";

import { SessionBootstrap } from "./session-bootstrap";

const session = {
  sessionId: "session-1",
  username: "StaffAlice",
  role: "staff",
  whitelisted: true,
  approvedCharacter: true,
  refreshExpiresAt: "2099-09-02T12:00:00Z",
};

describe("remembered session bootstrap", () => {
  it("does not contact authentication while Fastify is unavailable", async () => {
    const restoreSession = vi.fn(async () => session);
    const bootstrap = new SessionBootstrap();

    await expect(bootstrap.restore({ restoreSession }, false)).resolves.toBeNull();
    expect(restoreSession).not.toHaveBeenCalled();
  });

  it("restores once after Fastify becomes ready", async () => {
    const restoreSession = vi.fn(async () => session);
    const bootstrap = new SessionBootstrap();

    await bootstrap.restore({ restoreSession }, false);
    await expect(bootstrap.restore({ restoreSession }, true)).resolves.toEqual(session);
    await expect(bootstrap.restore({ restoreSession }, true)).resolves.toBeNull();
    expect(restoreSession).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent readiness notifications", async () => {
    let resolve!: (value: typeof session) => void;
    const restoreSession = vi.fn(() => new Promise<typeof session>((done) => { resolve = done; }));
    const bootstrap = new SessionBootstrap();

    const first = bootstrap.restore({ restoreSession }, true);
    const second = bootstrap.restore({ restoreSession }, true);
    resolve(session);

    await expect(first).resolves.toEqual(session);
    await expect(second).resolves.toEqual(session);
    expect(restoreSession).toHaveBeenCalledTimes(1);
  });

  it("allows a later retry after a transient restore failure", async () => {
    const restoreSession = vi.fn()
      .mockRejectedValueOnce(new Error("authentication unavailable"))
      .mockResolvedValueOnce(session);
    const bootstrap = new SessionBootstrap();

    await expect(bootstrap.restore({ restoreSession }, true)).rejects.toThrow("authentication unavailable");
    await expect(bootstrap.restore({ restoreSession }, true)).resolves.toEqual(session);
  });
});
