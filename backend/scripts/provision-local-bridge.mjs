import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createDatabasePool } from "../dist/db/pool.js";
import { loadLocalStaffConfig } from "../dist/local-staff/config.js";
import { provisionLocalBridge } from "../dist/local-staff/provision-local-bridge.js";

async function main() {
  const config = loadLocalStaffConfig(process.env);
  const materialPath = path.join(config.stateRoot, "secrets", "local-bridge-material.json");
  await mkdir(path.dirname(materialPath), { recursive: true });
  let material;
  try {
    material = JSON.parse(await readFile(materialPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    material = {
      schemaVersion: 1,
      serverSecret: randomBytes(32).toString("base64url"),
      channelSecret: randomBytes(32).toString("base64url"),
      channelCredential: randomBytes(32).toString("base64url"),
      operatorCapability: randomBytes(32).toString("base64url"),
    };
    await atomicWrite(materialPath, `${JSON.stringify(material)}\n`);
  }
  if (material?.schemaVersion !== 1
    || ![material.serverSecret, material.channelSecret, material.channelCredential, material.operatorCapability]
      .every((value) => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value))) {
    throw new Error("local_bridge_provision_failed");
  }
  const version = "local-v1";
  await writeExact(config.keyFiles.server, {
    schemaVersion: 1,
    servers: [{ serverId: config.serverId, current: { version, secret: material.serverSecret } }],
  });
  await writeExact(config.keyFiles.channel, {
    schemaVersion: 1,
    current: { version, secret: material.channelSecret },
  });
  await writeExact(config.keyFiles.operator, {
    schemaVersion: 1,
    operators: [{
      operatorId: "operator:local-staff-supervisor",
      status: "active",
      capabilitySha256: createHash("sha256").update(material.operatorCapability, "utf8").digest("hex"),
    }],
  });
  const serverDocument = JSON.parse(await readFile(config.keyFiles.server, "utf8"));
  const server = serverDocument?.servers?.find((entry) => entry?.serverId === config.serverId);
  let channelCredential = material.channelCredential;
  if (typeof server?.current?.version !== "string" || typeof channelCredential !== "string") {
    throw new Error("local_bridge_provision_failed");
  }
  const pool = createDatabasePool({ url: config.databaseUrl, environment: "development" });
  try {
    let result;
    try {
      result = await provisionLocalBridge(pool, {
        serverKeyVersion: server.current.version,
        channelCredential,
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "local_bridge_credential_rotation_required") {
        throw error;
      }
      channelCredential = randomBytes(32).toString("base64url");
      result = await provisionLocalBridge(pool, {
        serverKeyVersion: server.current.version,
        channelCredential,
      });
      material = { ...material, channelCredential };
      await atomicReplace(materialPath, `${JSON.stringify(material)}\n`);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await pool.end();
  }
}

async function atomicWrite(filePath, contents) {
  const temporary = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, filePath);
}

async function atomicReplace(filePath, contents) {
  const temporary = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, filePath);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function writeExact(filePath, document) {
  const contents = `${JSON.stringify(document)}\n`;
  try {
    if (await readFile(filePath, "utf8") === contents) return;
    throw new Error("local_bridge_provision_failed");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await atomicWrite(filePath, contents);
}

main().catch(() => {
  process.stderr.write("local_bridge_provision_failed\n");
  process.exitCode = 1;
});
