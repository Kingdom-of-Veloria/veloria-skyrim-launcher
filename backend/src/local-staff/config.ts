import path from "node:path";

export const LOCAL_STAFF_SERVER_ID = "018f0000-0000-7000-8000-000000000001";
export const LOCAL_STAFF_AUDIENCE = "skymp:development:veloria-one";

const allowedKeys = new Set([
  "VELORIA_LOCAL_MODE",
  "VELORIA_LOCAL_API_ORIGIN",
  "VELORIA_LOCAL_DATABASE_URL",
  "VELORIA_LOCAL_REDIS_URL",
  "VELORIA_LOCAL_STATE_ROOT",
  "VELORIA_LOCAL_SERVER_ID",
  "VELORIA_LOCAL_AUDIENCE",
  "VELORIA_LOCAL_SERVER_KEYS_FILE",
  "VELORIA_LOCAL_CHANNEL_KEYS_FILE",
  "VELORIA_LOCAL_OPERATOR_KEYS_FILE",
  "VELORIA_LOCAL_INSTANCE_ID",
  "VELORIA_LOCAL_INSTANCE_NONCE",
]);

export interface LocalStaffConfig {
  readonly mode: "local_staff_test";
  readonly apiOrigin: "http://127.0.0.1:33080";
  readonly port: 33080;
  readonly databaseUrl: string;
  readonly redisUrl: "redis://127.0.0.1:36379";
  readonly stateRoot: string;
  readonly serverId: typeof LOCAL_STAFF_SERVER_ID;
  readonly audience: typeof LOCAL_STAFF_AUDIENCE;
  readonly instanceId: string;
  readonly instanceNonce: string;
  readonly keyFiles: Readonly<{
    server: string;
    channel: string;
    operator: string;
  }>;
}

function fail(): never {
  throw new Error("local_staff_configuration_invalid");
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  return value || fail();
}

function isWithin(root: string, candidate: string): boolean {
  if (!path.isAbsolute(root) || !path.isAbsolute(candidate)) return false;
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function exactUrl(raw: string, protocol: string, port: string, pathname: string): boolean {
  try {
    const value = new URL(raw);
    return value.protocol === protocol
      && value.hostname === "127.0.0.1"
      && value.port === port
      && value.pathname === pathname
      && value.search === ""
      && value.hash === "";
  } catch {
    return false;
  }
}

export function loadLocalStaffConfig(env: NodeJS.ProcessEnv): LocalStaffConfig {
  for (const key of Object.keys(env)) {
    if (key.startsWith("VELORIA_LOCAL_") && !allowedKeys.has(key)) fail();
  }
  if (required(env, "VELORIA_LOCAL_MODE") !== "local_staff_test") fail();
  const apiOrigin = required(env, "VELORIA_LOCAL_API_ORIGIN");
  if (apiOrigin !== "http://127.0.0.1:33080") fail();
  const databaseUrl = required(env, "VELORIA_LOCAL_DATABASE_URL");
  if (!exactUrl(databaseUrl, "mysql:", "33306", "/veloria_staff_alpha")) fail();
  const redisUrl = required(env, "VELORIA_LOCAL_REDIS_URL");
  if (redisUrl !== "redis://127.0.0.1:36379") fail();
  const stateRoot = required(env, "VELORIA_LOCAL_STATE_ROOT");
  if (!path.isAbsolute(stateRoot)) fail();
  const serverId = required(env, "VELORIA_LOCAL_SERVER_ID");
  const audience = required(env, "VELORIA_LOCAL_AUDIENCE");
  if (serverId !== LOCAL_STAFF_SERVER_ID || audience !== LOCAL_STAFF_AUDIENCE) fail();
  const instanceId = required(env, "VELORIA_LOCAL_INSTANCE_ID");
  if (!/^[a-f0-9]{32}$/.test(instanceId)) fail();
  const instanceNonce = required(env, "VELORIA_LOCAL_INSTANCE_NONCE");
  if (!/^[A-Za-z0-9_-]{43,128}$/u.test(instanceNonce)) fail();
  const keyFiles = Object.freeze({
    server: required(env, "VELORIA_LOCAL_SERVER_KEYS_FILE"),
    channel: required(env, "VELORIA_LOCAL_CHANNEL_KEYS_FILE"),
    operator: required(env, "VELORIA_LOCAL_OPERATOR_KEYS_FILE"),
  });
  if (!Object.values(keyFiles).every((value) => isWithin(stateRoot, value))) fail();

  return Object.freeze({
    mode: "local_staff_test",
    apiOrigin: "http://127.0.0.1:33080",
    port: 33080,
    databaseUrl,
    redisUrl: "redis://127.0.0.1:36379",
    stateRoot: path.resolve(stateRoot),
    serverId: LOCAL_STAFF_SERVER_ID,
    audience: LOCAL_STAFF_AUDIENCE,
    instanceId,
    instanceNonce,
    keyFiles,
  });
}
