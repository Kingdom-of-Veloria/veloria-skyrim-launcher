# Task 5 Report - Secure Website Sessions

## Scope

Implemented only:

- `POST /auth/web/login`
- `POST /auth/web/logout`
- `GET /auth/web/session`
- shared email/character authentication required by the website routes
- opaque website-session issuance, lookup, expiry, and revocation
- website Origin, CORS, CSRF, cookie, cache, and security-header controls
- production configuration and MySQL repository composition for Task 5

Launcher login/refresh, recovery, game tickets, Discord, and later account tasks were not added.

## RED evidence

All RED runs used official Node `v22.23.2`.

- The initial focused suite ran 18 failing Task 5 tests. The expected failures were missing web routes (`404`), no session cookie, no CORS/security headers, and the absent web-security plugin.
- The production-composition and repository RED run had eight expected failures: no domain-separated CSRF key, no exact website-origin or configured-lifetime gates, no production web-auth composition, and no session lookup/revocation repository methods.
- Security review added a multibyte-password regression. It initially returned `401` after an account lookup because its character count fit the schema while its UTF-8 byte count exceeded the password-service limit. The shared authentication boundary now rejects that malformed input before lookup.

## GREEN implementation

- Shared authentication normalizes either email or character name, verifies the stored Argon2id hash, and returns only an internal account ID plus safe website account fields. Wrong passwords and missing, unverified, locked, or disabled accounts share `authentication_failed`.
- Startup creates one random dummy password and hashes it with the configured password service. Missing or malformed identities perform a real verification against that startup-generated dummy Argon2id hash.
- Website sessions use 32 random bytes. MySQL receives only SHA-256 digests for lookup/storage; neither the session credential nor password is returned in JSON, stored in plaintext, or sent to route SQL.
- CSRF values are HMAC-SHA-256 outputs cryptographically bound to the opaque session under a domain-separated startup key. The separate CSRF value is returned as the safe browser bootstrap while the HttpOnly session credential remains inaccessible to JavaScript.
- `veloria_session` is host-only with `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/auth/web`, configured `Max-Age`, and no `Domain`. Server expiry uses the same configured lifetime. Logout revocation and cookie clearing are idempotent.
- Mutations require an exact configured Origin. Production accepts only `https://kingdomsofveloria.com`; explicit development/test origins are allowed only outside production. Credentialed CORS reflects only an exact allowed origin.
- All three auth routes send `Cache-Control: no-store`. Helmet applies a deny-all API CSP, frame denial, no-sniff, and no-referrer; production additionally applies one-year HSTS with subdomains.
- Exact TypeBox bodies reject additional fields. Non-JSON, malformed JSON, over-byte-limit passwords, and oversized bodies receive stable safe errors without reflecting secret input.
- Production bootstrap composes the existing MySQL account/session repositories, configured password service, domain-separated CSRF key, exact website origin, and required 300-to-86,400-second session lifetime. Incomplete production account composition fails closed.

## Verification evidence

No production database, API, Redis, mail, or website was contacted.

- Focused Task 5 suite: 1 file passed, 18 tests passed.
- Focused Task 5 plus configuration/bootstrap/repository suite: 5 files passed, 48 tests passed.
- Disposable MariaDB integration suite: 4 files passed, 30 tests passed.
- Complete backend suite with disposable MariaDB: 24 files passed, 347 tests passed.
- TypeScript build: `tsc -p tsconfig.json` exited 0 under official Node `v22.23.2`.
- Diff validation: `git diff --check` exited 0.
- The disposable localhost MariaDB 11.4.12 ZIP matched published SHA-256 `4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9`; the server, test databases, archive, and checksum file were removed after verification.
- The optional `pnpm lint` script could not start because the clean base contains no ESLint 9/10 `eslint.config.*` file. No lint configuration was added because that tooling belongs to the later production-gates task; tests and TypeScript compilation remain green.
