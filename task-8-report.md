# Task 8 Report - Single-Use Game Tickets

## Scope

Implemented only the unified-account game-ticket boundary:

- `POST /auth/game-ticket`, authenticated exclusively by the launcher access bearer credential.
- Opaque 256-bit, base64url game tickets with a maximum lifetime of 60 seconds.
- Exact, environment-pinned SkyMP audience values (`skymp:<environment>:veloria-one`).
- Transactional ticket issuance, one-time consumption, account-readiness checks, authentication-revision invalidation, and redacted audit events.
- Additive migration `011_game_ticket_auth_version.sql` for the authentication revision captured by each ticket.
- Additive migration `012_game_ticket_whitelist_state.sql` for constrained approval state and the non-unique access-digest lookup index.
- Production dependency composition and purpose-separated key derivation.

No Task 9, Discord integration, deployment, production database, production API, Redis, mail service, website, launcher endpoint, or game server was contacted.

## Security properties

- The route accepts exactly one bounded `Bearer` launcher access token, rejects cookies and other schemes, and has an exact bodyless contract. JSON values, secret objects, malformed JSON, explicit zero-length or chunked framing, oversized bodies, and unsupported media types are rejected with fixed non-reflective responses before ticket issuance. It never sets a cookie and returns `Cache-Control: no-store` plus `Pragma: no-cache`.
- Raw launcher access credentials and game tickets never cross the service/repository boundary. Purpose-separated HMAC-SHA-256 digests are stored and queried instead.
- Ticket creation uses exactly 32 random bytes and returns only `{ ticket, expiresIn }`. Invalid random-provider output and repeated credential output fail closed.
- Issuance requires exactly one matching live launcher session. Populated legacy databases may contain duplicate access digests, so ambiguous matches fail closed without a migration-breaking uniqueness constraint.
- Issuance locks the launcher session and account, then verifies expiry, revocation/use state, active account state, verified email, `game_ready = 1`, `whitelist_state = 'approved'`, and matching authentication revision.
- Consumption requires the exact configured audience, an unexpired and unconsumed ticket, both current game readiness and current explicit whitelist approval, and the same current authentication revision. The conditional update allows exactly one concurrent success.
- Migration 012 preserves v1's established launcher meaning by backfilling `game_ready = 1` accounts to `approved`; every other populated account remains fail-closed `pending`. The allowed states are exactly `approved`, `pending`, and `denied`.
- The duplicate-aware launcher-access lookup is supported by a non-unique digest index. Legacy duplicate rows remain valid schema state and still fail issuance closed as ambiguous.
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
- Fix round 1 schema tests failed with no migration version 12, whitelist column, or access-digest index. The populated upgrade test also failed when querying the missing explicit state.
- Fix round 1 real MariaDB tests proved that pending and denied accounts with `game_ready = 1` could issue and that changing an issued account to pending did not invalidate consumption.
- Fix round 1 route tests proved that empty objects, secret objects, chunked bodies, oversized bodies, unsupported media types, and oversized Authorization values were accepted or misclassified before the strict route contract.
- Fix round 1 follow-up review reproduced a remaining explicit `Content-Length: 0` bypass; it issued a ticket before the framing-presence gate was added.

GREEN coverage includes route authorization and exact bodyless response contracts, digest-only boundaries, exact audience pinning, bounded lifetime, divergent readiness/whitelist states before and after issue, authentication-revision checks, atomic issuance/audit behavior, one-time and concurrent consumption, expired/wrong-audience rejection, redacted audit validation, populated legacy migration compatibility, constrained whitelist values, the non-unique access-digest index, and ambiguous legacy access-digest rejection.

## Independent review

- Two Important findings were reproduced and corrected: exact audience approval and populated-database compatibility for legacy duplicate access digests.
- Fix round 1 corrected three further Important findings: explicit whitelist state, the missing non-unique access-digest index, and strict bodyless route schemas/parser handling.
- Fix round 1 follow-up corrected the remaining zero-length framing bypass; final review found no remaining Critical or Important issues.
- A reported Minor audit-category mismatch was not applicable: migration 008 already expands the database category constraint to include `email_changed`.

## Final verification

- Runtime: official Node.js `v22.23.2`; archive SHA-256 matched the official release checksum (`0d0f5e39f9f3d9587bc19f73eab3c2c9c4903fd02d6dbf9c853dd81b3d95fad4`).
- Fix round 1 focused Task 8/schema/repository suite: **5 files, 70 tests passed**.
- Complete backend suite with real MariaDB after fix round 1: **35 files, 474 tests passed**.
- Real database: MariaDB `11.4.12`, localhost-only disposable instance.
- MariaDB archive SHA-256 matched the published checksum (`4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9`).
- TypeScript project build: passed.
- `git diff --check`: passed.
- The repository's ESLint 10 installation has no `eslint.config.*`, so a lint run is unavailable due to pre-existing project tooling rather than a Task 8 code failure.
- The pre-existing untracked root `node_modules/` directory was preserved and excluded from the commit.

The disposable MariaDB server was shut down after verification. All implementation and verification remained local.
