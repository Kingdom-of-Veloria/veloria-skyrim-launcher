import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { bufferToUuid } from "../../db/uuid.js";
import { redactedConnection, repositoryOperation, uuidBuffer } from "./boundary.js";

const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

export class EconomyRepositoryError extends Error {
  constructor(readonly code: "request_invalid" | "permission_denied" | "deployment_invariant_broken") {
    super(code);
    this.name = "EconomyRepositoryError";
  }
}

export interface EconomyTransferTargetHint {
  sourceActorReference: string;
  targetActorReference: string;
  targetBindingId: string;
  targetAccountId: string;
  targetCharacterId: string;
}

export interface LockedEconomyTransferAuthority extends EconomyTransferTargetHint {
  sourceAccountId: string;
  sourceCharacterId: string;
  sourceBindingId: string;
  serverId: string;
}

export interface LockedEconomyWallet {
  characterId: string;
  balanceMinor: bigint;
  version: bigint;
}

export interface PersistEconomyTransferInput {
  transactionId: string;
  actionRequestId: string;
  sourceCharacterId: string;
  targetCharacterId: string;
  amountMinor: bigint;
  sourceBeforeMinor: bigint;
  sourceAfterMinor: bigint;
  targetBeforeMinor: bigint;
  targetAfterMinor: bigint;
  sourceBeforeVersion: bigint;
  sourceAfterVersion: bigint;
  targetBeforeVersion: bigint;
  targetAfterVersion: bigint;
  correlationId: string;
  createdAt: Date;
}

function permissionDenied(): never {
  throw new EconomyRepositoryError("permission_denied");
}

function deploymentInvariantBroken(): never {
  throw new EconomyRepositoryError("deployment_invariant_broken");
}

function binaryId(value: unknown): string {
  try {
    if (!(value instanceof Uint8Array)) return deploymentInvariantBroken();
    return bufferToUuid(value);
  } catch {
    return deploymentInvariantBroken();
  }
}

function decimal(value: unknown, maximum: bigint): bigint {
  if ((typeof value !== "string" && typeof value !== "bigint" && typeof value !== "number") || !/^[0-9]+$/u.test(String(value))) {
    return deploymentInvariantBroken();
  }
  const parsed = BigInt(value);
  if (parsed > maximum) return deploymentInvariantBroken();
  return parsed;
}

function eligibleAccount(row: RowDataPacket | undefined): boolean {
  return row !== undefined && row.state === "active" && Number(row.game_ready) === 1 &&
    row.whitelist_state === "approved" && row.email_verified_at instanceof Date;
}

export async function discoverEconomyTransferTarget(
  pool: Pick<Pool, "execute">,
  input: { serverId: string; sourceActorReference: string; targetActorReference: string; at: Date },
): Promise<EconomyTransferTargetHint> {
  if (!(input.at instanceof Date) || Number.isNaN(input.at.getTime())) return deploymentInvariantBroken();
  if (input.sourceActorReference === input.targetActorReference) throw new EconomyRepositoryError("request_invalid");
  const [rows] = await repositoryOperation(() => pool.execute<RowDataPacket[]>(
    `SELECT gc.id AS binding_id, gc.server_id, gc.account_id, gc.character_id,
       gc.actor_reference, gc.state, gc.expires_at, a.state AS account_state,
       a.game_ready, a.whitelist_state, a.email_verified_at
     FROM game_connections AS gc FORCE INDEX (ix_game_connections_server_id)
     JOIN accounts AS a ON a.id = gc.account_id
     WHERE gc.server_id = ? AND gc.actor_reference = ?`,
    [uuidBuffer(input.serverId), input.targetActorReference],
  ));
  if (rows.length !== 1 || !rows[0]) return permissionDenied();
  const row = rows[0];
  if (
    row.state !== "active" || !(row.expires_at instanceof Date) || row.expires_at.getTime() <= input.at.getTime() ||
    row.account_state !== "active" || Number(row.game_ready) !== 1 || row.whitelist_state !== "approved" ||
    !(row.email_verified_at instanceof Date) || row.actor_reference !== input.targetActorReference
  ) return permissionDenied();
  const serverId = binaryId(row.server_id);
  const accountId = binaryId(row.account_id);
  const characterId = binaryId(row.character_id);
  if (serverId !== input.serverId || accountId !== characterId) return permissionDenied();
  return {
    sourceActorReference: input.sourceActorReference,
    targetActorReference: input.targetActorReference,
    targetBindingId: binaryId(row.binding_id),
    targetAccountId: accountId,
    targetCharacterId: characterId,
  };
}

export async function lockEconomyTransferAuthority(
  suppliedConnection: PoolConnection,
  input: {
    serverId: string;
    sourceCharacterId: string;
    sourceBindingId: string;
    hint: EconomyTransferTargetHint;
    clock: { now(): Date };
  },
): Promise<LockedEconomyTransferAuthority> {
  if (input.sourceCharacterId === input.hint.targetCharacterId || input.sourceBindingId === input.hint.targetBindingId) {
    throw new EconomyRepositoryError("request_invalid");
  }
  const connection = redactedConnection(suppliedConnection);
  const accountIds = [input.sourceCharacterId, input.hint.targetAccountId]
    .sort((left, right) => Buffer.compare(uuidBuffer(left), uuidBuffer(right)));
  const [accountRows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, state, game_ready, whitelist_state, email_verified_at
     FROM accounts WHERE id IN (?, ?) ORDER BY id FOR UPDATE`,
    accountIds.map(uuidBuffer),
  );
  if (accountRows.length !== 2 || accountRows.some((row) => !eligibleAccount(row))) return permissionDenied();
  const lockedAccountIds = accountRows.map((row) => binaryId(row.id));
  if (!accountIds.every((id) => lockedAccountIds.includes(id))) return permissionDenied();

  const [serverRows] = await connection.execute<RowDataPacket[]>(
    "SELECT id, status FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE",
    [uuidBuffer(input.serverId)],
  );
  if (serverRows.length !== 1 || serverRows[0]?.status !== "active" || binaryId(serverRows[0]?.id) !== input.serverId) {
    return permissionDenied();
  }

  const bindingIds = [input.sourceBindingId, input.hint.targetBindingId]
    .sort((left, right) => Buffer.compare(uuidBuffer(left), uuidBuffer(right)));
  const [bindingRows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, server_id, account_id, character_id, actor_reference, state, expires_at
     FROM game_connections
     WHERE id IN (?, ?) ORDER BY id FOR UPDATE`,
    bindingIds.map(uuidBuffer),
  );
  if (bindingRows.length !== 2) return permissionDenied();
  const validationTime = input.clock.now();
  if (!(validationTime instanceof Date) || Number.isNaN(validationTime.getTime())) return deploymentInvariantBroken();
  const byId = new Map(bindingRows.map((row) => [binaryId(row.id), row]));
  const source = byId.get(input.sourceBindingId);
  const target = byId.get(input.hint.targetBindingId);
  const validBinding = (row: RowDataPacket | undefined, expected: { accountId: string; characterId: string; actorReference: string }) =>
    row !== undefined && binaryId(row.server_id) === input.serverId && binaryId(row.account_id) === expected.accountId &&
    binaryId(row.character_id) === expected.characterId && expected.accountId === expected.characterId &&
    row.actor_reference === expected.actorReference && row.state === "active" && row.expires_at instanceof Date &&
    row.expires_at.getTime() > validationTime.getTime();
  if (!validBinding(source, {
    accountId: input.sourceCharacterId,
    characterId: input.sourceCharacterId,
    actorReference: input.hint.sourceActorReference,
  }) || !validBinding(target, {
    accountId: input.hint.targetAccountId,
    characterId: input.hint.targetCharacterId,
    actorReference: input.hint.targetActorReference,
  })) return permissionDenied();
  return {
    ...input.hint,
    sourceAccountId: input.sourceCharacterId,
    sourceCharacterId: input.sourceCharacterId,
    sourceBindingId: input.sourceBindingId,
    serverId: input.serverId,
  };
}

export async function lockEconomyWallets(
  suppliedConnection: PoolConnection,
  sourceCharacterId: string,
  targetCharacterId: string,
): Promise<{ source: LockedEconomyWallet; target: LockedEconomyWallet }> {
  const connection = redactedConnection(suppliedConnection);
  const characterIds = [sourceCharacterId, targetCharacterId]
    .sort((left, right) => Buffer.compare(uuidBuffer(left), uuidBuffer(right)));
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT character_id, balance_minor, version FROM character_wallets
     WHERE character_id IN (?, ?) ORDER BY character_id FOR UPDATE`,
    characterIds.map(uuidBuffer),
  );
  if (rows.length !== 2) return deploymentInvariantBroken();
  const wallets = new Map(rows.map((row) => {
    const characterId = binaryId(row.character_id);
    return [characterId, {
      characterId,
      balanceMinor: decimal(row.balance_minor, maximumSignedBigInt),
      version: decimal(row.version, maximumUnsignedBigInt),
    } satisfies LockedEconomyWallet];
  }));
  const source = wallets.get(sourceCharacterId);
  const target = wallets.get(targetCharacterId);
  if (!source || !target || source.version < 1n || target.version < 1n) return deploymentInvariantBroken();
  return { source, target };
}

export async function findEconomyActionRequestId(
  suppliedConnection: PoolConnection,
  input: { serverId: string; characterId: string; idempotencyKey: string },
): Promise<string> {
  const connection = redactedConnection(suppliedConnection);
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, character_id, action_type, action_version, state FROM action_requests
     WHERE server_id = ? AND idempotency_key = ? LIMIT 1`,
    [uuidBuffer(input.serverId), uuidBuffer(input.idempotencyKey)],
  );
  const row = rows[0];
  if (
    rows.length !== 1 || !row || binaryId(row.character_id) !== input.characterId ||
    row.action_type !== "economy.transfer.v1" || Number(row.action_version) !== 1 ||
    (row.state !== "received" && row.state !== "processing")
  ) return deploymentInvariantBroken();
  return binaryId(row.id);
}

export async function findEconomyCharacterStreams(
  suppliedConnection: PoolConnection,
  sourceCharacterId: string,
  targetCharacterId: string,
): Promise<{ sourceStreamId: string; targetStreamId: string }> {
  const connection = redactedConnection(suppliedConnection);
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, character_id FROM character_event_streams
     WHERE character_id IN (?, ?) AND stream_kind = 'character' ORDER BY character_id`,
    [uuidBuffer(sourceCharacterId), uuidBuffer(targetCharacterId)],
  );
  if (rows.length !== 2) return deploymentInvariantBroken();
  const streams = new Map(rows.map((row) => [binaryId(row.character_id), binaryId(row.id)]));
  const sourceStreamId = streams.get(sourceCharacterId);
  const targetStreamId = streams.get(targetCharacterId);
  if (!sourceStreamId || !targetStreamId) return deploymentInvariantBroken();
  return { sourceStreamId, targetStreamId };
}

export async function persistEconomyTransfer(
  suppliedConnection: PoolConnection,
  input: PersistEconomyTransferInput,
): Promise<PersistEconomyTransferInput> {
  const deltaSource = -input.amountMinor;
  const deltaTarget = input.amountMinor;
  if (
    input.sourceCharacterId === input.targetCharacterId || input.amountMinor < 1n ||
    deltaSource + deltaTarget !== 0n || input.sourceAfterMinor !== input.sourceBeforeMinor - input.amountMinor ||
    input.targetAfterMinor !== input.targetBeforeMinor + input.amountMinor || input.sourceAfterMinor < 0n ||
    input.targetAfterMinor > maximumSignedBigInt || input.sourceAfterVersion !== input.sourceBeforeVersion + 1n ||
    input.targetAfterVersion !== input.targetBeforeVersion + 1n || input.sourceAfterVersion > maximumUnsignedBigInt ||
    input.targetAfterVersion > maximumUnsignedBigInt || !(input.createdAt instanceof Date) || Number.isNaN(input.createdAt.getTime())
  ) throw new EconomyRepositoryError("request_invalid");
  const connection = redactedConnection(suppliedConnection);
  const walletUpdates = [
    { characterId: input.sourceCharacterId, beforeBalance: input.sourceBeforeMinor, afterBalance: input.sourceAfterMinor, beforeVersion: input.sourceBeforeVersion, afterVersion: input.sourceAfterVersion },
    { characterId: input.targetCharacterId, beforeBalance: input.targetBeforeMinor, afterBalance: input.targetAfterMinor, beforeVersion: input.targetBeforeVersion, afterVersion: input.targetAfterVersion },
  ].sort((left, right) => Buffer.compare(uuidBuffer(left.characterId), uuidBuffer(right.characterId)));
  for (const wallet of walletUpdates) {
    const [result] = await connection.execute<ResultSetHeader>(
      `UPDATE character_wallets SET balance_minor = ?, version = ?, updated_at = ?
       WHERE character_id = ? AND balance_minor = ? AND version = ?`,
      [wallet.afterBalance.toString(), wallet.afterVersion.toString(), input.createdAt, uuidBuffer(wallet.characterId),
        wallet.beforeBalance.toString(), wallet.beforeVersion.toString()],
    );
    if (result.affectedRows !== 1) return deploymentInvariantBroken();
  }
  await connection.execute(
    `INSERT INTO economy_transactions (
      id, action_request_id, source_character_id, target_character_id, amount_minor,
      correlation_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [uuidBuffer(input.transactionId), uuidBuffer(input.actionRequestId), uuidBuffer(input.sourceCharacterId),
      uuidBuffer(input.targetCharacterId), input.amountMinor.toString(), uuidBuffer(input.correlationId), input.createdAt],
  );
  const entries = [
    { entryNumber: 1, characterId: input.sourceCharacterId, deltaMinor: deltaSource, balanceAfterMinor: input.sourceAfterMinor, walletVersion: input.sourceAfterVersion },
    { entryNumber: 2, characterId: input.targetCharacterId, deltaMinor: deltaTarget, balanceAfterMinor: input.targetAfterMinor, walletVersion: input.targetAfterVersion },
  ] as const;
  if (entries[0].deltaMinor + entries[1].deltaMinor !== 0n) throw new EconomyRepositoryError("request_invalid");
  for (const entry of entries) {
    await connection.execute(
      `INSERT INTO economy_ledger_entries (
        transaction_id, entry_number, character_id, delta_minor, balance_after_minor, wallet_version
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuidBuffer(input.transactionId), entry.entryNumber, uuidBuffer(entry.characterId), entry.deltaMinor.toString(),
        entry.balanceAfterMinor.toString(), entry.walletVersion.toString()],
    );
  }
  return input;
}

export async function createMissingWallets(connection: PoolConnection, at: Date): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at)
     SELECT account.id, 0, 1, ?, ?
     FROM accounts AS account
     LEFT JOIN character_wallets AS wallet ON wallet.character_id = account.id
     WHERE wallet.character_id IS NULL`,
    [at, at],
  );
  return result.affectedRows;
}

export async function countMissingWallets(connection: PoolConnection): Promise<number> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS missing_wallets
     FROM accounts AS account
     LEFT JOIN character_wallets AS wallet ON wallet.character_id = account.id
     WHERE wallet.character_id IS NULL`,
  );
  return Number(rows[0]?.missing_wallets ?? 0);
}
