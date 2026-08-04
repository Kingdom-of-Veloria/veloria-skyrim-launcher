# Task 7: Secure Account Recovery

## Scope delivered

- Added `POST /auth/password/request` with a generic response that does not reveal account existence.
- Added `POST /auth/password/reset` with current, expiring, single-use HMAC token validation.
- Added authenticated `POST /auth/account/email/request` and `POST /auth/account/email/verify` flows.
- Added migration `008_account_recovery.sql` for password-change state, protected pending email changes, transactional recovery mail, and recovery audit categories.
- Added migration `009_password_recovery_requests.sql` for a privacy-safe durable recovery-request queue.
- Added migration `010_password_recovery_queue_bounds.sql` for request expiry, dispatch indexing, and a singleton database admission guard.
- Integrated password-reset and email-change delivery with the existing encrypted transactional outbox lifecycle.
- Broadened the web-session cookie path from `/auth/web` to the approved `/auth` scope so authenticated account routes can receive and clear it.

## Security properties

- Reset requests remain enumeration-resistant: normalized identities are purpose-encrypted with AES-GCM, enqueued without an account lookup, and handled later by a bounded leased worker. Known, unknown, disabled, and unverified identities all take the same enqueue path.
- Queue processing is idempotent across transaction uncertainty, uses sanitized bounded retry, and deletes at most 100 terminal rows per tick after a seven-day retention period.
- Production admission is bounded twice: one atomic Redis global budget and an authoritative transactional MariaDB queue-capacity guard. Either dependency fails closed with a generic retryable response.
- Database admission locks and validates the complete singleton guard state, requiring exactly one `id = 1` row. Missing, corrupt, or extra guard rows fail as sanitized repository unavailability before insertion.
- Pending and leased work has a durable expiry; bounded cleanup terminalizes expired work, completion rechecks expiry under lock, and expired requests cannot create reset or mail rows.
- Live claims only select unexpired work with `SKIP LOCKED`; bounded expiry terminalization is a separate best-effort operation that skips locked stale rows. Expired rows are excluded from authoritative capacity.
- Each worker tick claims a bounded batch and processes it with conservative configured concurrency. Retention cleanup is best-effort after dispatch and cannot starve live claims.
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
- Fix round 2 showed enqueue, encryption, and random-provider failures were swallowed as success; injected failures now return the same sanitized 503 for normalized known and unknown identities.
- Fix round 2 showed no global admission circuit breaker, no authoritative queue cap, no request expiry, and one-at-a-time five-second draining before migration 010 and bounded batching were added.
- Fix round 3 showed an absent guard row allowed admission, expired rows consumed capacity, and expiry updates in the claim transaction let one locked stale row block unrelated live work.

GREEN coverage includes route contracts, four-state enqueue-path equivalence, sanitized failure equivalence, atomic global admission, encrypted queue storage, concurrent authoritative capacity, durable pending/leased expiry, exclusive leases, bounded batch/concurrency draining, cleanup-failure dispatch, retry and commit-uncertainty safety, retention cleanup, token expiry and single use, breach-check failure, atomic reset revocation, same-session recent-password enforcement, ciphertext-at-rest assertions, mail-purpose templates, duplicate email races, migration compatibility, and real MariaDB reset-issuance/dispatch races against email completion.

## Final verification

- Runtime: official Node.js `v22.23.1` (archive SHA-256 verified against Node.js release checksums).
- Fix round 2 focused unit/config/bootstrap suite: **5 files, 48 tests passed** before final added global-limit regression coverage.
- Fix round 2 real MariaDB recovery and schema suite: **2 files, 20 tests passed**.
- Fix round 3 focused recovery, worker, schema, and real MariaDB suite: **4 files, 37 tests passed**.
- Fix round 3 guard mutation check: weakening exact validation to non-empty reproduced a real MariaDB failure; strict validation restored and passed.
- Real MariaDB recovery/race file after fix round 3: **14 tests passed**.
- Full backend suite after fix round 3: **31 files, 420 tests passed**.
- Real database: MariaDB `11.4.12`, localhost-only disposable instance.
- MariaDB archive SHA-256: `4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9`.
- TypeScript project build: passed.
- `git diff --check`: passed.
- The repository's `npm run lint` remains unavailable because no ESLint flat configuration file is present; this is pre-existing project configuration, not a code failure.
- Review fix rounds 1 through 3: findings reproduced, corrected, and covered by regression tests.
- No production services, accounts, or contact points were used.

The disposable MariaDB server, archive, binaries, and data directory were removed after verification.
