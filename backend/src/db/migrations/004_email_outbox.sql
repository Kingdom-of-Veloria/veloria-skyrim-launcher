-- Verification delivery is durable and never performs network I/O while database locks are held.
CREATE TABLE email_outbox (
  id BINARY(16) NOT NULL,
  dedupe_key BINARY(32) NOT NULL,
  nonce BINARY(12) NOT NULL,
  ciphertext VARBINARY(2048) NOT NULL,
  auth_tag VARBINARY(16) NOT NULL,
  status ENUM('pending', 'sent', 'dead') NOT NULL DEFAULT 'pending',
  available_at DATETIME(6) NOT NULL,
  lease_owner BINARY(16) NULL,
  lease_expires_at DATETIME(6) NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_error_code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  sent_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_email_outbox_dedupe (dedupe_key),
  KEY ix_email_outbox_dispatch (status, available_at, lease_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
