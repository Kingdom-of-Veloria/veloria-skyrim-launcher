# Task 7: Secure Account Recovery

## Scope delivered

- Added `POST /auth/password/request` with a generic response that does not reveal account existence.
- Added `POST /auth/password/reset` with current, expiring, single-use HMAC token validation.
- Added authenticated `POST /auth/account/email/request` and `POST /auth/account/email/verify` flows.
- Added migration `008_account_recovery.sql` for password-change state, protected pending email changes, transactional recovery mail, and recovery audit categories.
- Added migration `009_password_recovery_requests.sql` for a privacy-safe durable recovery-request queue.
- Integrated password-reset and email-change delivery with the existing encrypted transactional outbox lifecycle.
- Broadened the web-session cookie path from `/auth/web` to the approved `/auth` scope so authenticated account routes can receive and clear it.

## Security properties

- Reset requests remain enumeration-resistant: normalized identities are purpose-encrypted with AES-GCM, enqueued without an account lookup, and handled later by a bounded leased worker. Known, unknown, disabled, and unverified identities all take the same enqueue path.
- Queue processing is idempotent across transaction uncertainty, uses sanitized bounded retry, and deletes at most 100 terminal rows per tick after a seven-day retention period.
- Reset tokens use purpose-separated HMAC digests; the queue stores no plaintext identity, password, or token.
- Pending replacement email addresses are encrypted with AES-GCM and separately indexed by a keyed digest.
- Reset completion atomically changes the password, advances account and authorization versions, revokes every web and launcher session, consumes competing reset tokens, and emits a redacted audit event.
- Email changes require an authenticated, verified, current session plus a password confirmation from that same session within 30 minutes.
- Email completion uses database uniqueness as the final collision authority, invalidates competing email and password-reset requests, cancels pending or leased reset mail, advances authorization state, revokes all sessions, and emits a redacted audit event. Sending or uncertain reset mail remains terminal, but its token is consumed and unusable.
- Irreversible or uncertain outbox states fail closed; production bootstrap also fails closed when recovery dependencies are absent.
- Password breach checking remains fail closed through the existing shared password policy.
- Route bodies are strict, bounded JSON with stable errors, no-store responses, and origin/CSRF enforcement on authenticated email-change routes.
- Repository modules retain all SQL; routes and services do not issue SQL directly.

## TDD evidence

RED checkpoints observed before implementation or correction:

- All four new routes returned 404.
- The web-session cookie was scoped to `/auth/web`, excluding the new account routes.
- Recovery outbox dispatch lacked a mail purpose and reset/email-change messages used the verification template.
- A stale password confirmation incorrectly allowed a real MariaDB email change.
- The original audit-category constraint rejected the new email-change audit event.
- The registration-compatible nullable outbox account reference exposed a pending-head query issue.
- Fix round 1 reproduced a usable old-address reset token after successful email change.
- Fix round 1 showed password requests performed synchronous account eligibility and token/outbox work, producing structurally different known and unknown paths.
- Real MariaDB RED runs showed the absent durable queue table and migration ledger entry before migration 009 was added.

GREEN coverage includes route contracts, four-state enqueue-path equivalence, encrypted queue storage, exclusive leases, retry and commit-uncertainty safety, retention cleanup, token expiry and single use, breach-check failure, atomic reset revocation, same-session recent-password enforcement, ciphertext-at-rest assertions, mail-purpose templates, duplicate email races, migration compatibility, and real MariaDB reset-issuance/dispatch races against email completion.

## Final verification

- Runtime: official Node.js `v22.23.2`.
- Focused recovery and MariaDB suite: **7 files, 42 tests passed**.
- Real MariaDB recovery/race file: **8 tests passed in three consecutive runs**.
- Full backend suite: **30 files, 396 tests passed**.
- Real database: MariaDB `11.4.12`, localhost-only disposable instance.
- MariaDB archive SHA-256: `4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9`.
- TypeScript project build: passed.
- `git diff --check`: passed.
- Review fix round 1: both Important findings reproduced, corrected, and covered by regression tests.
- No production services, accounts, or contact points were used.

The disposable MariaDB server, archive, binaries, and data directory were removed after verification.
