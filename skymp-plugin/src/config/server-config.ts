export interface ServerConfig {
  readonly apiOrigin: URL;
  readonly serverId: string;
  readonly environment: "local" | "staging";
  readonly hmacKeyFile: string;
  readonly reconnectTimeoutMs: 30_000;
  readonly maxInteractionUnits: 256;
  readonly stateDirectory: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

function required(environment: Environment, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error("server_config_invalid");
  return value;
}

export function loadServerConfig(environment: Environment): ServerConfig {
  const environmentName = required(environment, "SKYMP_ENVIRONMENT");
  if (environmentName !== "local" && environmentName !== "staging") {
    throw new Error("server_config_invalid");
  }

  let apiOrigin: URL;
  try {
    apiOrigin = new URL(required(environment, "SKYMP_API_ORIGIN"));
  } catch {
    throw new Error("server_config_invalid");
  }
  if (
    (environmentName !== "local" && apiOrigin.protocol !== "https:")
    || (apiOrigin.protocol !== "https:" && apiOrigin.protocol !== "http:")
    || apiOrigin.username !== ""
    || apiOrigin.password !== ""
  ) {
    throw new Error("server_config_invalid");
  }

  return Object.freeze({
    apiOrigin,
    serverId: required(environment, "SKYMP_SERVER_ID"),
    environment: environmentName,
    hmacKeyFile: required(environment, "SKYMP_SERVER_KEYS_FILE"),
    reconnectTimeoutMs: 30_000,
    maxInteractionUnits: 256,
    stateDirectory: required(environment, "SKYMP_STATE_DIRECTORY"),
  });
}
