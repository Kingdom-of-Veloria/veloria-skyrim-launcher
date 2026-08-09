import { describe, expect, it, vi } from "vitest";
import { EqualJitterEventRetrySchedule } from "../../src/bridge/events/retry-schedule.js";

describe("equal-jitter event retry schedule", () => {
  it.each([
    { attempt: 1, lower: 501, ceiling: 1_000 },
    { attempt: 2, lower: 1_001, ceiling: 2_000 },
    { attempt: 3, lower: 2_001, ceiling: 4_000 },
    { attempt: 4, lower: 4_001, ceiling: 8_000 },
    { attempt: 10, lower: 150_001, ceiling: 300_000 },
  ])("uses the bounded equal-jitter range for attempt $attempt", ({ attempt, lower, ceiling }) => {
    const randomIntegerInclusive = vi.fn((minimum: number) => minimum);
    const schedule = new EqualJitterEventRetrySchedule(randomIntegerInclusive);

    expect(schedule.delayMilliseconds(attempt)).toBe(lower);
    expect(randomIntegerInclusive).toHaveBeenCalledWith(lower, ceiling);
  });

  it("accepts the inclusive ceiling and always returns a positive delay", () => {
    const schedule = new EqualJitterEventRetrySchedule((_minimum, maximum) => maximum);

    expect([1, 2, 3, 4].map((attempt) => schedule.delayMilliseconds(attempt)))
      .toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid failed attempt %s before using randomness",
    (failedAttempt) => {
      const randomIntegerInclusive = vi.fn(() => 1);
      const schedule = new EqualJitterEventRetrySchedule(randomIntegerInclusive);

      expect(() => schedule.delayMilliseconds(failedAttempt)).toThrowError("event_retry_schedule_invalid");
      expect(randomIntegerInclusive).not.toHaveBeenCalled();
    },
  );

  it.each([
    { result: 500, description: "below the lower bound" },
    { result: 1_001, description: "above the ceiling" },
    { result: 750.5, description: "non-integral" },
  ])("rejects a random result $description", ({ result }) => {
    const schedule = new EqualJitterEventRetrySchedule(() => result);

    expect(() => schedule.delayMilliseconds(1)).toThrowError("event_retry_schedule_invalid");
  });
});
