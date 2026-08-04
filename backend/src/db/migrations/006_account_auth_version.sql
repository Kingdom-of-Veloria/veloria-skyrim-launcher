-- Monotonic authentication revision closes verify-to-session-issuance races.
ALTER TABLE accounts
  ADD COLUMN auth_version BIGINT UNSIGNED NOT NULL DEFAULT 1 AFTER version,
  ADD CONSTRAINT chk_accounts_auth_version CHECK (auth_version >= 1);
