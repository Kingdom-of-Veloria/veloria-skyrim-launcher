import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { hashPassword, validatePassword } from "../security/passwords.js";

const sentinelHash = "local-rehearsal-no-login";
const requiredNames = ["Staff Alice", "Staff Bob"] as const;

export interface LocalStaffCredential {
  readonly characterName: "Staff Alice" | "Staff Bob";
  readonly password: string;
}

export interface LocalStaffProvisioned {
  readonly characterName: string;
  readonly updated: true;
}

interface AccountRow extends RowDataPacket {
  readonly id: Buffer;
  readonly character_name_display: string;
  readonly password_hash: string;
}

export function validateLocalStaffDatabaseUrl(raw: string | undefined): string {
  if (typeof raw !== "string") throw new Error("local_staff_database_invalid");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("local_staff_database_invalid");
  }
  if (
    parsed.protocol !== "mysql:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port !== "33306" ||
    parsed.pathname !== "/veloria_staff_alpha"
  ) {
    throw new Error("local_staff_database_invalid");
  }
  return raw;
}

function validateInput(input: ReadonlyArray<LocalStaffCredential>): void {
  if (
    input.length !== 2 ||
    input[0]?.characterName !== requiredNames[0] ||
    input[1]?.characterName !== requiredNames[1]
  ) {
    throw new Error("local_staff_input_invalid");
  }
  validatePassword(input[0].password);
  validatePassword(input[1].password);
  if (input[0].password === input[1].password) {
    throw new Error("local_staff_passwords_must_differ");
  }
}

export async function provisionLocalStaff(
  pool: Pool,
  input: ReadonlyArray<LocalStaffCredential>,
): Promise<ReadonlyArray<LocalStaffProvisioned>> {
  validateInput(input);
  const hashes = await Promise.all(input.map((record) => hashPassword(record.password)));
  const hashByName = new Map(input.map((record, index) => [record.characterName, hashes[index]!]));
  const connection = await pool.getConnection();
  try {
    const [databaseRows] = await connection.query<RowDataPacket[]>("SELECT DATABASE() AS database_name");
    if (databaseRows[0]?.database_name !== "veloria_staff_alpha") {
      throw new Error("local_staff_database_invalid");
    }

    await connection.beginTransaction();
    const [accounts] = await connection.execute<AccountRow[]>(
      `SELECT id, character_name_display, password_hash
       FROM accounts
       WHERE character_name_display IN (?, ?)
       ORDER BY id
       FOR UPDATE`,
      [...requiredNames],
    );
    if (
      accounts.length !== 2 ||
      !requiredNames.every((name) => accounts.some((row) => row.character_name_display === name))
    ) {
      throw new Error("local_staff_accounts_invalid");
    }
    if (accounts.some((row) => row.password_hash !== sentinelHash)) {
      throw new Error("local_staff_sentinel_required");
    }

    for (const account of accounts) {
      const hash = hashByName.get(account.character_name_display as LocalStaffCredential["characterName"]);
      if (hash === undefined) throw new Error("local_staff_accounts_invalid");
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE accounts
         SET password_hash = ?, password_changed_at = UTC_TIMESTAMP(6),
             auth_version = auth_version + 1, version = version + 1,
             updated_at = UTC_TIMESTAMP(6)
         WHERE id = ? AND password_hash = ?`,
        [hash, account.id, sentinelHash],
      );
      if (result.affectedRows !== 1) throw new Error("local_staff_update_conflict");
      await connection.execute(
        "UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, UTC_TIMESTAMP(6)) WHERE account_id = ?",
        [account.id],
      );
      await connection.execute(
        `UPDATE refresh_sessions
         SET revoked_at = COALESCE(revoked_at, UTC_TIMESTAMP(6)), updated_at = UTC_TIMESTAMP(6)
         WHERE account_id = ?`,
        [account.id],
      );
    }
    await connection.commit();
    return requiredNames.map((characterName) => ({ characterName, updated: true as const }));
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // The original failure remains authoritative.
    }
    throw error;
  } finally {
    connection.release();
  }
}
