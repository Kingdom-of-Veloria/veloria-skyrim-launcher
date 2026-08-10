-- Opaque, hash-only account-link admission challenges for trusted SkyMP servers.
SET time_zone = '+00:00';

CREATE TABLE skymp_admission_challenges (
  challenge_id BINARY(16) NOT NULL,
  device_code_digest BINARY(32) NOT NULL,
  user_code_digest BINARY(32) NOT NULL,
  server_id BINARY(16) NOT NULL,
  connection_guid_digest BINARY(32) NOT NULL,
  account_id BINARY(16) NULL,
  game_ticket_id BINARY(16) NULL,
  state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  approved_at DATETIME(6) NULL,
  redeemed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (challenge_id),
  UNIQUE KEY uq_skymp_admission_challenges_device_digest (device_code_digest),
  UNIQUE KEY uq_skymp_admission_challenges_user_digest (user_code_digest),
  KEY ix_skymp_admission_challenges_server_state (server_id, state, expires_at),
  KEY ix_skymp_admission_challenges_expiry (state, expires_at),
  CONSTRAINT fk_skymp_admission_challenges_server FOREIGN KEY (server_id)
    REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_skymp_admission_challenges_account FOREIGN KEY (account_id)
    REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_skymp_admission_challenges_ticket FOREIGN KEY (game_ticket_id)
    REFERENCES game_tickets(id) ON DELETE RESTRICT,
  CONSTRAINT chk_skymp_admission_challenges_state CHECK (state IN ('pending', 'approved', 'redeemed', 'expired')),
  CONSTRAINT chk_skymp_admission_challenges_expiry CHECK (expires_at > created_at AND updated_at >= created_at),
  CONSTRAINT chk_skymp_admission_challenges_approval CHECK (
    (state = 'pending' AND account_id IS NULL AND game_ticket_id IS NULL AND approved_at IS NULL AND redeemed_at IS NULL)
    OR
    (state = 'approved' AND account_id IS NOT NULL AND game_ticket_id IS NOT NULL AND approved_at IS NOT NULL
      AND approved_at >= created_at AND approved_at < expires_at AND redeemed_at IS NULL)
    OR
    (state = 'redeemed' AND account_id IS NOT NULL AND game_ticket_id IS NOT NULL AND approved_at IS NOT NULL
      AND redeemed_at IS NOT NULL AND redeemed_at >= approved_at AND redeemed_at < expires_at)
    OR
    (state = 'expired' AND redeemed_at IS NULL AND (
      (account_id IS NULL AND game_ticket_id IS NULL AND approved_at IS NULL)
      OR
      (account_id IS NOT NULL AND game_ticket_id IS NOT NULL AND approved_at IS NOT NULL
        AND approved_at >= created_at AND approved_at < expires_at)
    ))
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
