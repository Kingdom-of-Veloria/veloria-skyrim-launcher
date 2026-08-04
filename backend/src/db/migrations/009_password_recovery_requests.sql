SET time_zone = '+00:00';

-- Password recovery requests are accepted without synchronous account lookup.
-- Only a purpose-encrypted normalized identity is retained for bounded worker processing.
CREATE TABLE password_recovery_requests (
  id BINARY(16) NOT NULL,
  identity_nonce BINARY(12) NOT NULL,
  identity_ciphertext VARBINARY(1024) NOT NULL,
  identity_auth_tag BINARY(16) NOT NULL,
  status ENUM('pending', 'leased', 'completed', 'dead') NOT NULL DEFAULT 'pending',
  available_at DATETIME(6) NOT NULL,
  lease_owner BINARY(16) NULL,
  lease_expires_at DATETIME(6) NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_error_code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  completed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  KEY ix_password_recovery_dispatch (status, available_at, lease_expires_at),
  KEY ix_password_recovery_retention (status, completed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
