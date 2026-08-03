import { beforeEach, describe, expect, it, vi } from "vitest";

describe("launcher foundation", () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '<main id="app"></main>';
  });

  it("keeps game launch disabled in the development foundation", async () => {
    await import("./main");

    const playButton = document.querySelector<HTMLButtonElement>("button");
    expect(playButton).not.toBeNull();
    expect(playButton?.disabled).toBe(true);
    expect(playButton?.textContent).toContain("Play unavailable");
  });
});
