SET time_zone = '+00:00';

ALTER TABLE refresh_sessions
  ADD COLUMN auth_version BIGINT UNSIGNED NOT NULL DEFAULT 1 AFTER family_id,
  ADD CONSTRAINT chk_refresh_sessions_auth_version CHECK (auth_version >= 1);
