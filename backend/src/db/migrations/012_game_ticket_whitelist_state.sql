SET time_zone = '+00:00';

-- v1 exposed game_ready as the launcher whitelist flag. Preserve that
-- established meaning for populated accounts while keeping every other
-- account fail closed as pending.
ALTER TABLE accounts
  ADD COLUMN whitelist_state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin
    NOT NULL DEFAULT 'pending' AFTER game_ready;

UPDATE accounts
SET whitelist_state = 'approved'
WHERE game_ready = 1;

ALTER TABLE accounts
  ADD CONSTRAINT chk_accounts_whitelist_state
    CHECK (whitelist_state IN ('approved', 'pending', 'denied'));

-- Legacy access digests were not unique. Index the duplicate-aware lookup
-- without changing that populated-schema compatibility.
CREATE INDEX ix_refresh_sessions_access_digest
  ON refresh_sessions (access_digest);
