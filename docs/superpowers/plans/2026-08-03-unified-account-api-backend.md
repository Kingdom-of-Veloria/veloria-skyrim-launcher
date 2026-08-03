# Unified Account API Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and validate the production Fastify/MariaDB account API that becomes the single authentication and game-ticket backend for the Kingdoms of Veloria website and Tauri launcher.

**Architecture:** A new `backend/` TypeScript service owns validation, password hashing, email verification, opaque web and launcher sessions, refresh rotation, recovery, audit events, and one-time tickets. Repository modules expose narrow typed interfaces; routes never issue SQL directly. The existing IONOS MariaDB remains authoritative only if a read-only connectivity preflight from the intended Fastify VPS succeeds over TLS.

**Tech Stack:** Node.js 22 LTS, TypeScript, Fastify 5, MariaDB 10.11 through `mysql2`, TypeBox JSON schemas, Argon2id, Vitest, Fastify injection tests, Testcontainers MariaDB integration tests, pnpm, and PowerShell deployment preflight scripts.

## Global Constraints

- Production account traffic uses only `https://api.kingdomsofveloria.com`.
- The IONOS MariaDB database is authoritative only after a TLS connectivity preflight from the intended API host; failure stops implementation before schema mutation.
- Never log or commit passwords, hashes, session cookies, access tokens, refresh credentials, game tickets, reset/verification tokens, database credentials, SMTP credentials, or private keys.
- Passwords contain at least 12 characters and have a strict 1,024-byte UTF-8 maximum.
- Access credentials expire in no more than 900 seconds; launcher refresh credentials expire in no more than 2,592,000 seconds; game tickets expire in no more than 60 seconds; password-reset tokens expire in 1,800 seconds.
- Password reset and administrative disable revoke every web session and launcher refresh family for the account.
- Website Discord OAuth sign-up/sign-in, explicit account linking, and official-server joining are included. Discord authentication inside the Tauri launcher, inventories, guild management, trading, forum authorization, and multi-character selection are outside this plan.
- `Continue with Discord` starts website OAuth; `Join our Discord` remains a separate outbound invite and never changes authentication state.
- No existing table is dropped and no record is changed until a verified backup exists and the four observed legacy tables are reconfirmed empty.

---

### Task 1: Establish the Backend Boundary and Deployment Preflight

**Files:**
- Create: `backend/package.json`
- Create: `backend/tsconfig.json`
- Create: `backend/src/config.ts`
- Create: `backend/src/app.ts`
- Create: `backend/src/server.ts`
- Create: `backend/src/routes/health.ts`
- Create: `backend/tests/health.test.ts`
- Create: `backend/scripts/check-database-connectivity.mjs`
- Modify: `.gitignore`
- Modify: `README.md`

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv): AppConfig` and `buildApp(options: BuildAppOptions): Promise<FastifyInstance>`.
- Produces: read-only preflight output containing only reachability, TLS status, server version, database name, and table row counts.
- Consumes: runtime environment variables; no `.env` file is committed.

- [ ] **Step 1: Write the failing health/config tests**

  ```ts
  import { describe, expect, it } from "vitest";
  import { loadConfig } from "../src/config.js";
  import { buildApp } from "../src/app.js";

  describe("backend boundary", () => {
    it("rejects production configuration without required secrets", () => {
      expect(() => loadConfig({ NODE_ENV: "production" })).toThrow("configuration_invalid");
    });

    it("serves a dependency-neutral health response", async () => {
      const app = await buildApp({ mode: "test" });
      const response = await app.inject({ method: "GET", url: "/healthz" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "ok" });
      await app.close();
    });
  });
  ```

- [ ] **Step 2: Run the focused test and verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/health.test.ts`

  Expected: FAIL because `config.ts` and `app.ts` do not exist.

- [ ] **Step 3: Create the pinned Node project and strict TypeScript configuration**

  `package.json` scripts must be:

  ```json
  {
    "scripts": {
      "build": "tsc -p tsconfig.json",
      "dev": "tsx watch src/server.ts",
      "lint": "eslint .",
      "test": "vitest run",
      "test:integration": "vitest run tests/integration",
      "start": "node dist/server.js"
    },
    "engines": { "node": ">=22 <23" },
    "packageManager": "pnpm@11.9.0"
  }
  ```

  Install exact versions into the lockfile with:

  `pnpm.cmd add --save-exact fastify @fastify/cookie @fastify/cors @fastify/helmet @fastify/rate-limit @sinclair/typebox mysql2 argon2 nodemailer`

  `pnpm.cmd add --save-dev --save-exact typescript tsx vitest eslint typescript-eslint @types/node @types/nodemailer testcontainers`

- [ ] **Step 4: Implement the minimal app boundary**

  `AppConfig` must include `nodeEnv`, `port`, `publicOrigin`, `websiteOrigin`, `databaseUrl`, `tokenPepper`, `cookieSecret`, `smtpUrl`, and `breachedPasswordApi`. `loadConfig` rejects missing values in production and never includes secret values in thrown errors.

  `GET /healthz` returns `{ "status": "ok" }` without database, version, hostname, or secret metadata.

- [ ] **Step 5: Implement the read-only connectivity preflight**

  The script must:

  - require `DATABASE_URL` from the process environment;
  - require a verified TLS connection;
  - run `SELECT VERSION()` and `SELECT COUNT(*)` against only `accounts`, `account_sessions`, `characters`, and `game_tickets`;
  - redact username, password, hostname, and query errors that could contain the URL; and
  - exit nonzero unless every observed table remains at zero rows.

  Run the script first against a local disposable database. Run it against IONOS from the intended Fastify VPS only during the production preflight; do not paste the connection string into the command or chat.

- [ ] **Step 6: Run verification**

  Run: `cd backend; pnpm.cmd test -- tests/health.test.ts`

  Run: `cd backend; pnpm.cmd build`

  Expected: PASS. If the production connectivity preflight later fails, stop and revise the deployment design; do not expose MariaDB publicly or weaken TLS.

- [ ] **Step 7: Commit**

  ```powershell
  git add .gitignore README.md backend/package.json backend/pnpm-lock.yaml backend/tsconfig.json backend/src backend/tests backend/scripts
  git commit -m "feat: establish account API boundary"
  ```

---

### Task 2: Add Transactional Schema Migrations and Repositories

**Files:**
- Create: `backend/src/db/pool.ts`
- Create: `backend/src/db/migrate.ts`
- Create: `backend/src/db/migrations/001_unified_accounts.sql`
- Create: `backend/src/repositories/accounts.ts`
- Create: `backend/src/repositories/sessions.ts`
- Create: `backend/src/repositories/tickets.ts`
- Create: `backend/tests/integration/schema.test.ts`
- Create: `backend/tests/helpers/mariadb.ts`

**Interfaces:**
- Produces: `AccountRepository`, `SessionRepository`, and `TicketRepository` interfaces.
- Produces: `runMigrations(pool): Promise<void>` with an append-only `schema_migrations` ledger.
- Consumes: `mysql2/promise` pool with UTC session timezone and parameterized queries only.

- [ ] **Step 1: Write the failing migration integration test**

  ```ts
  it("creates constrained account and credential tables idempotently", async () => {
    const database = await startMariaDb();
    await runMigrations(database.pool);
    await runMigrations(database.pool);
    expect(await database.tableNames()).toEqual(expect.arrayContaining([
      "accounts", "email_verifications", "password_resets", "web_sessions",
      "refresh_sessions", "game_tickets", "auth_audit", "schema_migrations"
    ]));
    await database.stop();
  });
  ```

- [ ] **Step 2: Run the focused integration test and verify RED**

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/schema.test.ts`

  Expected: FAIL because the migration runner does not exist.

- [ ] **Step 3: Write the exact first migration**

  Use `BINARY(16)` UUID primary keys, `VARBINARY(320)` normalized unique keys, `VARCHAR(255)` display fields, `VARBINARY(32)` SHA-256/HMAC token digests, UTC `DATETIME(6)`, InnoDB, and `utf8mb4_unicode_ci` display collation. Include:

  - `accounts` with unique `email_normalized` and `character_name_normalized` indexes;
  - `email_verifications` and `password_resets` with token hash, expiry, consumption, and creation fields;
  - `web_sessions` with session hash, expiry, last use, and revocation;
  - `refresh_sessions` with refresh hash, family ID, replacement link, access hash/expiry, and revocation;
  - `game_tickets` with ticket hash, audience, expiry, and atomic consumption field; and
  - `auth_audit` with event category/result, optional account ID, correlation ID, reduced source hash, and timestamp.

  For v1, `accounts.id` is also the one-to-one playable character identity consumed by game tickets and the SkyMP bridge. Do not create, migrate, drop, or write the empty legacy `characters` table. Update the already-authored bridge migration `002_skymp_authority_bridge.sql` so every account/character reference uses `BINARY(16)` and references `accounts(id)`. Convert every other persistent bridge UUID—including server, binding, ticket, action, stream, event, cursor, snapshot, audit, correlation, idempotency, and nonce identifiers—to `BINARY(16)` as well. UUID parsing/format checks move to typed repository/protocol boundaries; non-UUID SkyMP actor/entity references remain bounded strings.

  Add foreign keys with `ON DELETE RESTRICT`. Do not add cascade deletion for accounts.

- [ ] **Step 4: Implement focused repositories**

  Required signatures:

  ```ts
  interface AccountRepository {
    create(input: NewAccount, tx: DbTransaction): Promise<PublicAccount>;
    findForLogin(identity: NormalizedIdentity): Promise<AccountWithPassword | null>;
    markEmailVerified(accountId: Buffer, now: Date): Promise<boolean>;
    updatePasswordAndRevoke(accountId: Buffer, passwordHash: string, now: Date): Promise<void>;
  }

  interface SessionRepository {
    createWebSession(input: NewWebSession): Promise<string>;
    rotateRefresh(input: RefreshRotation): Promise<RotatedSession | "replay" | "invalid">;
    revokeAllForAccount(accountId: Buffer, now: Date): Promise<void>;
  }

  interface TicketRepository {
    issue(input: NewGameTicket): Promise<string>;
    consume(ticket: string, audience: string, now: Date): Promise<TicketClaims | null>;
  }
  ```

  Repositories return domain values and never expose raw SQL rows to routes.

- [ ] **Step 5: Verify constraints and rollback behavior**

  Add tests proving normalized collisions fail, foreign keys reject orphan sessions, migration reruns are idempotent, and failed multi-table writes roll back.

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/schema.test.ts`

- [ ] **Step 6: Commit**

  ```powershell
  git add backend/src/db backend/src/repositories backend/tests
  git commit -m "feat: add transactional account schema"
  ```

---

### Task 3: Implement Identity and Password Security

**Files:**
- Create: `backend/src/domain/identity.ts`
- Create: `backend/src/domain/passwords.ts`
- Create: `backend/src/domain/secrets.ts`
- Create: `backend/tests/identity.test.ts`
- Create: `backend/tests/passwords.test.ts`

**Interfaces:**
- Produces: `normalizeEmail(value): NormalizedEmail`, `normalizeCharacterName(value): NormalizedCharacterName`, and `normalizeIdentity(value): NormalizedIdentity`.
- Produces: `PasswordService.hash`, `PasswordService.verify`, and `PasswordService.assertAcceptable`.
- Produces: `issueOpaqueSecret(bytes = 32)` and `digestOpaqueSecret(secret, pepper)`.

- [ ] **Step 1: Write failing normalization tests**

  Cover whitespace, email domain case, IDNA, Unicode NFKC, character-name case folding, repeated spaces, apostrophes, hyphens, bidi/invisible controls, reserved staff names, confusable names, oversized input, and invalid email.

  ```ts
  expect(normalizeCharacterName("  Elara   Snow ").display).toBe("Elara Snow");
  expect(normalizeCharacterName("ELARA SNOW").lookup).toEqual(normalizeCharacterName("Elara Snow").lookup);
  expect(() => normalizeCharacterName("Admin\u202E")).toThrow("character_name_invalid");
  ```

- [ ] **Step 2: Write failing password tests**

  Prove rejection below 12 characters, above 1,024 UTF-8 bytes, on the local common-password denylist, and when the k-anonymity range response contains the suffix. Prove the remote request contains exactly five uppercase SHA-1 prefix characters and never the password or complete digest.

- [ ] **Step 3: Run focused tests and verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/identity.test.ts tests/passwords.test.ts`

- [ ] **Step 4: Implement normalization and secret utilities**

  Store normalized lookup values as UTF-8 bytes. Generate 32-byte random secrets with Node `crypto.randomBytes`, encode with base64url, and store only `HMAC-SHA-256(tokenPepper, secret)`.

- [ ] **Step 5: Implement password policy and Argon2id**

  Use the maintained `argon2` library's Argon2id mode with an encoded, versioned hash. Read cost parameters from validated production configuration, enforce reviewed minimums, and expose `needsRehash(encodedHash)` for later upgrades. Use a five-character SHA-1 prefix for the breached-password range request, a short timeout, `Add-Padding: true`, and fail closed with `password_check_unavailable`.

- [ ] **Step 6: Run focused tests and secret-pattern scan**

  Run: `cd backend; pnpm.cmd test -- tests/identity.test.ts tests/passwords.test.ts`

  Run: `rg -n "password=|refreshToken.*fixture|BEGIN.*PRIVATE KEY|DATABASE_URL=.*@" backend --glob '!pnpm-lock.yaml'`

  Expected: tests pass; scan finds no committed secret assignment.

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src/domain backend/tests
  git commit -m "feat: harden account identities and passwords"
  ```

---

### Task 4: Implement Registration and Email Verification

**Files:**
- Create: `backend/src/mail/mailer.ts`
- Create: `backend/src/services/registration.ts`
- Create: `backend/src/routes/registration.ts`
- Create: `backend/src/routes/verification.ts`
- Create: `backend/tests/registration.test.ts`
- Create: `backend/tests/verification.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `POST /auth/register`, `POST /auth/verification/resend`, and `POST /auth/verification/consume`.
- Consumes: identity/password services, account repository, token digests, and `Mailer.sendVerification`.

- [ ] **Step 1: Write failing route tests with injected repositories and mailer**

  Test `202` registration, invalid terms version, field validation, duplicate normalized identities, generic resend response, mail failure rollback/compensation, expired token, replacement invalidation, single use, and rate-limit response.

  ```ts
  const response = await app.inject({
    method: "POST", url: "/auth/register",
    payload: { email: "player@example.com", characterName: "Elara Snow", password: validPassword, termsVersion: "seven-edicts-v1" }
  });
  expect(response.statusCode).toBe(202);
  expect(response.json()).toEqual({ status: "verification_required" });
  expect(JSON.stringify(mail.sent)).not.toContain(validPassword);
  ```

- [ ] **Step 2: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/registration.test.ts tests/verification.test.ts`

- [ ] **Step 3: Implement exact TypeBox request schemas and safe error codes**

  Reject unsupported fields and non-JSON content. Cap body size before parsing. Register route-specific rate limits using source hash plus normalized identity when available.

- [ ] **Step 4: Implement registration transaction and verification tokens**

  Create the pending account and hashed verification token transactionally. Send a link only to `https://kingdomsofveloria.com/account/verify?token=<random-token>`. The token is never returned in production responses or logs. Replacement invalidates prior unconsumed verification rows.

- [ ] **Step 5: Implement verification consumption**

  Atomically consume one unexpired token and set `email_verified_at`. Reuse and expiry return the same safe invalid-token response.

- [ ] **Step 6: Run focused and integration tests**

  Run: `cd backend; pnpm.cmd test -- tests/registration.test.ts tests/verification.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/schema.test.ts`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: add verified account registration"
  ```

---

### Task 5: Implement Secure Web Sessions and CSRF Controls

**Files:**
- Create: `backend/src/services/authenticate.ts`
- Create: `backend/src/services/web-sessions.ts`
- Create: `backend/src/routes/web-auth.ts`
- Create: `backend/src/plugins/web-security.ts`
- Create: `backend/tests/web-auth.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `POST /auth/web/login`, `POST /auth/web/logout`, and `GET /auth/web/session`.
- Produces: host-only cookie `veloria_session` with `HttpOnly`, `Secure`, `SameSite=Lax`, and path `/auth/web`.
- Consumes: `authenticate(identity, password)` and web-session repository methods.

- [ ] **Step 1: Write failing web-auth tests**

  Cover email login, character-name login, generic bad credentials, comparable password verification for missing identity, verified/unverified/disabled gates, exact cookie flags, allowed origin, rejected origin, CSRF failure, logout idempotency, expiry, and `Cache-Control: no-store`.

- [ ] **Step 2: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/web-auth.test.ts`

- [ ] **Step 3: Implement shared authentication**

  `authenticate` returns only a public account and internal account ID after verifying password and account state. For missing accounts, verify against a startup-generated dummy Argon2id hash before returning `authentication_failed`.

- [ ] **Step 4: Implement opaque web sessions**

  Generate a random session, store only its digest, and set the cookie. Validate the exact website `Origin` for state-changing browser requests and require a CSRF token bound to the session. Never expose the session value to JavaScript response bodies.

- [ ] **Step 5: Apply browser security headers**

  Configure Helmet with a restrictive API policy, deny framing, no-sniff, strict referrer policy, and HSTS in production. CORS allows credentialed requests only from the exact production website origin and explicit non-production origins outside production.

- [ ] **Step 6: Run tests**

  Run: `cd backend; pnpm.cmd test -- tests/web-auth.test.ts`

  Run: `cd backend; pnpm.cmd build`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: add secure website sessions"
  ```

---

### Task 6: Implement Launcher Login, Rotation, and Logout

**Files:**
- Create: `backend/src/services/launcher-sessions.ts`
- Create: `backend/src/routes/launcher-auth.ts`
- Create: `backend/tests/launcher-auth.test.ts`
- Modify: `backend/src/app.ts`
- Verify: `launcher/tests/fixtures/launcher-auth-contract.json`

**Interfaces:**
- Produces: `POST /auth/launcher/login`, `POST /auth/launcher/refresh`, and `POST /auth/launcher/logout`.
- Preserves: launcher's existing camelCase response contract and lifetime limits.
- Consumes: shared authentication plus transactional `SessionRepository.rotateRefresh`.

- [ ] **Step 1: Write failing launcher contract tests**

  Load `launcher/tests/fixtures/launcher-auth-contract.json` and test exact request/response keys. Cover email and character login, unverified/disabled rejection, 900-second access maximum, 30-day refresh maximum, rotation, replay-family revocation, concurrent rotation, logout idempotency, malformed/oversized input, and token redaction.

- [ ] **Step 2: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/launcher-auth.test.ts`

- [ ] **Step 3: Implement login issuance**

  Generate independent random access and refresh credentials. Store only digests. Return:

  ```ts
  type LauncherLoginResponse = {
    accessToken: string;
    expiresIn: number;
    refreshToken: string;
    refreshExpiresIn: number;
    account: { username: string; role: string; whitelisted: boolean; approvedCharacter: string | null };
  };
  ```

- [ ] **Step 4: Implement atomic refresh rotation**

  In one transaction, lock the refresh row, reject expiry/revocation, replace the refresh and access digests, and mark the old row replaced. When an already replaced credential is presented, revoke every row in the family and return `authentication_failed`.

- [ ] **Step 5: Implement logout**

  Revoke the presented refresh session/family without revealing whether it existed. Do not use cookies or redirects on launcher routes.

- [ ] **Step 6: Run backend and launcher contract tests**

  Run: `cd backend; pnpm.cmd test -- tests/launcher-auth.test.ts`

  Run: `cd launcher/src-tauri; cargo test --test auth_contract -- --nocapture`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend launcher/tests/fixtures/launcher-auth-contract.json
  git commit -m "feat: add rotating launcher sessions"
  ```

---

### Task 7: Implement Recovery, Email Change, and Global Revocation

**Files:**
- Create: `backend/src/services/recovery.ts`
- Create: `backend/src/routes/recovery.ts`
- Create: `backend/src/routes/account-email.ts`
- Create: `backend/tests/recovery.test.ts`
- Create: `backend/tests/account-email.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `POST /auth/password/request`, `POST /auth/password/reset`, `POST /auth/account/email/request`, and `POST /auth/account/email/verify`.
- Consumes: password policy, mailer, account repository, and global session revocation.

- [ ] **Step 1: Write failing recovery tests**

  Cover generic request response, no mail for unknown identity, hashed 30-minute token, single use, expiry, breached-password rejection, password-hash replacement, revocation of all web/refresh sessions, and audit event redaction.

- [ ] **Step 2: Write failing email-change tests**

  Cover recent password confirmation, normalized collision, verification of the new address, old address remaining authoritative until consumption, and session revocation after completion.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/recovery.test.ts tests/account-email.test.ts`

- [ ] **Step 4: Implement password reset**

  Store only the reset-token digest. On successful consumption, update the password and revoke every web session and refresh family in one transaction. Consume all outstanding reset tokens for the account.

- [ ] **Step 5: Implement email change**

  Require an authenticated restricted or full web session plus recent password verification. Store the pending normalized/display email with a hashed verification token. Atomically swap the email only after token consumption.

- [ ] **Step 6: Run tests**

  Run: `cd backend; pnpm.cmd test -- tests/recovery.test.ts tests/account-email.test.ts`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: add secure account recovery"
  ```

---

### Task 8: Implement One-Time Game Tickets and Safe Audit Events

**Files:**
- Create: `backend/src/services/game-tickets.ts`
- Create: `backend/src/routes/game-tickets.ts`
- Create: `backend/src/services/audit.ts`
- Create: `backend/tests/game-tickets.test.ts`
- Create: `backend/tests/audit.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `POST /auth/game-ticket` and internal `consumeGameTicket(ticket, audience, now)`.
- Consumes: valid launcher access credential, account readiness fields, ticket repository, and safe audit sink.

- [ ] **Step 1: Write failing ticket tests**

  Cover missing/expired access token, unverified/disabled/unwhitelisted/unapproved account, exact audience, 60-second maximum, digest-only storage, atomic single use, wrong audience, expiry, concurrent consumption, and safe response caching headers.

- [ ] **Step 2: Write failing audit tests**

  Pass objects containing every forbidden secret field and prove serialized audit records contain only event category, result, account ID when known, correlation ID, reduced source hash, and timestamp.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/game-tickets.test.ts tests/audit.test.ts`

- [ ] **Step 4: Implement issuance and consumption**

  Authenticate the bearer access credential by digest. Issue only when all readiness gates pass. Store only the ticket digest and atomically set `consumed_at` with `WHERE consumed_at IS NULL AND expires_at > ? AND audience = ?`.

- [ ] **Step 5: Implement audit allow-listing**

  Construct audit rows from explicit scalar parameters. Never spread request, response, error, headers, or account objects into audit metadata.

- [ ] **Step 6: Run tests**

  Run: `cd backend; pnpm.cmd test -- tests/game-tickets.test.ts tests/audit.test.ts`

  Run: `cd backend; pnpm.cmd test`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: issue single-use game tickets"
  ```

---

### Task 9: Add Discord Website OAuth, Explicit Linking, and Server Join

**Files:**
- Create: `backend/src/services/discord-oauth.ts`
- Create: `backend/src/routes/discord-auth.ts`
- Create: `backend/src/repositories/external-identities.ts`
- Create: `backend/tests/discord-auth.test.ts`
- Create: `backend/tests/discord-guild-join.test.ts`
- Modify: `backend/src/db/migrations/001_unified_accounts.sql`
- Modify: `backend/src/config.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `GET /auth/discord/start`, `GET /auth/discord/callback`, `POST /auth/discord/complete`, and `POST /auth/discord/link`.
- Consumes: Discord authorization-code endpoints, authenticated user endpoint, `identify email guilds.join` scopes, exact callback `https://api.kingdomsofveloria.com/auth/discord/callback`, and a server-side bot token used only for official-server joining.
- Produces: a restricted completion session for new Discord identities; never returns Discord tokens to browser JavaScript.

- [ ] **Step 1: Write failing OAuth state and callback tests**

  Cover a 10-minute maximum state lifetime, state digest-only storage, single use, replay, wrong intent, mismatched authenticated account on link, Discord denial, code-exchange failure, exact callback URI, exact scope set, and safe redirect to the website.

  ```ts
  const start = await app.inject({ method: "GET", url: "/auth/discord/start?intent=signup" });
  expect(start.statusCode).toBe(302);
  const authorization = new URL(start.headers.location!);
  expect(authorization.origin).toBe("https://discord.com");
  expect(authorization.searchParams.get("scope")).toBe("identify email guilds.join");
  expect(authorization.searchParams.get("redirect_uri")).toBe("https://api.kingdomsofveloria.com/auth/discord/callback");
  ```

- [ ] **Step 2: Write failing collision and completion tests**

  Cover new Discord identity, unique Discord ID, existing Discord sign-in, matching-email refusal to auto-link, explicit password-confirmed link, already-linked Discord refusal, character-name collision, launcher-password policy, Seven Edicts acceptance, and email verification state.

- [ ] **Step 3: Write failing official-server join tests**

  Assert the Discord user access token is sent only in the server-side guild-member request body, the bot token only in its authorization header, the configured guild ID cannot come from the browser, successful `201/204` is accepted, and Discord failure preserves the Veloria account while returning `discord_join_retry_available` plus the configured public invite URL.

- [ ] **Step 4: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/discord-auth.test.ts tests/discord-guild-join.test.ts`

- [ ] **Step 5: Extend the schema and configuration**

  Add `external_identities` with unique `(provider, provider_user_id)` and one Discord identity per account. Add `oauth_states` with state digest, intent, optional bound account, return-path key, expiry, and consumed time. Validate `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, and `DISCORD_INVITE_URL` only in production; errors never include their values.

- [ ] **Step 6: Implement the authorization-code flow**

  Generate random state, store only its digest, request only `identify email guilds.join`, consume state before mutation, exchange the code server-side, fetch `/users/@me`, and discard Discord access/refresh tokens after identity processing and the bounded server-join attempt. Do not store them in sessions, cookies, audit rows, or logs.

- [ ] **Step 7: Implement safe sign-up, sign-in, and linking**

  New identities receive a restricted, opaque, HttpOnly completion session. Completion requires character name, launcher password, terms acceptance, and verification policy. Existing Discord links create a web session. Matching email without an existing link returns `explicit_link_required`; linking requires a current web session plus recent Veloria password confirmation.

- [ ] **Step 8: Implement official-server joining and invite fallback**

  Use the configured guild ID and bot token only on the server. Treat successful existing membership as success. On rate limit or Discord failure, retain the Veloria account, record a redacted audit event, and show a retry action plus the separately configured `Join our Discord` invite.

- [ ] **Step 9: Run focused and full tests**

  Run: `cd backend; pnpm.cmd test -- tests/discord-auth.test.ts tests/discord-guild-join.test.ts`

  Run: `cd backend; pnpm.cmd test`

- [ ] **Step 10: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: add Discord website account flow"
  ```

---

### Task 10: Add Production Gates, Backup Checks, and Deployment Runbook

**Files:**
- Create: `backend/scripts/check-production-contract.mjs`
- Create: `backend/scripts/check-empty-legacy-tables.mjs`
- Create: `backend/scripts/smoke-auth-flow.mjs`
- Create: `backend/docs/deployment-runbook.md`
- Create: `backend/docs/rollback-runbook.md`
- Create: `backend/tests/security-boundaries.test.ts`
- Modify: `backend/package.json`
- Modify: `README.md`

**Interfaces:**
- Produces: redacted preflight and smoke-test reports with pass/fail gates only.
- Consumes: test-only credentials from interactive environment entry or approved CI secrets; scripts never print them.

- [ ] **Step 1: Write failing security-boundary tests**

  Cover exact production origin, HTTP rejection, userinfo, alternate ports, suffix-confusion hosts, cross-origin redirects, CORS, cookie flags, body limits, unknown JSON fields, no-store caching, secret redaction, and startup failure for missing secrets.

- [ ] **Step 2: Verify RED, then implement remaining boundary configuration**

  Run: `cd backend; pnpm.cmd test -- tests/security-boundaries.test.ts`

  Expected initial result: FAIL for any boundary not yet wired through `buildApp`; implement only the missing configuration and rerun to PASS.

- [ ] **Step 3: Implement production contract checks**

  The unauthenticated checker validates DNS/TLS, `/healthz`, content types, security headers, exact expected unauthenticated status codes, response size, and redirect rejection. It creates no accounts and submits no passwords.

- [ ] **Step 4: Write the backup/deployment runbook**

  Require:

  - an IONOS export stored outside the repository;
  - a restore drill into a disposable MariaDB instance;
  - a repeated zero-row check on the four observed legacy tables;
  - DNS/TLS and secret-store setup;
  - least-privilege database grants;
  - migration execution and rollback boundary;
  - monitoring and alert verification; and
  - an explicit stop if IONOS database connectivity from the Fastify VPS is unavailable over TLS.

- [ ] **Step 5: Write the rollback runbook**

  Forbid restoring an old snapshot over new accounts. Roll back application and routing independently while preserving forward-created records and keeping compatibility endpoints available during launcher adoption.

- [ ] **Step 6: Run the complete local verification suite**

  Run: `cd backend; pnpm.cmd lint`

  Run: `cd backend; pnpm.cmd build`

  Run: `cd backend; pnpm.cmd test`

  Run: `cd backend; pnpm.cmd test:integration`

  Run: `git diff --check`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend README.md
  git commit -m "docs: add account API production gates"
  ```

## Backend Completion Gate

The backend may be called integration-ready only when Tasks 1-10 pass locally and in CI. It may be called production-ready only after:

1. the IONOS backup has been restored successfully into a disposable database;
2. the intended Fastify VPS reaches IONOS MariaDB over verified TLS without exposing the database publicly;
3. production DNS, TLS, mail, secrets, least-privilege grants, monitoring, and rate limits pass preflight;
4. disposable registration, verification, website session, launcher rotation, recovery, revocation, and ticket tests pass; and
5. the website and launcher integration plans are completed before the legacy portal redirect is enabled.

## Dependent Plans

After this backend contract is integration-ready:

- write the website integration plan against the actual supplied website source, preserving its current design and live content;
- in that website plan, add distinct `Continue with Discord` and `Join our Discord` controls, retain the approved official invite destination, and prove only the OAuth control changes authentication state;
- write the launcher integration plan to replace the fixed legacy origin and update the signed manifest ticket endpoint; and
- write the production cutover plan covering signed launcher release, two-client validation, reversible legacy redirect, monitoring, and rollback.
