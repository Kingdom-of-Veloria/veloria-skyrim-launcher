SET time_zone = '+00:00';

ALTER TABLE accounts
  ADD COLUMN password_changed_at DATETIME(6) NULL AFTER password_hash;

ALTER TABLE web_sessions
  ADD COLUMN password_confirmed_at DATETIME(6) NULL AFTER last_used_at;

CREATE TABLE email_changes (
  id BINARY(16) NOT NULL,
  token_digest BINARY(32) NOT NULL,
  account_id BINARY(16) NOT NULL,
  email_digest BINARY(32) NOT NULL,
  email_nonce BINARY(12) NOT NULL,
  email_ciphertext VARBINARY(1024) NOT NULL,
  email_auth_tag BINARY(16) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  consumed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_email_changes_token_digest (token_digest),
  KEY ix_email_changes_account_expiry (account_id, expires_at),
  KEY ix_email_changes_email_digest (email_digest),
  CONSTRAINT fk_email_changes_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE email_outbox
  ADD COLUMN mail_kind ENUM('verification', 'password_reset', 'email_change') NOT NULL DEFAULT 'verification' AFTER id,
  ADD COLUMN account_id BINARY(16) NULL AFTER mail_kind;

UPDATE email_outbox o
JOIN email_verifications v ON v.id = o.id
SET o.account_id = v.account_id
WHERE o.mail_kind = 'verification';

ALTER TABLE email_outbox
  ADD KEY ix_email_outbox_account (account_id, status, available_at),
  ADD CONSTRAINT fk_email_outbox_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT;

ALTER TABLE auth_audit
  MODIFY COLUMN category ENUM(
    'account_created', 'email_verification', 'login', 'password_changed',
    'email_changed', 'session_revoked', 'ticket_issued', 'ticket_consumed'
  ) NOT NULL,
  DROP CONSTRAINT chk_auth_audit_category,
  ADD CONSTRAINT chk_auth_audit_category CHECK (category IN (
    'account_created', 'email_verification', 'login', 'password_changed',
    'email_changed', 'session_revoked', 'ticket_issued', 'ticket_consumed'
  ));
