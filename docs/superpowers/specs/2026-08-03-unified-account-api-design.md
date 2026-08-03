# Unified Website and Launcher Account API Design

## Status

Approved for implementation planning on 2026-08-03.

## Objective

Make `https://api.kingdomsofveloria.com` the single authoritative authentication and game-service backend for the Kingdoms of Veloria website and Tauri launcher. The new website at `https://kingdomsofveloria.com/signin` becomes the official player portal. The legacy `https://account.kingdomsofveloria.com` portal is redirected only after the replacement passes production validation.

The IONOS MariaDB database is currently empty: its `accounts`, `account_sessions`, `characters`, and `game_tickets` tables each contain zero records. No player migration or destructive database operation is required. A backup is still mandatory before schema changes. If records appear before deployment, rollout stops until a separately reviewed migration preserves them.

## Scope

This milestone includes:

- email-and-password registration;
- login using either email or character name;
- mandatory email verification;
- secure browser sessions;
- launcher access and rotating refresh credentials;
- password recovery and session revocation;
- single-use game tickets;
- security audit events, abuse controls, and rollout monitoring;
- website and launcher integration with the shared API; and
- a final redirect from the legacy account portal to the new sign-in page.

Website Discord OAuth sign-up/sign-in, explicit Discord linking, and joining the official Discord server are included. Discord authentication in the Tauri launcher remains outside this milestone: Discord-created accounts choose a character name and launcher password before completion, then use the launcher's normal email-or-character-name login. Inventories, guild management, trading, forum authorization, production SkyMP asset distribution, and character selection beyond the registered primary character remain separate milestones.

The website exposes two distinct Discord controls. `Continue with Discord` starts website OAuth and may create or authenticate an account. `Join our Discord` opens the approved official server invite without changing website authentication state. Neither control may be mislabeled or silently perform the other's action.

## Architecture

The system has four bounded components:

1. `kingdomsofveloria.com` hosts the public website and account interface.
2. `api.kingdomsofveloria.com` owns registration, authentication, session rotation, account state, and game-ticket issuance.
3. The IONOS MariaDB database is the sole account data store.
4. The Tauri launcher calls only the fixed HTTPS API origin and stores only its rotating refresh credential in Windows Credential Manager.

The website never connects directly to MariaDB. The launcher never receives database credentials, web cookies, password hashes, or unrestricted account records. Both clients consume explicit API contracts so validation and authorization rules cannot drift between them.

The API must run behind TLS, reject cleartext requests, use a narrowly scoped database user, and load database, email, hashing, and signing secrets from the production secret store. Secrets must not be committed, placed in frontend bundles, included in screenshots, pasted into chat, or logged.

## Identity Normalization

Registration stores the player's display values and separate normalized lookup values.

Email normalization:

- trims surrounding whitespace;
- applies Unicode normalization before validation;
- lowercases the domain and applies IDNA processing;
- applies the product rule that email lookup is case-insensitive;
- rejects malformed, oversized, disposable-policy-blocked, or control-character input; and
- stores the normalized result in a unique indexed column.

Character-name normalization:

- applies Unicode NFKC normalization and Unicode case folding in the API;
- collapses repeated internal whitespace and trims edges;
- permits letters, numbers, single spaces, apostrophes, and hyphens;
- rejects control characters, bidi controls, invisible formatting characters, visually empty values, reserved staff/system names, and names outside the configured length limit;
- performs a confusable-name policy check to reduce impersonation; and
- stores the normalized result using a binary-collated unique index so MariaDB cannot reinterpret the API's normalized key.

Login accepts a single `identity` field. The API normalizes it as an email when it has a valid email form; otherwise it normalizes it as a character name. It queries the matching indexed normalized column. Unknown identities and incorrect passwords return the same response and comparable work factor to resist account enumeration.

## Database Schema

### `accounts`

- `id`: UUID primary key.
- `email`: display email.
- `email_normalized`: unique indexed lookup value.
- `character_name`: display character name.
- `character_name_normalized`: unique binary-collated indexed lookup value.

For the v1 release, one account represents exactly one playable character. The account's `BINARY(16)` `id` is therefore also the authoritative character identity used by game tickets and the SkyMP bridge. The empty legacy `characters` table is not migrated, dropped, or used by v1. Supporting multiple characters per account requires a separate approved schema and migration design.
- `password_hash`: versioned Argon2id or approved bcrypt hash; plaintext and reversible passwords are forbidden.
- `role`: constrained account role with least-privilege default.
- `whitelist_state`: constrained pending, approved, or denied state.
- `email_verified_at`: nullable verification time.
- `disabled_at`: nullable administrative disable time.
- `terms_version` and `terms_accepted_at`: accepted Seven Edicts version and time.
- `created_at`, `updated_at`, and `password_changed_at`: UTC timestamps.

No client can assign its own role, whitelist state, verification time, or administrative fields.

### `email_verifications`

- account ID;
- hash of a cryptographically random single-use token;
- expiration, consumed, and creation times; and
- resend/attempt metadata needed for abuse limits.

Only the token hash is stored. Issuing a replacement invalidates prior unconsumed verification tokens for that account.

### `password_resets`

- account ID;
- hash of a cryptographically random single-use token;
- 30-minute expiration;
- consumed and creation times; and
- request metadata reduced to the minimum required for abuse investigation.

### `web_sessions`

- opaque session ID hash;
- account ID;
- creation, last-used, expiration, and revocation times; and
- bounded device metadata that contains no raw credentials.

### `refresh_sessions`

- hash of the launcher refresh credential;
- account ID;
- opaque session ID and rotation-family ID;
- creation, last-used, expiration, and revocation times; and
- replacement linkage used to detect replay.

Refresh credentials are never stored in plaintext. A replayed replaced credential revokes its entire rotation family.

### `game_tickets`

- hash of a random single-use ticket;
- account ID;
- issuance and 60-second expiration times;
- consumed timestamp; and
- the minimum approved server/audience binding required by the SkyMP handoff.

### `auth_audit`

- event ID, category, result, account ID when known, request correlation ID, and UTC time;
- privacy-reduced source and client metadata; and
- no passwords, password hashes, session cookies, access tokens, refresh credentials, game tickets, reset tokens, verification tokens, database credentials, or request bodies containing them.

Retention and access are restricted by an explicit operational policy.

### `external_identities` and `oauth_states`

`external_identities` stores a unique Discord user ID, its owning Veloria account ID, creation/update times, and only the minimum display metadata required by the website. Discord access and refresh tokens are not retained after the identity and optional server join are completed.

`oauth_states` stores only a hash of a cryptographically random, single-use state value, the requested intent (`signup`, `signin`, or `link`), an optional authenticated account binding for linking, the post-authentication return path allow-list key, and a short expiration. State is consumed atomically before account or identity mutation.

## Password Policy

New passwords must contain at least 12 characters and remain within a strict maximum byte length to prevent resource-exhaustion attacks. The system does not impose composition rules that encourage predictable substitutions.

Before hashing, registration and password reset check the password against a maintained common-password denylist and a breached-password service using k-anonymity. Only the hash prefix required by the range protocol may leave the API; the password and complete password hash never do. The check has a short timeout and fails closed with a retryable service-unavailable response when neither the remote range service nor an approved current local dataset can complete the check.

Password hashing uses a maintained library, a versioned encoded hash format, and production-tuned Argon2id parameters that meet the deployment's reviewed memory and latency budget. Existing valid hashes can be upgraded after successful authentication when policy parameters change.

## API Contracts

All endpoints accept and return JSON except browser redirects and email links. Request bodies have strict content-type, field, and byte limits. Unsupported fields are rejected. Errors use stable public codes and safe messages; internal exceptions are correlated in server logs without revealing secrets.

### Registration

`POST /auth/register`

Request:

```json
{
  "email": "player@example.com",
  "characterName": "Elara Snow",
  "password": "player-supplied password",
  "termsVersion": "published-policy-version"
}
```

Successful acceptance returns `202 Accepted` with a safe instruction to check email. Duplicate identity handling must not disclose another player's private account state. Validation errors that are safe and necessary for interactive registration use stable field codes. The endpoint rate-limits by privacy-reduced network source and normalized identity and never logs the password.

### Web login and logout

`POST /auth/web/login`

Request:

```json
{
  "identity": "email or character name",
  "password": "player-supplied password"
}
```

On success, the API creates an opaque web session and sets a host-only `HttpOnly`, `Secure`, `SameSite=Lax` cookie with a narrow path and bounded lifetime. Authentication state-changing requests require the site's approved origin and CSRF protection. Browser JavaScript never receives the session secret.

`POST /auth/web/logout` revokes the current web session and clears the cookie. Logout is idempotent.

Unverified users may establish a restricted web session only for verification resend, email correction, and logout. They cannot access player, guild, trading, forum-posting, whitelist, or game services.

### Launcher login

`POST /auth/launcher/login`

Request:

```json
{
  "identity": "email or character name",
  "password": "player-supplied password"
}
```

Success preserves the launcher's existing response contract:

```json
{
  "accessToken": "short-lived opaque credential",
  "expiresIn": 900,
  "refreshToken": "rotating opaque credential",
  "refreshExpiresIn": 2592000,
  "account": {
    "username": "Elara Snow",
    "role": "player",
    "whitelisted": false,
    "approvedCharacter": "Elara Snow"
  }
}
```

Access lifetime may be shorter but must not exceed 15 minutes. Refresh lifetime must not exceed 30 days. Login is denied for unverified or disabled accounts. Public errors do not distinguish unknown identity from incorrect password.

### Launcher refresh and logout

`POST /auth/launcher/refresh` accepts the current refresh credential and atomically replaces it. A successful response returns a new access token and refresh credential using the login lifetime limits. The prior refresh credential becomes unusable immediately.

`POST /auth/launcher/logout` revokes the current refresh session or family and is idempotent. The launcher also removes its Windows Credential Manager entry. Password reset and administrative disable revoke all web sessions and launcher refresh families for the account.

### Game ticket

`POST /auth/game-ticket` requires a valid short-lived launcher access token. The API verifies email status, disabled state, whitelist state, approved character state, and any required server readiness policy before issuing a ticket.

The returned ticket is random, single-use, audience-bound, and valid for no more than 60 seconds. The database stores only its hash. Consumption is atomic; reused, expired, malformed, wrong-audience, or revoked tickets fail closed.

### Discord website OAuth and server join

`GET /auth/discord/start` creates a short-lived single-use state record and redirects to Discord's authorization-code flow with the exact registered callback `https://api.kingdomsofveloria.com/auth/discord/callback`. The requested scopes are limited to `identify`, `email`, and `guilds.join`.

`GET /auth/discord/callback` validates and consumes state before exchanging the code server-side. The Discord client secret, bot token, authorization code, and access token never enter website JavaScript, browser storage, URLs after callback handling, logs, or the database. The API accepts identity data only from Discord's authenticated user endpoint.

A new Discord user enters a restricted completion session and must choose a unique character name, set a policy-compliant launcher password, accept the Seven Edicts, and satisfy email verification policy before the Veloria account becomes active. A matching email never silently links to an existing account. Existing accounts must authenticate with their current Veloria password and explicitly approve linking. A Discord user ID can belong to only one Veloria account.

After successful completion or linking, the API may add the Discord user to the configured Veloria server using Discord's `guilds.join` grant and a bot token held only in the production secret store. The bot must already be installed in that server with minimum required permissions. Server-join failure does not roll back or delete the Veloria account; the website shows a safe retry and the separate official invite link.

## Email Verification and Recovery

Verification and reset links point to the official website and carry only random single-use tokens. Tokens are stored hashed, expire, and are consumed atomically. Email content never includes passwords or launcher credentials.

Verification is required before launcher login, whitelist approval, game-ticket issuance, trading, guild creation, or forum posting. Resend endpoints use generic responses and rate limits.

Password recovery always returns a generic acceptance response. A valid reset requires a new policy-compliant password. Completion revokes every web session and launcher refresh family, consumes all outstanding reset tokens, updates `password_changed_at`, and records a safe audit event.

Changing an email requires recent password confirmation, verification of the new address, and collision checks. The prior verified email remains authoritative until the new address is verified.

## Client Security Boundaries

The production launcher trusts only exact HTTPS URLs on `api.kingdomsofveloria.com`. It rejects HTTP, userinfo, alternate ports, suffix-confusion hosts, redirects to another origin, oversized responses, malformed JSON, invalid lifetime values, and response fields outside its contract.

The password exists only for the duration of the login request and is neither stored nor rendered. The refresh credential is stored only in Windows Credential Manager and remains redacted from debug output. Access tokens stay in process memory for their short lifetime. Game tickets use the existing temporary file handoff, never command-line arguments, and are removed on the bounded cleanup schedule.

The website allows credentialed cross-origin requests only from the exact production website origin and explicitly approved development origins outside production. It sends a restrictive Content Security Policy, anti-framing policy, referrer policy, and no-sniff headers. API responses containing credentials use `Cache-Control: no-store`.

## Abuse Controls and Observability

Registration, login, resend, recovery, refresh, and ticket endpoints receive separate rate-limit policies. Limits combine privacy-reduced source signals, normalized identity keys, and session/account identifiers where safe. Locking controls must resist brute force without enabling trivial denial of service against a named player.

Operational metrics cover request outcomes, latency, mail delivery, refresh replay, ticket consumption, and dependency health without secret values or player-identifying labels. Alerts cover elevated authentication failure, breached-password dependency failure, database errors, refresh replay, ticket abuse, and unexpected origin rejection.

## Failure Behavior

The system fails closed. API unavailability, database errors, mail verification failure, invalid or expired credentials, disabled accounts, unverified email, malformed responses, refresh replay, invalid account state, and expired or reused game tickets never allow protected website actions or Play.

Public errors remain actionable but non-sensitive. Retryable infrastructure failures are distinguished from invalid credentials without revealing whether an identity exists. Database mutations that issue, rotate, revoke, or consume credentials use transactions and atomic conditional updates.

## Rollout

1. Export and securely retain a recoverable backup of the existing IONOS database. Verify that the four observed tables still contain zero records. If any record exists, stop and design a migration before schema changes.
2. Deploy the reviewed schema and API without changing public links or the launcher origin.
3. Configure DNS, TLS, production secrets, the least-privilege database account, mail delivery, rate limits, monitoring, and backups for `api.kingdomsofveloria.com`.
4. Validate registration, verification, web login/logout, launcher login/refresh/logout, password reset, revocation, and game tickets using dedicated test accounts.
5. Connect `kingdomsofveloria.com/signin` and account creation to the production API. Validate desktop and mobile behavior without using production staff credentials as test data.
6. Update the launcher's fixed trusted origin and signed manifest ticket endpoint from `account.kingdomsofveloria.com` to `api.kingdomsofveloria.com`. Publish the launcher through its signed mandatory-update channel.
7. Run a disposable two-client test covering login, refresh rotation, verification, ticket issuance, ticket consumption, ticket replay rejection, logout, and password-reset revocation.
8. Change legacy website navigation to the new account routes, then redirect `account.kingdomsofveloria.com` to `https://kingdomsofveloria.com/signin` while preserving only explicitly required API compatibility during the launcher update window.
9. Monitor authentication, mail, refresh, and ticket signals through the defined observation window. Retain the database backup and pre-switch DNS/application configuration until the rollback window closes.

The legacy portal is not deleted and DNS is not removed during the initial switch. A reversible redirect is used. Player records are never deleted as part of portal retirement.

## Rollback

Rollback restores the pre-switch website routing and API deployment while preserving all accounts created after launch. Database rollback must be forward-compatible or performed through an explicitly tested migration; restoring an old snapshot over new account data is forbidden.

If the launcher origin has already been distributed, the API compatibility endpoint remains available until the signed launcher update has reached the required adoption threshold. Authentication may be temporarily disabled rather than routed to an untrusted or inconsistent backend.

## Verification Plan

Automated tests must cover:

- email and character normalization, Unicode confusables, and unique collisions;
- password length, breached-password range checking, dependency timeout, and hash upgrade;
- generic unknown-identity and wrong-password behavior;
- verification, resend, expiration, and token reuse;
- web cookie flags, origin checks, CSRF, logout, and session expiration;
- launcher response limits, token redaction, refresh rotation, replay-family revocation, and Credential Manager replacement;
- password-reset revocation of every web and launcher session;
- role, whitelist, verification, disabled-account, and approved-character gates;
- game-ticket lifetime, atomic consumption, audience binding, replay, and cleanup;
- Discord state expiry/replay, exact callback, scope restriction, identity collision, explicit linking, completion gates, secret redaction, and server-join fallback;
- request size, malformed JSON, unexpected fields, redirect, and origin rejection;
- endpoint-specific rate limits and safe audit records; and
- backup restoration and routing rollback without account loss.

Production validation includes a database backup restore drill, mail-delivery confirmation, security-header inspection, disposable web and launcher accounts, and the two-client ticket test. Completion requires recorded evidence for every gate; a successful UI render alone is not sufficient.

## Success Criteria

- New players can register on the new website and verify their email.
- Verified players can sign in using either email or character name.
- Players can create or access a website account through Discord, explicitly link existing accounts, and join the official Discord server without exposing Discord secrets.
- The website and launcher use the same authoritative account record and authorization rules.
- The launcher securely rotates and stores refresh credentials and obtains a one-time 60-second game ticket.
- Password reset and administrative disable revoke all active sessions.
- The legacy portal redirects only after production validation and can be rolled back without losing accounts.
- No password, credential, ticket, private key, database secret, or sensitive request body appears in source, client bundles, logs, screenshots, or repository history.
