import { createHash, timingSafeEqual } from "node:crypto";
import type { Pool, PoolConnection } from "mysql2/promise";
import type { AuthenticatedSkyMpServer } from "../security/hmac.js";
import type { BridgeRandom } from "../types.js";
import { createSecurityNonce } from "../repositories/nonces.js";
import {
  WorldCellRepositoryError,
  appendWorldObjectStateChange,
  createWorldCellCommand,
  databaseTime,
  deleteInitialWorldCellLease,
  finalizeWorldCellCommand,
  findWorldCellCommand,
  listWorldCellSnapshotObjects,
  lockOrCreateWorldCellLease,
  lockWorldCellAuthority,
  lockWorldCellLeaseCredential,
  lockWorldCellState,
  lockWorldObjectState,
  renewWorldCellLease,
  updateWorldCellLease,
  updateWorldCellRevision,
  updateWorldObjectState,
  type StoredWorldCellCommand,
  type WorldCellAuthority,
  type WorldCellLeaseCredential,
} from "../repositories/world-cells.js";
import { withTransaction } from "../../db/transaction.js";
import {
  WorldCellContractError,
  canonicalWorldCellResponseBytes,
  parseStoredWorldCellResponse,
  parseUnsignedDecimal,
  worldCellResponseStatus,
  type WorldCellCommandV1,
  type WorldCellResponseV1,
} from "./world-cell-contract.js";

export interface SkyMpWorldCellService {
  execute(input: { command: WorldCellCommandV1; server: AuthenticatedSkyMpServer }): Promise<{ statusCode: number; body: Buffer }>;
}

export type WorldCellFaultPoint =
  | "after_nonce_insert" | "after_command_insert" | "after_lease_check" | "after_lease_update"
  | "after_object_update" | "after_cell_revision" | "after_change_append" | "after_response_persistence" | "before_commit";

export class WorldCellServiceError extends Error {
  constructor(readonly code: "request_invalid" | "permission_denied" | "conflict" | "temporarily_unavailable") {
    super(code);
    this.name = "WorldCellServiceError";
  }
}

interface ServiceOptions {
  pool: Pool;
  random: BridgeRandom;
  fault?: (point: WorldCellFaultPoint) => void | Promise<void>;
}

const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

function capability(commandType: WorldCellCommandV1["commandType"]): "world-cells.lease" | "world-cells.mutate" {
  return commandType === "world-cell.mutate-object-state.v1" ? "world-cells.mutate" : "world-cells.lease";
}

function digest(value: Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

function equalDigest(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === 32 && right.byteLength === 32 && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function validServerSecurity(server: AuthenticatedSkyMpServer): boolean {
  return server.requestDigest instanceof Uint8Array && server.requestDigest.byteLength === 32 &&
    server.nonceDigest instanceof Uint8Array && server.nonceDigest.byteLength === 32 &&
    server.nonceExpiresAt instanceof Date && !Number.isNaN(server.nonceExpiresAt.getTime());
}

function normalizeError(error: unknown): never {
  if (error instanceof WorldCellServiceError) throw error;
  if (error instanceof WorldCellRepositoryError) {
    if (error.code === "permission_denied" || error.code === "request_invalid" || error.code === "conflict") {
      throw new WorldCellServiceError(error.code);
    }
  }
  if (error instanceof WorldCellContractError && error.code === "request_invalid") throw new WorldCellServiceError("request_invalid");
  throw new WorldCellServiceError("temporarily_unavailable");
}

function commandCellId(command: WorldCellCommandV1, authority: WorldCellAuthority): string {
  return command.commandType === "world-cell.acquire-lease.v1" ? authority.id : command.intent.cellId;
}

function rejection(command: WorldCellCommandV1, code: string): WorldCellResponseV1 {
  return {
    version: 1,
    outcome: "rejected",
    commandType: command.commandType,
    code,
    correlationId: command.correlationId,
  } as WorldCellResponseV1;
}

export class MySqlSkyMpWorldCellService implements SkyMpWorldCellService {
  constructor(private readonly options: ServiceOptions) {}

  async execute(input: { command: WorldCellCommandV1; server: AuthenticatedSkyMpServer }): Promise<{ statusCode: number; body: Buffer }> {
    if (!validServerSecurity(input.server) || input.server.id.length !== 36) throw new WorldCellServiceError("request_invalid");
    try {
      const hint = await findWorldCellCommand(this.options.pool, {
        serverId: input.server.id,
        idempotencyKey: input.command.idempotencyKey,
      });
      if (hint) return await this.replay(input, hint);
      try {
        return await this.fresh(input);
      } catch (error) {
        if (error instanceof WorldCellRepositoryError && error.code === "conflict" && error.constraint === "world_cell_idempotency") {
          const raced = await findWorldCellCommand(this.options.pool, { serverId: input.server.id, idempotencyKey: input.command.idempotencyKey });
          if (raced) return await this.replay(input, raced);
        }
        throw error;
      }
    } catch (error) {
      return normalizeError(error);
    }
  }

  private async hit(point: WorldCellFaultPoint): Promise<void> {
    await this.options.fault?.(point);
  }

  private authorityInput(command: WorldCellCommandV1, server: AuthenticatedSkyMpServer) {
    return command.commandType === "world-cell.acquire-lease.v1"
      ? { serverId: server.id, environment: server.environment, requiredCapability: capability(command.commandType), zoneKey: command.intent.zoneKey, cellKey: command.intent.cellKey }
      : { serverId: server.id, environment: server.environment, requiredCapability: capability(command.commandType), cellId: command.intent.cellId };
  }

  private async storeNonce(connection: PoolConnection, server: AuthenticatedSkyMpServer, now: Date): Promise<void> {
    if (server.nonceExpiresAt.getTime() <= now.getTime()) throw new WorldCellServiceError("request_invalid");
    await createSecurityNonce(connection, {
      id: this.options.random.uuidV7(), serverId: server.id, nonceDigest: server.nonceDigest,
      expiresAt: server.nonceExpiresAt, createdAt: now,
    });
    await this.hit("after_nonce_insert");
  }

  private async fresh(input: { command: WorldCellCommandV1; server: AuthenticatedSkyMpServer }) {
    return withTransaction(this.options.pool, async (connection) => {
      const authority = await lockWorldCellAuthority(connection, this.authorityInput(input.command, input.server));
      const cellId = commandCellId(input.command, authority);
      const proposedLeaseId = this.options.random.uuidV7();
      let lease: WorldCellLeaseCredential | null;
      let initialLeaseCreated = false;
      if (input.command.commandType === "world-cell.acquire-lease.v1") {
        const locked = await lockOrCreateWorldCellLease(connection, {
          cellId, zoneId: authority.zone.id, serverId: input.server.id, leaseId: proposedLeaseId,
        });
        lease = locked.lease;
        initialLeaseCreated = locked.created;
        if (initialLeaseCreated) await this.hit("after_lease_update");
      } else {
        lease = await lockWorldCellLeaseCredential(connection, cellId);
      }
      const now = await databaseTime(connection);
      const cellRevision = await lockWorldCellState(connection, cellId);
      const snapshotObjects = input.command.commandType === "world-cell.acquire-lease.v1"
        ? await listWorldCellSnapshotObjects(connection, cellId)
        : [];
      const commandId = this.options.random.uuidV7();
      await createWorldCellCommand(connection, {
        id: commandId, serverId: input.server.id, idempotencyKey: input.command.idempotencyKey,
        requestDigest: input.server.requestDigest, commandType: input.command.commandType, commandVersion: 1,
        cellId, correlationId: input.command.correlationId, receivedAt: now,
      });
      await this.hit("after_command_insert");
      await this.storeNonce(connection, input.server, now);

      let response: WorldCellResponseV1;
      if (input.command.commandType === "world-cell.acquire-lease.v1") {
        if (snapshotObjects.length > 2_048) {
          if (initialLeaseCreated && lease) {
            await deleteInitialWorldCellLease(connection, { cellId, leaseId: lease.leaseId, serverId: input.server.id });
          }
          response = rejection(input.command, "world_state_limit_exceeded");
        } else if (!lease) {
          throw new WorldCellServiceError("temporarily_unavailable");
        } else if (!initialLeaseCreated && lease.expiresAt.getTime() > now.getTime()) {
          response = rejection(input.command, "cell_lease_held");
        } else {
          if (!initialLeaseCreated) {
            if (lease.fencingToken === maximumUnsignedBigInt) {
              response = rejection(input.command, "world_state_limit_exceeded");
            } else {
              await updateWorldCellLease(connection, {
                cellId, previousLeaseId: lease.leaseId, previousFencingToken: lease.fencingToken,
                serverId: input.server.id, leaseId: proposedLeaseId, fencingToken: lease.fencingToken + 1n,
                acquiredAt: now, renewedAt: now,
              });
              await this.hit("after_lease_update");
              lease = await lockWorldCellLeaseCredential(connection, cellId);
              if (!lease) throw new WorldCellServiceError("temporarily_unavailable");
              response = this.acquireAccepted(authority, lease, cellRevision, snapshotObjects);
            }
          } else {
            response = this.acquireAccepted(authority, lease, cellRevision, snapshotObjects);
          }
        }
      } else if (input.command.commandType === "world-cell.renew-lease.v1") {
        response = await this.renew(connection, input.command, input.server, lease, now);
      } else {
        response = await this.mutate(connection, input.command, input.server, lease, cellRevision, commandId, now);
      }

      if (response.outcome === "accepted") {
        await this.finalLeaseCheck(connection, input.server.id, cellId, input.command, response, await databaseTime(connection));
      }
      const body = canonicalWorldCellResponseBytes(response);
      const statusCode = worldCellResponseStatus(response);
      await finalizeWorldCellCommand(connection, {
        id: commandId, state: response.outcome === "accepted" ? "completed" : "rejected",
        httpStatus: statusCode, responseCode: response.outcome === "accepted" ? "accepted" : response.code,
        responseBody: body, responseDigest: digest(body), completedAt: await databaseTime(connection),
      });
      await this.hit("after_response_persistence");
      await this.hit("before_commit");
      return { statusCode, body };
    });
  }

  private acquireAccepted(authority: WorldCellAuthority, lease: WorldCellLeaseCredential, cellRevision: bigint, objects: Awaited<ReturnType<typeof listWorldCellSnapshotObjects>>): WorldCellResponseV1 {
    return {
      version: 1, outcome: "accepted", commandType: "world-cell.acquire-lease.v1", cellId: authority.id,
      leaseId: lease.leaseId, fencingToken: lease.fencingToken.toString(), leaseExpiresAt: lease.expiresAt.toISOString(),
      snapshot: {
        zoneId: authority.zone.id, zoneKey: authority.zone.key, zoneDefinitionVersion: authority.zone.definitionVersion.toString(),
        cellId: authority.id, cellKey: authority.key, cellDefinitionVersion: authority.definitionVersion.toString(),
        cellRevision: cellRevision.toString(),
        objects: objects.map((object) => ({
          objectDefinitionId: object.objectDefinitionId, objectKey: object.objectKey as string,
          definitionVersion: (object.definitionVersion as bigint).toString(), stateKey: object.stateKey,
          objectVersion: object.objectVersion.toString(),
        })),
      },
    };
  }

  private async renew(connection: PoolConnection, command: Extract<WorldCellCommandV1, { commandType: "world-cell.renew-lease.v1" }>, server: AuthenticatedSkyMpServer, lease: WorldCellLeaseCredential | null, now: Date): Promise<WorldCellResponseV1> {
    if (!lease || lease.expiresAt.getTime() <= now.getTime()) return rejection(command, "cell_lease_expired");
    const token = parseUnsignedDecimal(command.intent.fencingToken, true);
    if (lease.holderServerId !== server.id || lease.leaseId !== command.intent.leaseId || lease.fencingToken !== token) return rejection(command, "cell_lease_fenced");
    await renewWorldCellLease(connection, { cellId: command.intent.cellId, leaseId: lease.leaseId, fencingToken: token, serverId: server.id, renewedAt: now });
    await this.hit("after_lease_update");
    const renewed = await lockWorldCellLeaseCredential(connection, command.intent.cellId);
    if (!renewed) throw new WorldCellServiceError("temporarily_unavailable");
    return { version: 1, outcome: "accepted", commandType: command.commandType, cellId: command.intent.cellId,
      leaseId: renewed.leaseId, fencingToken: renewed.fencingToken.toString(), leaseExpiresAt: renewed.expiresAt.toISOString() };
  }

  private async mutate(
    connection: PoolConnection,
    command: Extract<WorldCellCommandV1, { commandType: "world-cell.mutate-object-state.v1" }>,
    server: AuthenticatedSkyMpServer,
    lease: WorldCellLeaseCredential | null,
    cellRevision: bigint,
    commandId: string,
    now: Date,
  ): Promise<WorldCellResponseV1> {
    if (!lease || lease.expiresAt.getTime() <= now.getTime()) return rejection(command, "cell_lease_expired");
    const token = parseUnsignedDecimal(command.intent.fencingToken, true);
    if (lease.holderServerId !== server.id || lease.leaseId !== command.intent.leaseId || lease.fencingToken !== token) {
      return rejection(command, "cell_lease_fenced");
    }
    await this.hit("after_lease_check");
    const locked = await lockWorldObjectState(connection, {
      cellId: command.intent.cellId,
      objectDefinitionId: command.intent.objectDefinitionId,
      targetStateKey: command.intent.targetStateKey,
    });
    if (!locked.active || locked.object === null) return rejection(command, "object_unavailable");
    if (!locked.targetAllowed) return rejection(command, "object_state_invalid");
    const expectedVersion = parseUnsignedDecimal(command.intent.expectedObjectVersion, true);
    if (locked.object.objectVersion !== expectedVersion) return rejection(command, "object_version_conflict");
    if (locked.object.stateKey === command.intent.targetStateKey) return rejection(command, "object_state_unchanged");
    if (locked.object.objectVersion === maximumUnsignedBigInt || cellRevision === maximumUnsignedBigInt) {
      return rejection(command, "world_state_limit_exceeded");
    }
    const objectVersion = locked.object.objectVersion + 1n;
    const revision = cellRevision + 1n;
    await updateWorldObjectState(connection, {
      objectDefinitionId: command.intent.objectDefinitionId, cellId: command.intent.cellId,
      fromStateKey: locked.object.stateKey, toStateKey: command.intent.targetStateKey,
      beforeObjectVersion: locked.object.objectVersion, afterObjectVersion: objectVersion, at: now,
    });
    await this.hit("after_object_update");
    await updateWorldCellRevision(connection, {
      cellId: command.intent.cellId, beforeCellRevision: cellRevision, afterCellRevision: revision, at: now,
    });
    await this.hit("after_cell_revision");
    const changeId = this.options.random.uuidV7();
    await appendWorldObjectStateChange(connection, {
      id: changeId, commandId, cellId: command.intent.cellId, objectDefinitionId: command.intent.objectDefinitionId,
      serverId: server.id, fencingToken: token, fromStateKey: locked.object.stateKey, toStateKey: command.intent.targetStateKey,
      objectVersionBefore: locked.object.objectVersion, objectVersionAfter: objectVersion, cellRevision: revision,
      correlationId: command.correlationId, createdAt: now,
    });
    await this.hit("after_change_append");
    return { version: 1, outcome: "accepted", commandType: command.commandType, changeId,
      cellRevision: revision.toString(), objectDefinitionId: command.intent.objectDefinitionId,
      targetStateKey: command.intent.targetStateKey, objectVersion: objectVersion.toString() };
  }

  private async finalLeaseCheck(
    connection: PoolConnection,
    serverId: string,
    cellId: string,
    command: WorldCellCommandV1,
    response: WorldCellResponseV1,
    finalNow: Date,
  ): Promise<void> {
    const lease = await lockWorldCellLeaseCredential(connection, cellId);
    if (!lease || lease.holderServerId !== serverId || lease.expiresAt.getTime() <= finalNow.getTime()) {
      throw new WorldCellServiceError("temporarily_unavailable");
    }
    if (response.outcome === "accepted" && response.commandType !== "world-cell.mutate-object-state.v1") {
      if (lease.leaseId !== response.leaseId || lease.fencingToken.toString() !== response.fencingToken) throw new WorldCellServiceError("temporarily_unavailable");
    }
    if (command.commandType === "world-cell.mutate-object-state.v1" &&
      (lease.leaseId !== command.intent.leaseId || lease.fencingToken !== parseUnsignedDecimal(command.intent.fencingToken, true))) {
      throw new WorldCellServiceError("temporarily_unavailable");
    }
  }

  private async replay(input: { command: WorldCellCommandV1; server: AuthenticatedSkyMpServer }, hint: StoredWorldCellCommand) {
    return withTransaction(this.options.pool, async (connection) => {
      await lockWorldCellAuthority(connection, { serverId: input.server.id, environment: input.server.environment,
        requiredCapability: capability(hint.commandType), cellId: hint.cellId });
      await lockWorldCellLeaseCredential(connection, hint.cellId);
      const stored = await findWorldCellCommand(connection, { serverId: input.server.id, idempotencyKey: input.command.idempotencyKey, lock: true });
      const now = await databaseTime(connection);
      await this.storeNonce(connection, input.server, now);
      if (!stored || stored.commandType !== input.command.commandType || stored.commandVersion !== 1 ||
        !equalDigest(stored.requestDigest, input.server.requestDigest)) throw new WorldCellServiceError("conflict");
      if (stored.state === "received" || stored.responseBody === null || stored.responseDigest === null || stored.httpStatus === null || stored.responseCode === null) {
        throw new WorldCellServiceError("temporarily_unavailable");
      }
      if (!equalDigest(digest(stored.responseBody), stored.responseDigest)) throw new WorldCellServiceError("temporarily_unavailable");
      const parsed = parseStoredWorldCellResponse(stored.responseBody);
      if ((stored.state === "completed") !== (parsed.outcome === "accepted")) {
        throw new WorldCellServiceError("temporarily_unavailable");
      }
      const expectedStatus = worldCellResponseStatus(parsed);
      const expectedCode = parsed.outcome === "accepted" ? "accepted" : parsed.code;
      if (stored.httpStatus !== expectedStatus || stored.responseCode !== expectedCode || parsed.commandType !== input.command.commandType) {
        throw new WorldCellServiceError("temporarily_unavailable");
      }
      await this.hit("before_commit");
      return { statusCode: stored.httpStatus, body: Buffer.from(stored.responseBody) };
    });
  }
}
