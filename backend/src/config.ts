export interface AppConfig {
  nodeEnv: string;
  port: number;
  publicOrigin: string;
  websiteOrigin: string;
  databaseUrl: string;
  tokenPepper: string;
  cookieSecret: string;
  smtpUrl: string;
  breachedPasswordApi: string;
}

const productionApiOrigin = "https://api.kingdomsofveloria.com";
const allowedNodeEnvironments = new Set(["development", "production", "test"]);

function requiredValue(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error("configuration_invalid");
  }

  return value;
}

function loadPort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return 3000;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("configuration_invalid");
  }

  return port;
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const nodeEnv = env.NODE_ENV?.trim();
  if (!nodeEnv || !allowedNodeEnvironments.has(nodeEnv)) {
    throw new Error("configuration_invalid");
  }

  const isProduction = nodeEnv === "production";

  const config: AppConfig = {
    nodeEnv,
    port: loadPort(env.PORT),
    publicOrigin: isProduction
      ? requiredValue(env, "PUBLIC_ORIGIN")
      : (env.PUBLIC_ORIGIN ?? "http://localhost:3000"),
    websiteOrigin: isProduction
      ? requiredValue(env, "WEBSITE_ORIGIN")
      : (env.WEBSITE_ORIGIN ?? "http://localhost:5173"),
    databaseUrl: isProduction ? requiredValue(env, "DATABASE_URL") : (env.DATABASE_URL ?? ""),
    tokenPepper: isProduction ? requiredValue(env, "TOKEN_PEPPER") : (env.TOKEN_PEPPER ?? ""),
    cookieSecret: isProduction ? requiredValue(env, "COOKIE_SECRET") : (env.COOKIE_SECRET ?? ""),
    smtpUrl: isProduction ? requiredValue(env, "SMTP_URL") : (env.SMTP_URL ?? ""),
    breachedPasswordApi: isProduction
      ? requiredValue(env, "BREACHED_PASSWORD_API")
      : (env.BREACHED_PASSWORD_API ?? ""),
  };

  if (isProduction && config.publicOrigin !== productionApiOrigin) {
    throw new Error("configuration_invalid");
  }

  return config;
}
