-- Authoritative v1 accounts. accounts.id is also the playable character identity.
SET time_zone = '+00:00';

CREATE TABLE accounts (
  id BINARY(16) NOT NULL,
  email_display VARCHAR(320) NOT NULL,
  email_normalized VARBINARY(320) NOT NULL,
  character_name_display VARCHAR(128) NOT NULL,
  character_name_normalized VARBINARY(320) NOT NULL,
  password_hash VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  email_verified_at DATETIME(6) NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'active',
  game_ready TINYINT UNSIGNED NOT NULL DEFAULT 0,
  version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_accounts_email_normalized (email_normalized),
  UNIQUE KEY uq_accounts_character_name_normalized (character_name_normalized),
  KEY ix_accounts_state_ready (state, game_ready),
  CONSTRAINT chk_accounts_state CHECK (state IN ('active', 'locked', 'disabled')),
  CONSTRAINT chk_accounts_game_ready CHECK (game_ready IN (0, 1)),
  CONSTRAINT chk_accounts_version CHECK (version >= 1),
  CONSTRAINT chk_accounts_identity_lengths CHECK (
    OCTET_LENGTH(email_normalized) BETWEEN 1 AND 320
    AND OCTET_LENGTH(character_name_normalized) BETWEEN 1 AND 320
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE email_verifications (
  id BINARY(16) NOT NULL,
  token_digest BINARY(32) NOT NULL,
  account_id BINARY(16) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  consumed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_email_verifications_digest (token_digest),
  KEY ix_email_verifications_account_expiry (account_id, expires_at),
  CONSTRAINT fk_email_verifications_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE password_resets (
  id BINARY(16) NOT NULL,
  token_digest BINARY(32) NOT NULL,
  account_id BINARY(16) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  consumed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_password_resets_digest (token_digest),
  KEY ix_password_resets_account_expiry (account_id, expires_at),
  CONSTRAINT fk_password_resets_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE web_sessions (
  id BINARY(16) NOT NULL,
  session_digest BINARY(32) NOT NULL,
  account_id BINARY(16) NOT NULL,
  csrf_digest BINARY(32) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  last_used_at DATETIME(6) NOT NULL,
  revoked_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_web_sessions_digest (session_digest),
  KEY ix_web_sessions_account_active (account_id, revoked_at, expires_at),
  CONSTRAINT fk_web_sessions_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE refresh_sessions (
  id BINARY(16) NOT NULL,
  refresh_digest BINARY(32) NOT NULL,
  account_id BINARY(16) NOT NULL,
  family_id BINARY(16) NOT NULL,
  replaced_by_id BINARY(16) NULL,
  access_digest BINARY(32) NOT NULL,
  access_expires_at DATETIME(6) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  used_at DATETIME(6) NULL,
  revoked_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_refresh_sessions_digest (refresh_digest),
  KEY ix_refresh_sessions_family (family_id, revoked_at),
  KEY ix_refresh_sessions_account_active (account_id, revoked_at, expires_at),
  CONSTRAINT fk_refresh_sessions_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_refresh_sessions_replacement FOREIGN KEY (replaced_by_id) REFERENCES refresh_sessions(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE game_tickets (
  id BINARY(16) NOT NULL,
  ticket_digest BINARY(32) NOT NULL,
  account_id BINARY(16) NOT NULL,
  purpose VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  audience VARBINARY(128) NOT NULL,
  environment VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  consumed_at DATETIME(6) NULL,
  consumed_by_server_id BINARY(16) NULL,
  consumed_actor_reference VARCHAR(128) NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_game_tickets_digest (ticket_digest),
  KEY ix_game_tickets_account_expiry (account_id, expires_at),
  KEY ix_game_tickets_expiry_consumed (expires_at, consumed_at),
  CONSTRAINT fk_game_tickets_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_game_tickets_purpose CHECK (purpose IN ('admission')),
  CONSTRAINT chk_game_tickets_environment CHECK (environment IN ('development', 'test', 'production')),
  CONSTRAINT chk_game_tickets_audience CHECK (OCTET_LENGTH(audience) BETWEEN 1 AND 128)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE auth_audit (
  id BINARY(16) NOT NULL,
  category VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  result VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_id BINARY(16) NULL,
  correlation_id BINARY(16) NOT NULL,
  source_hash BINARY(32) NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  KEY ix_auth_audit_account_created (account_id, created_at),
  KEY ix_auth_audit_correlation (correlation_id),
  CONSTRAINT fk_auth_audit_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_auth_audit_category CHECK (category IN (
    'account_created', 'email_verification', 'login', 'password_changed',
    'session_revoked', 'ticket_issued', 'ticket_consumed'
  )),
  CONSTRAINT chk_auth_audit_result CHECK (result IN ('succeeded', 'denied', 'failed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
