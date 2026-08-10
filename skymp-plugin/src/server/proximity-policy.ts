import type { SkyMpServerPort } from "../runtime/server-port.js";
import type { RetainedSession } from "./session-registry.js";

export class ProximityPolicy {
  constructor(
    private readonly port: SkyMpServerPort,
    private readonly maxInteractionUnits: number,
  ) {
    if (!Number.isFinite(maxInteractionUnits) || maxInteractionUnits <= 0) {
      throw new Error("proximity_policy_invalid");
    }
  }

  async assertCurrentWorld(session: RetainedSession): Promise<void> {
    const liveWorld = await this.port.getWorldInstance(session.connectionId);
    if (liveWorld !== session.worldInstance) throw new Error("world_stale");
  }

  async assertTarget(session: RetainedSession, targetReference: string): Promise<void> {
    if (!await this.port.isWithinInteractionRange(
      session.connectionId,
      targetReference,
      this.maxInteractionUnits,
    )) throw new Error("proximity_failed");
  }
}
