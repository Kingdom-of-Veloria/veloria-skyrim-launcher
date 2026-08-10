import type { WorldCellClient } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import { TrustedWorldCellCatalog } from "../../src/server/world-cell-catalog.js";
import { WorldCellController } from "../../src/server/world-cell-controller.js";

type Acquire = Awaited<ReturnType<WorldCellClient["acquireLease"]>>;
type Renew = Awaited<ReturnType<WorldCellClient["renewLease"]>>;
type Mutate = Awaited<ReturnType<WorldCellClient["mutateObjectState"]>>;

const ids = Array.from({ length: 8 }, (_value, index) => `019c0000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`);

export function createWorldCellHarness(options: { renewRejected?: boolean } = {}) {
  const commands: Array<{ type: string; intent: unknown }> = [];
  let mutationCount = 0;
  const acquire: Acquire = {
    version: 1, outcome: "accepted", commandType: "world-cell.acquire-lease.v1",
    cellId: ids[0]!, leaseId: ids[1]!, fencingToken: "7", leaseExpiresAt: "2030-01-01T00:00:30.000Z",
    snapshot: {
      zoneId: ids[2]!, zoneKey: "tamriel", zoneDefinitionVersion: "1",
      cellId: ids[0]!, cellKey: "arrival.01", cellDefinitionVersion: "1", cellRevision: "1",
      objects: [{ objectDefinitionId: ids[3]!, objectKey: "arrival-gate", definitionVersion: "1", stateKey: "closed", objectVersion: "1" }],
    },
  };
  const client = {
    acquireLease: async (intent: { zoneKey: string; cellKey: string }) => {
      commands.push({ type: "acquire", intent });
      return acquire;
    },
    renewLease: async (intent: { cellId: string; leaseId: string; fencingToken: string }) => {
      commands.push({ type: "renew", intent });
      if (options.renewRejected) return {
        version: 1, outcome: "rejected", commandType: "world-cell.renew-lease.v1",
        code: "cell_lease_fenced", correlationId: ids[4]!,
      } as Renew;
      return {
        version: 1, outcome: "accepted", commandType: "world-cell.renew-lease.v1",
        cellId: ids[0]!, leaseId: ids[1]!, fencingToken: "7", leaseExpiresAt: "2030-01-01T00:01:00.000Z",
      } as Renew;
    },
    mutateObjectState: async (intent: {
      cellId: string; leaseId: string; fencingToken: string; objectDefinitionId: string;
      expectedObjectVersion: string; targetStateKey: string;
    }) => {
      commands.push({ type: "mutate", intent });
      mutationCount += 1;
      return {
        version: 1, outcome: "accepted", commandType: "world-cell.mutate-object-state.v1",
        changeId: ids[5]!, cellRevision: "2", objectDefinitionId: ids[3]!,
        targetStateKey: intent.targetStateKey, objectVersion: "2",
      } as Mutate;
    },
  };
  const catalog = new TrustedWorldCellCatalog([{
    skyMpWorldInstance: "world:tamriel",
    skyMpCellReference: "cell:arrival",
    backendZoneKey: "tamriel",
    backendCellKey: "arrival.01",
    mutableObjects: { "arrival-gate": ["closed", "open"] },
  }]);
  const controller = new WorldCellController({ catalog, client });
  return {
    enter: async () => controller.enter("world:tamriel", "cell:arrival"),
    renew: async () => controller.renew(),
    mutate: async (objectKey: string, targetStateKey: string) => controller.mutate(objectKey, targetStateKey),
    clientMessage: async (payload: unknown) => controller.handleClientMessage(payload),
    commands: () => commands,
    mutationCount: () => mutationCount,
  };
}
