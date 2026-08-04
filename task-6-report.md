# Task 6 Report - Secure Launcher Sessions

## Scope

Implemented only:

- `POST /auth/launcher/login`
- `POST /auth/launcher/refresh`
- `POST /auth/launcher/logout`
- independent opaque launcher access and refresh credentials
- atomic refresh rotation, replay-family revocation, and idempotent logout
- production launcher-auth configuration and repository composition
- additive refresh-session authentication-revision migration
- the launcher's 900-second access-response validation

Recovery, game-ticket issuance, Discord, deployment, and later account tasks were not added. No production database, API, Redis, mail service, website, or launcher endpoint was contacted.

## RED evidence

All backend RED runs used checksum-verified official Node `v22.23.1`.

- The initial launcher suite had 12 expected failures because all three launcher routes and launcher composition were absent. Responses were `404`, unsafe lifetime configuration was accepted, and no credentials could be issued or rotated.
- A launcher-side regression test proved that `accessExpiresIn: 901` was incorrectly accepted because the Rust client allowed a 24-hour access lifetime. The client now enforces the same 900-second maximum as the backend.
- Two credential-generation regressions proved that short random output and identical access/refresh output were incorrectly issued. Both now fail closed before repository persistence.
- The first real MariaDB concurrency run exposed an outdated synthetic row revision in the test fixture. The fixture now uses the account's current authentication revision, while production continues to reject stale revisions.

## Implementation

- Launcher login reuses the shared email-or-character-name authentication boundary, including dummy verification for absent identities and generic rejection for wrong passwords, missing accounts, unverified accounts, locked accounts, and disabled accounts.
- Access and refresh credentials come from separate 32-byte random draws. Invalid-length or repeated generator output fails closed. Only purpose-bound HMAC-SHA-256 digests cross the repository boundary; raw launcher credentials never reach SQL.
- The response preserves the checked-in launcher's exact camelCase contract: `accessToken`, `accessExpiresIn`, `refreshToken`, `refreshExpiresIn`, and the safe `username`, `role`, `whitelisted`, and boolean `approvedCharacter` projection.
- Access lifetime is bounded to 900 seconds and refresh lifetime to 2,592,000 seconds in configuration, service construction, backend responses, and launcher response parsing.
- Migration `007_refresh_session_auth_version.sql` additively records the authentication revision on every refresh generation. Login issuance locks the account and compares the authenticated revision before insert. Rotation locks the account and refresh row in a consistent order, verifies active/verified/current-revision state, inserts the replacement, and marks the old row used/replaced in one transaction.
- Concurrent reuse allows exactly one rotation success. A transaction that observes an already replaced credential atomically revokes every generation in the family and returns only `authentication_failed`.
- Logout accepts the refresh credential in JSON, revokes its complete family by digest, is idempotent for repeat or unknown credentials, and does not reveal existence.
- Launcher routes use exact TypeBox bodies, reject additional fields, enforce byte body limits and JSON content type, return stable safe errors, set `Cache-Control: no-store`, and never set cookies or issue redirects. SQL remains confined to the session repository.
- Production startup derives independent access/refresh digest keys, requires both launcher lifetime settings, composes the MySQL repositories, and fails closed when account composition omits launcher authentication.

## Verification evidence

- Focused launcher/configuration/security suite: 6 files passed, 68 tests passed.
- Disposable MariaDB 11.4 integration suite: 4 files passed, 36 tests passed. This includes real row-lock concurrency, replay-family revocation, digest-only storage, stale authentication-revision rejection, migration upgrade checks, and idempotent logout.
- Complete backend suite with disposable MariaDB: 25 files passed, 374 tests passed.
- Launcher Rust contract: 4 tests passed, including the new 901-second rejection.
- TypeScript build: `tsc -p tsconfig.json` exited 0 under official Node `v22.23.1`.
- Rust formatting: `cargo fmt --check` exited 0.
- Diff validation: `git diff --check` exited 0.
- The disposable MariaDB ZIP matched published SHA-256 `4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9`. The localhost server was shut down and its database, binaries, archives, checksums, PID, and logs were removed after verification.
