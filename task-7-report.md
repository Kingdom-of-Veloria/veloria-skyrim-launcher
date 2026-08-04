# Task 7: Secure Account Recovery

## Scope delivered

- Added `POST /auth/password/request` with a generic response that does not reveal account existence.
- Added `POST /auth/password/reset` with current, expiring, single-use HMAC token validation.
- Added authenticated `POST /auth/account/email/request` and `POST /auth/account/email/verify` flows.
- Added migration `008_account_recovery.sql` for password-change state, protected pending email changes, transactional recovery mail, and recovery audit categories.
- Integrated password-reset and email-change delivery with the existing encrypted transactional outbox lifecycle.
- Broadened the web-session cookie path from `/auth/web` to the approved `/auth` scope so authenticated account routes can receive and clear it.

## Security properties

- Reset requests remain enumeration-resistant and use purpose-separated HMAC token digests.
- Pending replacement email addresses are encrypted with AES-GCM and separately indexed by a keyed digest.
- Reset completion atomically changes the password, advances account and authorization versions, revokes every web and launcher session, consumes competing reset tokens, and emits a redacted audit event.
- Email changes require an authenticated, verified, current session plus a password confirmation from that same session within 30 minutes.
- Email completion uses database uniqueness as the final collision authority, invalidates competing requests, advances authorization state, revokes all sessions, and emits a redacted audit event.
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

GREEN coverage includes route contracts, enumeration resistance, token expiry and single use, breach-check failure, atomic reset revocation, same-session recent-password enforcement, ciphertext-at-rest assertions, mail-purpose templates, duplicate email races, migration compatibility, and real MariaDB concurrent consumption.

## Final verification

- Runtime: official Node.js `v22.23.2`.
- Full backend suite: **29 files, 389 tests passed**.
- Real database: MariaDB `11.4.12`, localhost-only disposable instance.
- MariaDB archive SHA-256: `4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9`.
- TypeScript project build: passed.
- `git diff --check`: passed.
- Independent review and post-fix re-review: no remaining Critical or Important findings.
- No production services, accounts, or contact points were used.

The disposable MariaDB server, archive, binaries, and data directory were removed after verification.
