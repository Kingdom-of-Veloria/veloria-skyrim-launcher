import { randomInt } from "node:crypto";

const maximumDelayMilliseconds = 300_000;

export interface EventRetrySchedule {
  delayMilliseconds(failedAttempt: number): number;
}

export type RandomIntegerInclusive = (minimum: number, maximum: number) => number;

function productionRandomIntegerInclusive(minimum: number, maximum: number): number {
  return randomInt(minimum, maximum + 1);
}

function fail(): never {
  throw new Error("event_retry_schedule_invalid");
}

export class EqualJitterEventRetrySchedule implements EventRetrySchedule {
  constructor(
    private readonly randomIntegerInclusive: RandomIntegerInclusive = productionRandomIntegerInclusive,
  ) {}

  delayMilliseconds(failedAttempt: number): number {
    if (!Number.isSafeInteger(failedAttempt) || failedAttempt < 1) return fail();
    const ceiling = Math.min(maximumDelayMilliseconds, 1_000 * 2 ** (failedAttempt - 1));
    const lower = Math.floor(ceiling / 2) + 1;
    const delay = this.randomIntegerInclusive(lower, ceiling);
    if (!Number.isSafeInteger(delay) || delay < lower || delay > ceiling) return fail();
    return delay;
  }
}
