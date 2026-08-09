-- Authoritative economy transfer persistence. accounts.id is the v1 character identity.
CREATE TABLE character_wallets (
  character_id BINARY(16) NOT NULL,
  balance_minor BIGINT NOT NULL DEFAULT 0,
  version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (character_id),
  CONSTRAINT fk_character_wallets_character FOREIGN KEY (character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_character_wallets_balance_minor CHECK (balance_minor >= 0),
  CONSTRAINT chk_character_wallets_version CHECK (version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE economy_transactions (
  id BINARY(16) NOT NULL,
  action_request_id BINARY(16) NOT NULL,
  source_character_id BINARY(16) NOT NULL,
  target_character_id BINARY(16) NOT NULL,
  amount_minor BIGINT NOT NULL,
  correlation_id BINARY(16) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_economy_transactions_action_request (action_request_id),
  KEY ix_economy_transactions_source_created (source_character_id, created_at, id),
  KEY ix_economy_transactions_target_created (target_character_id, created_at, id),
  KEY ix_economy_transactions_correlation (correlation_id),
  CONSTRAINT fk_economy_transactions_action_request FOREIGN KEY (action_request_id) REFERENCES action_requests(id) ON DELETE RESTRICT,
  CONSTRAINT fk_economy_transactions_source_character FOREIGN KEY (source_character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_economy_transactions_target_character FOREIGN KEY (target_character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_economy_transactions_amount_minor CHECK (amount_minor > 0),
  CONSTRAINT chk_economy_transactions_distinct_characters CHECK (source_character_id <> target_character_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE economy_ledger_entries (
  transaction_id BINARY(16) NOT NULL,
  entry_number TINYINT UNSIGNED NOT NULL,
  character_id BINARY(16) NOT NULL,
  delta_minor BIGINT NOT NULL,
  balance_after_minor BIGINT NOT NULL,
  wallet_version BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (transaction_id, entry_number),
  UNIQUE KEY uq_economy_ledger_entries_transaction_character (transaction_id, character_id),
  KEY ix_economy_ledger_entries_character_transaction (character_id, transaction_id),
  CONSTRAINT fk_economy_ledger_entries_transaction FOREIGN KEY (transaction_id) REFERENCES economy_transactions(id) ON DELETE RESTRICT,
  CONSTRAINT fk_economy_ledger_entries_wallet FOREIGN KEY (character_id) REFERENCES character_wallets(character_id) ON DELETE RESTRICT,
  CONSTRAINT chk_economy_ledger_entries_entry_number CHECK (entry_number IN (1, 2)),
  CONSTRAINT chk_economy_ledger_entries_delta_minor CHECK (delta_minor <> 0),
  CONSTRAINT chk_economy_ledger_entries_balance_after_minor CHECK (balance_after_minor >= 0),
  CONSTRAINT chk_economy_ledger_entries_wallet_version CHECK (wallet_version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at)
SELECT id, 0, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
FROM accounts;
