import {
  canonicalWorldCellCommandBytes,
  parseStoredWorldCellResponse,
  type WorldCellCommandV1,
  type WorldCellResponseV1,
} from "../bridge/world-cells/world-cell-contract.js";
import type { ReferenceHttpRequest, ReferenceHttpResponse, ReferenceHttpSigner } from "./http-signer.js";

const target = "/internal/skymp/v1/world-cells/commands";
const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface WorldCellSnapshotV1 {
  zoneId: string; zoneKey: string; zoneDefinitionVersion: string;
  cellId: string; cellKey: string; cellDefinitionVersion: string; cellRevision: string;
  objects: readonly { objectDefinitionId: string; objectKey: string; definitionVersion: string; stateKey: string; objectVersion: string }[];
}

export class WorldCellClient {
  constructor(private readonly options: {
    signer: Pick<ReferenceHttpSigner, "sign">;
    random: { uuidV7(): string };
    transport(request: ReferenceHttpRequest): Promise<ReferenceHttpResponse>;
    applySnapshot(snapshot: WorldCellSnapshotV1): void | Promise<void>;
    applyObjectState(mutation: { cellId: string; objectDefinitionId: string; stateKey: string; objectVersion: string; cellRevision: string; changeId: string }): void | Promise<void>;
  }) {}

  acquireLease(intent: { zoneKey: string; cellKey: string }): Promise<WorldCellResponseV1> {
    return this.execute("world-cell.acquire-lease.v1", intent);
  }

  renewLease(intent: { cellId: string; leaseId: string; fencingToken: string }): Promise<WorldCellResponseV1> {
    return this.execute("world-cell.renew-lease.v1", intent);
  }

  mutateObjectState(intent: {
    cellId: string; leaseId: string; fencingToken: string; objectDefinitionId: string;
    expectedObjectVersion: string; targetStateKey: string;
  }): Promise<WorldCellResponseV1> {
    return this.execute("world-cell.mutate-object-state.v1", intent);
  }

  private async execute(commandType: WorldCellCommandV1["commandType"], intent: WorldCellCommandV1["intent"]): Promise<WorldCellResponseV1> {
    const idempotencyKey = this.options.random.uuidV7();
    const correlationId = this.options.random.uuidV7();
    if (!uuidV7Pattern.test(idempotencyKey) || !uuidV7Pattern.test(correlationId)) throw new Error("reference_adapter_configuration_invalid");
    const command = { contractVersion: 1, commandVersion: 1, commandType, idempotencyKey, correlationId, intent } as WorldCellCommandV1;
    const exactBody = canonicalWorldCellCommandBytes(command);
    let response: ReferenceHttpResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await this.options.transport(this.options.signer.sign("POST", target, exactBody));
        if (response.statusCode !== 503) break;
      } catch {
        if (attempt === 1) throw new Error("world_cell_transport_failed");
      }
    }
    if (!response) throw new Error("world_cell_transport_failed");
    if (response.statusCode !== 200 && response.statusCode !== 409) throw new Error("world_cell_request_failed");
    let parsed: WorldCellResponseV1;
    try { parsed = parseStoredWorldCellResponse(Buffer.from(response.body)); } catch { throw new Error("world_cell_response_invalid"); }
    if (parsed.commandType !== commandType || (parsed.outcome === "accepted") !== (response.statusCode === 200)) throw new Error("world_cell_response_invalid");
    if (parsed.outcome === "rejected" && parsed.correlationId !== correlationId) throw new Error("world_cell_response_invalid");
    if (parsed.outcome === "accepted" && parsed.commandType === "world-cell.acquire-lease.v1") {
      if (command.commandType !== "world-cell.acquire-lease.v1" || parsed.cellId !== parsed.snapshot.cellId ||
        parsed.snapshot.zoneKey !== command.intent.zoneKey || parsed.snapshot.cellKey !== command.intent.cellKey) {
        throw new Error("world_cell_response_invalid");
      }
      await this.options.applySnapshot(parsed.snapshot);
    } else if (parsed.outcome === "accepted" && parsed.commandType === "world-cell.renew-lease.v1") {
      if (command.commandType !== "world-cell.renew-lease.v1" || parsed.cellId !== command.intent.cellId ||
        parsed.leaseId !== command.intent.leaseId || parsed.fencingToken !== command.intent.fencingToken) {
        throw new Error("world_cell_response_invalid");
      }
    } else if (parsed.outcome === "accepted" && parsed.commandType === "world-cell.mutate-object-state.v1") {
      if (command.commandType !== "world-cell.mutate-object-state.v1" || parsed.objectDefinitionId !== command.intent.objectDefinitionId ||
        parsed.targetStateKey !== command.intent.targetStateKey) throw new Error("world_cell_response_invalid");
      await this.options.applyObjectState({ cellId: command.intent.cellId, objectDefinitionId: parsed.objectDefinitionId, stateKey: parsed.targetStateKey,
        objectVersion: parsed.objectVersion, cellRevision: parsed.cellRevision, changeId: parsed.changeId });
    }
    return parsed;
  }
}
