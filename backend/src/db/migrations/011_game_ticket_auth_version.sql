SET time_zone = '+00:00';

-- Snapshot the authentication revision so password reset and administrative
-- revocation invalidate already-issued tickets at consumption time.
ALTER TABLE game_tickets
  ADD COLUMN auth_version BIGINT UNSIGNED NOT NULL DEFAULT 1 AFTER account_id,
  ADD CONSTRAINT chk_game_tickets_auth_version CHECK (auth_version >= 1);
