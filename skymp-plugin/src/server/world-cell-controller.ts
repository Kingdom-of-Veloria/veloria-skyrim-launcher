import type { WorldCellClient } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import type { TrustedCellDefinition, TrustedWorldCellCatalog } from "./world-cell-catalog.js";

type WorldClient = Pick<WorldCellClient, "acquireLease" | "renewLease" | "mutateObjectState">;
type Snapshot = Extract<Awaited<ReturnType<WorldCellClient["acquireLease"]>>, {
  outcome: "accepted";
  commandType: "world-cell.acquire-lease.v1";
}>["snapshot"];

interface RetainedObject {
  readonly objectDefinitionId: string;
  readonly objectKey: string;
  readonly stateKey: string;
  readonly objectVersion: string;
}

interface ActiveCellAuthority {
  readonly definition: TrustedCellDefinition;
  readonly cellId: string;
  readonly leaseId: string;
  readonly fencingToken: string;
  leaseExpiresAt: string;
  cellRevision: string;
  readonly objects: Map<string, RetainedObject>;
}

function retainedObjects(snapshot: Snapshot): Map<string, RetainedObject> {
  return new Map(snapshot.objects.map((object) => [object.objectKey, Object.freeze({
    objectDefinitionId: object.objectDefinitionId,
    objectKey: object.objectKey,
    stateKey: object.stateKey,
    objectVersion: object.objectVersion,
  })]));
}

function exactInteraction(value: unknown): value is {
  type: "world.interact.request.v1";
  objectKey: string;
  targetStateKey: string;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === 3 && keys.includes("type") && keys.includes("objectKey") && keys.includes("targetStateKey")
    && record.type === "world.interact.request.v1"
    && typeof record.objectKey === "string" && typeof record.targetStateKey === "string";
}

export class WorldCellController {
  #active: ActiveCellAuthority | undefined;

  constructor(private readonly options: {
    catalog: TrustedWorldCellCatalog;
    client: WorldClient;
  }) {}

  async enter(skyMpWorldInstance: string, skyMpCellReference: string): Promise<boolean> {
    const definition = this.options.catalog.resolve(skyMpWorldInstance, skyMpCellReference);
    if (!definition) {
      this.#active = undefined;
      return false;
    }
    if (this.#active?.definition === definition) return true;
    this.#active = undefined;
    const response = await this.options.client.acquireLease({
      zoneKey: definition.backendZoneKey,
      cellKey: definition.backendCellKey,
    });
    if (response.outcome !== "accepted" || response.commandType !== "world-cell.acquire-lease.v1") return false;
    this.#active = {
      definition,
      cellId: response.cellId,
      leaseId: response.leaseId,
      fencingToken: response.fencingToken,
      leaseExpiresAt: response.leaseExpiresAt,
      cellRevision: response.snapshot.cellRevision,
      objects: retainedObjects(response.snapshot),
    };
    return true;
  }

  async renew(): Promise<boolean> {
    const active = this.#active;
    if (!active) return false;
    try {
      const response = await this.options.client.renewLease({
        cellId: active.cellId,
        leaseId: active.leaseId,
        fencingToken: active.fencingToken,
      });
      if (response.outcome !== "accepted" || response.commandType !== "world-cell.renew-lease.v1") {
        this.#active = undefined;
        return false;
      }
      active.leaseExpiresAt = response.leaseExpiresAt;
      return true;
    } catch {
      this.#active = undefined;
      return false;
    }
  }

  shouldRenew(now: Date, marginMs = 10_000): boolean {
    if (!this.#active || !Number.isFinite(now.getTime()) || !Number.isInteger(marginMs) || marginMs < 0) return false;
    return new Date(this.#active.leaseExpiresAt).getTime() - now.getTime() <= marginMs;
  }

  async mutate(objectKey: string, targetStateKey: string): Promise<boolean> {
    const active = this.#active;
    if (!active) return false;
    const allowedStates = active.definition.mutableObjects[objectKey];
    const object = active.objects.get(objectKey);
    if (!object || !allowedStates?.includes(targetStateKey)) return false;
    try {
      const response = await this.options.client.mutateObjectState({
        cellId: active.cellId,
        leaseId: active.leaseId,
        fencingToken: active.fencingToken,
        objectDefinitionId: object.objectDefinitionId,
        expectedObjectVersion: object.objectVersion,
        targetStateKey,
      });
      if (response.outcome !== "accepted" || response.commandType !== "world-cell.mutate-object-state.v1") {
        this.#active = undefined;
        return false;
      }
      active.cellRevision = response.cellRevision;
      active.objects.set(objectKey, Object.freeze({
        ...object,
        stateKey: response.targetStateKey,
        objectVersion: response.objectVersion,
      }));
      return true;
    } catch {
      this.#active = undefined;
      return false;
    }
  }

  async handleClientMessage(payload: unknown): Promise<boolean> {
    if (!exactInteraction(payload)) return false;
    return await this.mutate(payload.objectKey, payload.targetStateKey);
  }

  leave(): void {
    this.#active = undefined;
  }
}
