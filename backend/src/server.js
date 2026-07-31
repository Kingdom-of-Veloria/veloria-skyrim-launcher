import Fastify from "fastify";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import argon2 from "argon2";
import pg from "pg";
import crypto from "node:crypto";

const { Pool } = pg;

const required = ["DATABASE_URL", "JWT_SECRET"];
for (const name of required) {
  if (!process.env[name]) throw new Error(`Missing required environment variable: ${name}`);
}
if (process.env.JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");

const app = Fastify({
  logger: true,
  trustProxy: process.env.TRUST_PROXY === "true",
  bodyLimit: 16 * 1024,
});
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

await app.register(jwt, {
  secret: process.env.JWT_SECRET,
  sign: {
    expiresIn: "15m",
    iss: "kingdoms-of-veloria",
    aud: "veloria-launcher",
  },
  verify: {
    allowedIss: "kingdoms-of-veloria",
    allowedAud: "veloria-launcher",
  },
});

await app.register(rateLimit, {
  global: false,
  max: 100,
  timeWindow: "1 minute",
});

const genericLoginError = { message: "Unable to sign in with those credentials." };
const usernamePattern = /^[A-Za-z0-9_]{3,24}$/;

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id UUID PRIMARY KEY,
      username VARCHAR(24) NOT NULL,
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(24) NOT NULL DEFAULT 'player',
      is_banned BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_login_at TIMESTAMPTZ
    );
    CREATE UNIQUE INDEX IF NOT EXISTS accounts_username_lower_unique
      ON accounts (LOWER(username));
    CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_lower_unique
      ON accounts (LOWER(email));
  `);
}

function publicAccount(account) {
  return { id: account.id, username: account.username, role: account.role };
}

async function authenticate(request, reply) {
  try {
    await request.jwtVerify();
  } catch {
    return reply.code(401).send({ message: "Authentication required." });
  }
}

app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { status: "ok", service: "veloria-auth" };
});

app.post("/auth/register", {
  config: { rateLimit: { max: 5, timeWindow: "1 hour" } },
}, async (request, reply) => {
  const { username, email, password } = request.body ?? {};
  const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!usernamePattern.test(username ?? "") || !normalizedEmail.includes("@") || typeof password !== "string" || password.length < 12) {
    return reply.code(400).send({ message: "Enter a valid username, email, and password of at least 12 characters." });
  }

  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  try {
    const result = await pool.query(
      `INSERT INTO accounts (id, username, email, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, username, role`,
      [crypto.randomUUID(), username, normalizedEmail, passwordHash],
    );
    return reply.code(201).send({ account: publicAccount(result.rows[0]) });
  } catch (error) {
    if (error?.code === "23505") return reply.code(409).send({ message: "That username or email is already registered." });
    throw error;
  }
});

app.post("/auth/login", {
  config: { rateLimit: { max: 8, timeWindow: "15 minutes" } },
}, async (request, reply) => {
  const { identity, password } = request.body ?? {};
  if (typeof identity !== "string" || typeof password !== "string") {
    return reply.code(401).send(genericLoginError);
  }

  const result = await pool.query(
    `SELECT id, username, role, password_hash, is_banned
       FROM accounts
      WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)
      LIMIT 1`,
    [identity.trim()],
  );
  const account = result.rows[0];
  const valid = account ? await argon2.verify(account.password_hash, password) : false;
  if (!valid || account.is_banned) return reply.code(401).send(genericLoginError);

  await pool.query("UPDATE accounts SET last_login_at = NOW() WHERE id = $1", [account.id]);
  const accessToken = await reply.jwtSign({ sub: account.id, username: account.username, role: account.role });
  return { accessToken, account: publicAccount(account) };
});

app.get("/auth/me", { preHandler: authenticate }, async (request, reply) => {
  const result = await pool.query(
    "SELECT id, username, role, is_banned FROM accounts WHERE id = $1",
    [request.user.sub],
  );
  const account = result.rows[0];
  if (!account || account.is_banned) return reply.code(401).send({ message: "Authentication required." });
  return { account: publicAccount(account) };
});

app.get("/launcher/news", async () => ({ items: [] }));
app.get("/server/status", async () => ({ online: false, players: 0, name: "Kingdoms of Veloria RP" }));

app.addHook("onClose", async () => pool.end());

await migrate();
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8080) });

