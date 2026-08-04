# Task 4 Report - Registration and Email Verification

## Scope

Implemented only:

- `POST /auth/register`
- `POST /auth/verification/resend`
- `POST /auth/verification/consume`

Website sessions, launcher authentication, recovery, Discord, and game-ticket behavior were not added.

## RED evidence

All RED runs used official Node `v22.23.2`.

- Focused route/service RED: `tests/registration.test.ts` and `tests/verification.test.ts` ran as 2 failing files / 16 failing tests. The expected failure was that all three Task 4 routes returned `404` before route wiring existed.
- Repository/schema RED: the focused integration run failed because `src/repositories/registration.ts` and migration `003_account_registration.sql` did not exist yet.
- Full-suite regression RED after the additive terms schema: two SkyMP bridge schema fixtures failed because they had not supplied the newly required terms fields. The fixture was updated without changing bridge production behavior.
- Review-fix RED: the production bootstrap route test failed with a generic startup error because no account dependencies were composed; proxy attribution kept the trusted proxy address instead of the forwarded client; six unsafe configuration cases were accepted; and the new account-security/outbox suites failed because their production modules did not exist.
- Review-fix round 2 RED used a real disposable MariaDB: resend-before-dispatch produced a second send from the superseded row, an expired verification still dispatched, and the repository had no delivery-boundary operation for a claimed-row/replacement race.
- Review-fix round 3 RED used a real version-4 to version-5 MariaDB migration: a legacy pending row with lease metadata incorrectly became retryable `leased`, retaining its owner and expiry even though version 4 could not prove whether SMTP had already accepted the message.

## GREEN implementation

- Exact JSON-only TypeBox bodies reject unsupported fields, unsupported media types, and route-specific oversized bodies.
- Registration normalizes email and character identity, enforces the configured Seven Edicts version, validates and hashes the password through the startup-bound password service, and fails closed through the existing k-anonymity breach checker with an injected client.
- Duplicate normalized email and character identities share `identity_unavailable`.
- Verification tokens use 32 random bytes. A dedicated key derived from `TOKEN_PEPPER` produces domain-separated HMAC-SHA-256 digests for issue, resend, and consume; raw SHA-256 does not match stored values.
- Registration and resend atomically persist the account/token mutation and an AES-256-GCM encrypted mail payload in `email_outbox`. No SMTP or other network operation runs inside a database transaction.
- The bounded single-flight dispatcher claims one ready row with an expiring lease, sends after commit with a stable Message-ID/idempotency key, marks success, retries with bounded exponential delay and sanitized error codes, recovers expired leases, and dead-letters after ten attempts. Shutdown cancels future ticks, awaits active delivery, and closes the SMTP pool.
- Dispatch is verification-aware under account-first locks. `pending -> leased` remains cancelable; `leased -> sending` rechecks that the linked verification is unconsumed, unexpired, the account is unverified, and it is the account's sole current token before crossing the send boundary. Active unexpired `sending` or delivery-`uncertain` rows temporarily make resend ineligible, while superseded or expired rows become terminal `canceled`. SMTP or sent-state-finalization ambiguity never returns a possibly delivered message to the retry queue.
- Resend locks the unverified account, invalidates prior unconsumed tokens, inserts the replacement digest, and enqueues its encrypted mail in the same transaction. Eligible, missing, malformed, verified, enqueue-failure, and eventual delivery states retain the same generic accepted response.
- Consume uses account-first lock ordering, then atomically consumes one current unexpired digest and sets `email_verified_at`. Replacement, expiry, malformed input, reuse, and concurrent losing calls share `verification_token_invalid`.
- Route-specific protection receives only HMAC-SHA-256 buckets. Registration atomically consumes independent source, normalized-email, and normalized-character buckets in Redis, so varying one identity cannot evade the other. Limiter unavailability fails closed.
- Migration `003_account_registration.sql` adds required `terms_version` and `terms_accepted_at` fields without rewriting prior migration checksums.
- Migration `004_email_outbox.sql` adds the durable delivery queue with encrypted payload fields, dedupe uniqueness, dispatch ordering, leases, bounded attempts, and recovery state.
- Migration `005_verification_outbox_eligibility.sql` adds explicit leased, sending, uncertain, and canceled delivery states without changing prior migration checksums. It quarantines every version-004 pending row carrying either lease marker as terminal `uncertain`, clears both lease fields, and records the sanitized `delivery_uncertain` marker because version 4 could not distinguish pre-SMTP from post-SMTP claims. Only rows with both legacy lease fields null remain retryable.
- Production bootstrap now constructs the MySQL registration/outbox repositories, bounded Nodemailer SMTP adapter, bounded injected fetch breach-range client, derived account keys, Redis limiter, configured Seven Edicts version, and validated trusted-proxy CIDRs. All three routes are present in a synthetic bootstrap test without production contact.

## Verification evidence

The database runs were against a disposable localhost MariaDB `11.4.12` extracted from MariaDB's official Windows archive. Its ZIP SHA-256 matched the published checksum. No production mail, breach, API, or database service was contacted.

- Focused review-fix suite: 7 files passed, 46 tests passed.
- Focused version-4 migration/outbox suite: 1 file passed, 6 tests passed, including advancing beyond a legacy lease expiry without SMTP delivery and successful delivery of a genuinely unleased pending row.
- Schema/repository integration: 4 files passed, 30 tests passed, including version-4 ambiguous-lease quarantine, atomic outbox commit/rollback, expired-lease recovery, superseded/expired delivery cancellation, claimed-row replacement serialization, sent-finalization ambiguity, and concurrent single-use consumption.
- Complete backend suite: 22 files passed, 323 tests passed (`--maxWorkers=1` avoids unrelated Argon2 contention against Vitest's five-second per-test timeout).
- TypeScript build: `tsc -p tsconfig.json` exited 0 under official Node 22.23.2.
- Final `git diff --check`: passed after the full suite and build.

## Security self-review

- Routes contain no SQL.
- Public responses and default request logs do not include request bodies, passwords, hashes, raw tokens, repository rows, or dependency exception details.
- Resend behavior does not disclose account existence, verification state, mail success, or repository availability.
- Raw verification tokens exist only long enough to construct the fixed mail link; digests and password buffers are cleared where owned after use.
- Outbox persistence contains no plaintext recipient or raw token. Payload authentication failure and SMTP exceptions cross boundaries only as fixed error codes.
- Resend derives the destination only from the stored email display under the account lock; caller-supplied casing cannot override the delivery target.
- A resend before dispatch cancels the old mail atomically and sends only the replacement link. Expired verification mail is terminal without SMTP contact. A concurrent replacement cannot invalidate a token after its mail has crossed the irreversible `sending` boundary.
- If SMTP accepts a message but database finalization fails, the row remains `sending`; if SMTP outcome is ambiguous, it becomes `uncertain`. In both cases the live token remains current until delivery is finalized or token expiry makes replacement safe.
- Production startup fails closed when the token pepper, SMTP sender, Seven Edicts version, or trusted proxy CIDRs are missing or unsafe. Blanket proxy trust is rejected, and forwarded-address spoofing tests cover trusted and untrusted peers plus leftmost-header injection.
- Production account routes retain dependency seams for tests; all verification uses synthetic clients and no production SMTP, breach, Redis, API, or database service was contacted.
