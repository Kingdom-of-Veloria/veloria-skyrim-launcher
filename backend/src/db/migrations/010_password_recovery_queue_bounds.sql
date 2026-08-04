SET time_zone = '+00:00';

ALTER TABLE password_recovery_requests
  ADD COLUMN expires_at DATETIME(6) NULL AFTER available_at;

UPDATE password_recovery_requests
SET expires_at = DATE_ADD(created_at, INTERVAL 15 MINUTE)
WHERE expires_at IS NULL;

ALTER TABLE password_recovery_requests
  MODIFY COLUMN expires_at DATETIME(6) NOT NULL,
  DROP KEY ix_password_recovery_dispatch,
  ADD KEY ix_password_recovery_dispatch (status, expires_at, available_at, lease_expires_at);

CREATE TABLE password_recovery_queue_guard (
  id TINYINT UNSIGNED NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT chk_password_recovery_queue_guard_singleton CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO password_recovery_queue_guard (id) VALUES (1);
