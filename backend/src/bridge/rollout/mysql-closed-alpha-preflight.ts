import { uuidToBuffer } from "../../db/uuid.js";
import {
  aggregateClosedAlphaReport,
  validateClosedAlphaCapabilities,
  type ClosedAlphaCheckCode,
  type ClosedAlphaCheckResult,
  type ClosedAlphaReport,
} from "./closed-alpha-gate.js";

export interface ClosedAlphaQueryExecutor {
  execute(sql: string, values?: unknown[]): Promise<[Array<Record<string, unknown>>, unknown]>;
}

export interface ClosedAlphaPreflightOptions {
  canaryServerId: string;
  canaryCharacterIds: readonly string[];
  canaryZoneId: string;
  cohortBound: number;
  maximumCohort: number;
  maximumSnapshotBytes: number;
  maximumOutboxDepth: number;
  maximumOutboxAgeSeconds: number;
  productionLike: boolean;
  apiOrigin: string;
  redisUrl?: string;
  generatedAt?: string;
}

export class MySqlClosedAlphaPreflight {
  constructor(private readonly pool: ClosedAlphaQueryExecutor) {}

  async evaluate(options: ClosedAlphaPreflightOptions): Promise<ClosedAlphaReport> {
    validateOptions(options);
    try {
      const characterBuffers = options.canaryCharacterIds.map(uuidToBuffer);
      const serverBuffer = uuidToBuffer(options.canaryServerId);
      const zoneBuffer = uuidToBuffer(options.canaryZoneId);
      const placeholders = characterBuffers.map(() => "?").join(", ");
      const results: ClosedAlphaCheckResult[] = [];

      const [migrationRows] = await this.pool.execute(
        "/* closed-alpha:migration_ledger */ SELECT version, state FROM schema_migrations ORDER BY version",
      );
      const migrationsPass = migrationRows.length === 25 && migrationRows.every((row, index) =>
        readSafeInteger(row.version) === index + 1 && row.state === "applied");
      results.push(check("migration_ledger", migrationsPass, migrationsPass ? "contiguous_through_025" : "not_contiguous"));

      const transportPass = !options.productionLike ||
        (hasProtocol(options.apiOrigin, "https:") && (options.redisUrl === undefined || hasProtocol(options.redisUrl, "rediss:")));
      results.push(check("transport_security", transportPass, transportPass ? "tls_required" : "tls_required_missing"));

      const [serverRows] = await this.pool.execute(
        "/* closed-alpha:canary_server */ SELECT status, capabilities FROM skymp_servers WHERE id = ? LIMIT 2",
        [serverBuffer],
      );
      const serverPass = serverRows.length === 1 && serverRows[0]?.status === "disabled";
      results.push(check("canary_server", serverPass, serverPass ? "disabled" : "missing_or_enabled"));
      const capabilitiesPass = serverRows.length === 1 && hasExactCapabilities(serverRows[0]?.capabilities);
      results.push(check("canary_capabilities", capabilitiesPass, capabilitiesPass ? "exact_allow_list" : "capabilities_invalid"));

      const cohortPass = Number.isSafeInteger(options.cohortBound) && options.cohortBound > 0 &&
        options.cohortBound <= options.maximumCohort && options.canaryCharacterIds.length === options.cohortBound;
      results.push(checkWithLimit("cohort_bound", cohortPass, String(options.cohortBound), String(options.maximumCohort),
        cohortPass ? "within_bound" : "cohort_invalid"));

      const [aggregateRows] = await this.pool.execute(
        `/* closed-alpha:canary_aggregates */ SELECT
           CAST(COUNT(DISTINCT a.id) AS CHAR) AS account_count,
           CAST(COUNT(DISTINCT w.character_id) AS CHAR) AS wallet_count,
           CAST(COUNT(DISTINCT i.character_id) AS CHAR) AS inventory_count
         FROM accounts a
         LEFT JOIN character_wallets w ON w.character_id = a.id
         LEFT JOIN character_inventories i ON i.character_id = a.id
         WHERE a.id IN (${placeholders})`,
        [...characterBuffers],
      );
      const aggregateRow = oneRow(aggregateRows);
      const expectedCount = String(options.canaryCharacterIds.length);
      const aggregatePass = readDecimal(aggregateRow.account_count) === expectedCount &&
        readDecimal(aggregateRow.wallet_count) === expectedCount && readDecimal(aggregateRow.inventory_count) === expectedCount;
      results.push(checkWithLimit("canary_aggregates", aggregatePass, readDecimal(aggregateRow.account_count), expectedCount,
        aggregatePass ? "complete" : "aggregate_missing"));

      const [membershipRows] = await this.pool.execute(
        `/* closed-alpha:world_zone_membership */ SELECT CAST(COUNT(*) AS CHAR) AS membership_count
         FROM world_zone_server_memberships WHERE zone_id = ? AND server_id = ? AND status = 'active'`,
        [zoneBuffer, serverBuffer],
      );
      const membershipCount = readCount(membershipRows, "membership_count");
      results.push(check("world_zone_membership", membershipCount === "1", membershipCount === "1" ? "active" : "missing"));

      const [bindingRows] = await this.pool.execute(
        `/* closed-alpha:binding_conflicts */ SELECT CAST(COUNT(*) AS CHAR) AS conflict_count FROM (
           SELECT character_id FROM game_connections
           WHERE character_id IN (${placeholders}) AND state = 'active' AND expires_at > UTC_TIMESTAMP(6)
           GROUP BY character_id HAVING COUNT(*) > 1 OR SUM(server_id <> ?) > 0
         ) AS conflicts`,
        [...characterBuffers, serverBuffer],
      );
      pushZeroCheck(results, "binding_conflicts", readCount(bindingRows, "conflict_count"), "no_conflicts", "conflicts_present");

      const [snapshotRows] = await this.pool.execute(
        `/* closed-alpha:snapshot_size */ SELECT CAST(COALESCE(MAX(OCTET_LENGTH(s.payload)), 0) AS CHAR) AS maximum_bytes
         FROM bridge_snapshots s JOIN character_event_streams es ON es.id = s.stream_id
         WHERE es.character_id IN (${placeholders})`,
        [...characterBuffers],
      );
      const snapshotBytes = readCount(snapshotRows, "maximum_bytes");
      results.push(checkWithLimit("snapshot_size", BigInt(snapshotBytes) <= BigInt(options.maximumSnapshotBytes), snapshotBytes,
        String(options.maximumSnapshotBytes), "within_limit"));

      const [quarantineRows] = await this.pool.execute(
        `/* closed-alpha:quarantined_outbox */ SELECT CAST(COUNT(*) AS CHAR) AS item_count
         FROM outbox_events o JOIN character_event_streams es ON es.id = o.stream_id
         WHERE es.character_id IN (${placeholders}) AND o.delivery_state = 'quarantined'`,
        [...characterBuffers],
      );
      pushZeroCheck(results, "quarantined_outbox", readCount(quarantineRows, "item_count"), "none", "quarantine_present");

      const [unfinishedRows] = await this.pool.execute(
        `/* closed-alpha:unfinished_work */ SELECT CAST((
           (SELECT COUNT(*) FROM action_requests WHERE server_id = ? AND state IN ('received', 'processing')) +
           (SELECT COUNT(*) FROM world_cell_commands WHERE server_id = ? AND state = 'received')
         ) AS CHAR) AS item_count`,
        [serverBuffer, serverBuffer],
      );
      pushZeroCheck(results, "unfinished_work", readCount(unfinishedRows, "item_count"), "none", "unfinished_present");

      const [corruptRows] = await this.pool.execute(
        `/* closed-alpha:corrupt_outcomes */ SELECT CAST((
           (SELECT COUNT(*) FROM action_requests WHERE server_id = ? AND state = 'failed') +
           (SELECT COUNT(*) FROM world_cell_commands WHERE server_id = ? AND state IN ('completed', 'rejected')
             AND (response_body IS NULL OR response_digest IS NULL OR response_code IS NULL))
         ) AS CHAR) AS item_count`,
        [serverBuffer, serverBuffer],
      );
      pushZeroCheck(results, "corrupt_outcomes", readCount(corruptRows, "item_count"), "none", "corrupt_present");

      const pendingScope = `FROM outbox_events o JOIN character_event_streams es ON es.id = o.stream_id
         WHERE es.character_id IN (${placeholders}) AND o.delivery_state IN ('pending', 'leased')`;
      const [depthRows] = await this.pool.execute(
        `/* closed-alpha:outbox_depth */ SELECT CAST(COUNT(*) AS CHAR) AS item_count ${pendingScope}`,
        [...characterBuffers],
      );
      const outboxDepth = readCount(depthRows, "item_count");
      results.push(checkWithLimit("outbox_depth", BigInt(outboxDepth) <= BigInt(options.maximumOutboxDepth), outboxDepth,
        String(options.maximumOutboxDepth), "within_limit"));

      const [ageRows] = await this.pool.execute(
        `/* closed-alpha:outbox_age */ SELECT CAST(COALESCE(GREATEST(0,
           TIMESTAMPDIFF(SECOND, MIN(o.created_at), UTC_TIMESTAMP(6))), 0) AS CHAR) AS age_seconds ${pendingScope}`,
        [...characterBuffers],
      );
      const outboxAge = readCount(ageRows, "age_seconds");
      results.push(checkWithLimit("outbox_age", BigInt(outboxAge) <= BigInt(options.maximumOutboxAgeSeconds), outboxAge,
        String(options.maximumOutboxAgeSeconds), "within_limit"));

      const [economyRows] = await this.pool.execute(
        `/* closed-alpha:economy_conservation */ SELECT CAST(COUNT(*) AS CHAR) AS item_count FROM (
           SELECT t.id FROM economy_transactions t
           LEFT JOIN economy_ledger_entries e ON e.transaction_id = t.id
           GROUP BY t.id, t.amount_minor
           HAVING COUNT(e.entry_number) <> 2 OR COALESCE(SUM(e.delta_minor), 0) <> 0
             OR MIN(e.delta_minor) <> -t.amount_minor OR MAX(e.delta_minor) <> t.amount_minor
         ) AS violations`,
      );
      pushZeroCheck(results, "economy_conservation", readCount(economyRows, "item_count"), "reconciled", "mismatch");

      const [inventoryRows] = await this.pool.execute(
        `/* closed-alpha:inventory_conservation */ SELECT CAST(COUNT(*) AS CHAR) AS item_count FROM (
           SELECT m.id FROM inventory_mutations m
           LEFT JOIN inventory_ledger_entries e ON e.mutation_id = m.id
           GROUP BY m.id, m.quantity
           HAVING COUNT(e.entry_number) <> 2 OR COALESCE(SUM(e.quantity_delta), 0) <> 0
             OR MIN(e.quantity_delta) <> -m.quantity OR MAX(e.quantity_delta) <> m.quantity
         ) AS violations`,
      );
      pushZeroCheck(results, "inventory_conservation", readCount(inventoryRows, "item_count"), "reconciled", "mismatch");

      const generatedAt = options.generatedAt ?? await this.databaseTimestamp();
      return aggregateClosedAlphaReport({ generatedAt, results });
    } catch (error) {
      if (error instanceof ClosedAlphaPreflightError) throw error;
      throw new ClosedAlphaPreflightError("closed_alpha_preflight_unavailable");
    }
  }

  private async databaseTimestamp(): Promise<string> {
    const [rows] = await this.pool.execute(
      "/* closed-alpha:generated_at */ SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.000Z') AS generated_at",
    );
    const value = oneRow(rows).generated_at;
    if (typeof value !== "string") throw new Error("timestamp_invalid");
    return value;
  }
}

export class ClosedAlphaPreflightError extends Error {
  constructor(readonly code: "closed_alpha_preflight_invalid" | "closed_alpha_preflight_unavailable") {
    super(code);
    this.name = "ClosedAlphaPreflightError";
  }
}

function validateOptions(options: ClosedAlphaPreflightOptions): void {
  try {
    uuidToBuffer(options.canaryServerId);
    uuidToBuffer(options.canaryZoneId);
    if (options.canaryCharacterIds.length === 0 || new Set(options.canaryCharacterIds).size !== options.canaryCharacterIds.length) throw new Error();
    options.canaryCharacterIds.forEach(uuidToBuffer);
    if (!Number.isSafeInteger(options.maximumCohort) || options.maximumCohort <= 0 ||
      !Number.isSafeInteger(options.maximumSnapshotBytes) || options.maximumSnapshotBytes <= 0 ||
      !Number.isSafeInteger(options.maximumOutboxDepth) || options.maximumOutboxDepth < 0 ||
      !Number.isSafeInteger(options.maximumOutboxAgeSeconds) || options.maximumOutboxAgeSeconds < 0 ||
      typeof options.productionLike !== "boolean" || typeof options.apiOrigin !== "string") throw new Error();
    if (options.generatedAt !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(options.generatedAt)) throw new Error();
  } catch {
    throw new ClosedAlphaPreflightError("closed_alpha_preflight_invalid");
  }
}

function hasProtocol(value: string, protocol: string): boolean {
  try { return new URL(value).protocol === protocol; } catch { return false; }
}

function hasExactCapabilities(value: unknown): boolean {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.getPrototypeOf(parsed) !== Object.prototype) return false;
    const record = parsed as Record<string, unknown>;
    if (Reflect.ownKeys(record).length !== 2 || record.version !== 1 || !Array.isArray(record.allowed)) return false;
    validateClosedAlphaCapabilities(record.allowed as string[]);
    return true;
  } catch { return false; }
}

function oneRow(rows: Array<Record<string, unknown>>): Record<string, unknown> {
  if (rows.length !== 1 || !rows[0]) throw new Error("row_invalid");
  return rows[0];
}

function readSafeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("integer_invalid");
  return value;
}

function readDecimal(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/u.test(value)) throw new Error("decimal_invalid");
  const parsed = BigInt(value);
  if (parsed > 18_446_744_073_709_551_615n || parsed.toString() !== value) throw new Error("decimal_invalid");
  return value;
}

function readCount(rows: Array<Record<string, unknown>>, field: string): string {
  return readDecimal(oneRow(rows)[field]);
}

function check(code: ClosedAlphaCheckCode, pass: boolean, reason: string): ClosedAlphaCheckResult {
  return { code, status: pass ? "pass" : "fail", detail: { reason } };
}

function checkWithLimit(code: ClosedAlphaCheckCode, pass: boolean, actual: string, limit: string, reason: string): ClosedAlphaCheckResult {
  readDecimal(actual);
  readDecimal(limit);
  return { code, status: pass ? "pass" : "fail", detail: { actual, limit, reason: pass ? reason : `${code}_limit_exceeded` } };
}

function pushZeroCheck(results: ClosedAlphaCheckResult[], code: ClosedAlphaCheckCode, actual: string, passReason: string, failReason: string): void {
  results.push({ code, status: actual === "0" ? "pass" : "fail", detail: { actual, reason: actual === "0" ? passReason : failReason } });
}
