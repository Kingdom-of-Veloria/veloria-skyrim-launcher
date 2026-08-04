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

## GREEN implementation

- Exact JSON-only TypeBox bodies reject unsupported fields, unsupported media types, and route-specific oversized bodies.
- Registration normalizes email and character identity, enforces the configured Seven Edicts version, validates and hashes the password through the startup-bound password service, and fails closed through the existing k-anonymity breach checker with an injected client.
- Duplicate normalized email and character identities share `identity_unavailable`.
- Verification tokens use 32 random bytes and only SHA-256 digests cross the repository boundary or reach MariaDB.
- The only mail content is the injected `Mailer.sendVerification` call with `https://kingdomsofveloria.com/account/verify?token=<token>`.
- Registration mail delivery participates in the account/token transaction. A delivery failure rolls back both rows, so a failed response leaves neither an undisclosed usable account nor a live token.
- Resend locks the unverified account, invalidates prior unconsumed tokens, inserts the replacement digest, and delivers inside one transaction. Delivery failure rolls back replacement and preserves the prior valid token.
- Consume uses account-first lock ordering, then atomically consumes one current unexpired digest and sets `email_verified_at`. Replacement, expiry, malformed input, reuse, and concurrent losing calls share `verification_token_invalid`.
- Route-specific protection receives only HMAC-SHA-256 source/identity buckets. Registration and consume return bounded limit errors; resend remains generic when limited. Limiter unavailability fails closed.
- Migration `003_account_registration.sql` adds required `terms_version` and `terms_accepted_at` fields without rewriting prior migration checksums.

## Verification evidence

The database runs were against a disposable localhost MariaDB `11.4.12` extracted from MariaDB's official Windows archive. Its ZIP SHA-256 matched the published checksum. No production mail, breach, API, or database service was contacted.

- Focused Task 4: 2 files passed, 16 tests passed.
- Schema/repository integration: 2 files passed, 18 tests passed, including mail rollback, digest-only storage, replacement invalidation, and concurrent single-use consumption.
- Complete backend suite: 18 files passed, 291 tests passed.
- TypeScript build: `tsc -p tsconfig.json` exited 0 under Node 22 through pnpm 11.9.0.
- Final `git diff --check`: passed before staging; the staged patch check also passed before commit.

## Security self-review

- Routes contain no SQL.
- Public responses and default request logs do not include request bodies, passwords, hashes, raw tokens, repository rows, or dependency exception details.
- Resend behavior does not disclose account existence, verification state, mail success, or repository availability.
- Raw verification tokens exist only long enough to construct the fixed mail link; digests and password buffers are cleared where owned after use.
- Production account routes remain dependency-injected: this task defines no production SMTP or breach-network contact and uses only synthetic clients in tests.
