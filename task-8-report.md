# Task 8 Report - Single-Use Game Tickets

## Scope

Implemented only the unified-account game-ticket boundary:

- `POST /auth/game-ticket`, authenticated exclusively by the launcher access bearer credential.
- Opaque 256-bit, base64url game tickets with a maximum lifetime of 60 seconds.
- Exact, environment-pinned SkyMP audience values (`skymp:<environment>:veloria-one`).
- Transactional ticket issuance, one-time consumption, account-readiness checks, authentication-revision invalidation, and redacted audit events.
- Additive migration `011_game_ticket_auth_version.sql` for the authentication revision captured by each ticket.
- Production dependency composition and purpose-separated key derivation.

No Task 9, Discord integration, deployment, production database, production API, Redis, mail service, website, launcher endpoint, or game server was contacted.

## Security properties

- The route accepts exactly one `Bearer` launcher access token, rejects cookies and other schemes, has no request body, never sets a cookie, and returns `Cache-Control: no-store` plus `Pragma: no-cache`.
- Raw launcher access credentials and game tickets never cross the service/repository boundary. Purpose-separated HMAC-SHA-256 digests are stored and queried instead.
- Ticket creation uses exactly 32 random bytes and returns only `{ ticket, expiresIn }`. Invalid random-provider output and repeated credential output fail closed.
- Issuance requires exactly one matching live launcher session. Populated legacy databases may contain duplicate access digests, so ambiguous matches fail closed without a migration-breaking uniqueness constraint.
- Issuance locks the launcher session and account, then verifies expiry, revocation/use state, active account state, verified email, game readiness, and matching authentication revision.
- Consumption requires the exact configured audience, an unexpired and unconsumed ticket, a currently ready account, and the same current authentication revision. The conditional update allows exactly one concurrent success.
- Ticket persistence and the corresponding allowlisted audit event occur in the same transaction. Audit construction accepts only explicit scalar fields; network sources are purpose-HMAC-reduced and no credential or ticket is logged.
- Password reset, email change, administrative authorization changes, account disabling, and other authentication-revision advances invalidate previously issued tickets at consumption time.
- SQL remains confined to the repository layer, and production startup fails closed when the game-ticket dependency set is incomplete or misconfigured.

## TDD evidence

RED checkpoints observed before implementation or correction:

- The audit and game-ticket service suites failed because both modules were absent.
- Account-key, configuration, and bootstrap tests failed before purpose-separated keys and production composition existed.
- Real MariaDB schema tests failed with no migration-ledger version 11 and no `game_tickets.auth_version` column before migration 011 was restored.
- A real MariaDB repository test accepted a ticket lifetime just over 60 seconds before the repository added its independent lifetime bound.
- Independent review regression tests proved that a well-formed but unapproved audience was accepted, ambiguous duplicate legacy access digests issued a ticket, and a uniqueness constraint prevented a valid populated version-10 database from upgrading.
- The final strict TypeScript build exposed an insufficiently explicit empty-row guard after ambiguous-session handling; the guard now checks both exact cardinality and row presence.

GREEN coverage includes route authorization and response contracts, digest-only boundaries, exact audience pinning, bounded lifetime, readiness and authentication-revision checks, atomic issuance/audit behavior, one-time and concurrent consumption, expired/wrong-audience rejection, redacted audit validation, legacy migration compatibility, and ambiguous legacy access-digest rejection.

## Independent review

- Two Important findings were reproduced and corrected: exact audience approval and populated-database compatibility for legacy duplicate access digests.
- Follow-up review found no remaining Critical or Important issues.
- A reported Minor audit-category mismatch was not applicable: migration 008 already expands the database category constraint to include `email_changed`.

## Final verification

- Runtime: official Node.js `v22.23.2`; archive SHA-256 matched the official release checksum (`0d0f5e39f9f3d9587bc19f73eab3c2c9c4903fd02d6dbf9c853dd81b3d95fad4`).
- Focused security/configuration/bootstrap suite: **6 files, 71 tests passed**.
- Real MariaDB Task 8/schema/repository suite: **3 files, 37 tests passed**.
- Complete backend suite with real MariaDB: **35 files, 462 tests passed**.
- Real database: MariaDB `11.4.12`, localhost-only disposable instance.
- MariaDB archive SHA-256 matched the published checksum (`4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9`).
- TypeScript project build: passed.
- `git diff --check`: passed.
- The repository's ESLint 10 installation has no `eslint.config.*`, so a lint run is unavailable due to pre-existing project tooling rather than a Task 8 code failure.
- The pre-existing untracked root `node_modules/` directory was preserved and excluded from the commit.

The disposable MariaDB server was shut down after verification. All implementation and verification remained local.
