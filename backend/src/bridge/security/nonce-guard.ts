import { createHash } from "node:crypto";
import type { RedisStore } from "../../redis/redis-store.js";
import type { BridgeClock } from "../types.js";

export type NonceGuardErrorCode = "nonce_reused" | "nonce_unavailable";

export class NonceGuardError extends Error {
  constructor(readonly code: NonceGuardErrorCode) {
    super(code);
    this.name = "NonceGuardError";
  }
}

export interface DurableNonceReservation {
  nonceDigest: Uint8Array;
  expiresAt: Date;
}

export class NonceGuard {
  constructor(
    private readonly redis: RedisStore,
    private readonly clock: BridgeClock = { now: () => new Date() },
  ) {}

  async reserve(serverId: string, nonce: string): Promise<DurableNonceReservation> {
    const digest = createHash("sha256").update(nonce, "utf8").digest();
    const key = `nonce:${serverId}:${digest.toString("hex")}`;
    let reserved: boolean;
    try {
      reserved = await this.redis.setIfAbsent(key, "used", 120);
    } catch {
      throw new NonceGuardError("nonce_unavailable");
    }
    if (!reserved) throw new NonceGuardError("nonce_reused");
    return {
      nonceDigest: digest,
      expiresAt: new Date(this.clock.now().getTime() + 120_000),
    };
  }
}
