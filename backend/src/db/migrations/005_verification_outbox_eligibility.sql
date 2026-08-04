-- Delivery has an explicit reversible lease and irreversible send boundary.
ALTER TABLE email_outbox
  MODIFY COLUMN status ENUM('pending', 'leased', 'sending', 'sent', 'uncertain', 'canceled', 'dead') NOT NULL DEFAULT 'pending',
  ADD COLUMN canceled_at DATETIME(6) NULL AFTER sent_at;

-- Version 004 did not record whether a lease had crossed the SMTP boundary.
-- Quarantine every claimed row instead of risking a duplicate delivery.
UPDATE email_outbox
SET status = 'uncertain',
    lease_owner = NULL,
    lease_expires_at = NULL,
    last_error_code = 'delivery_uncertain'
WHERE status = 'pending'
  AND (lease_owner IS NOT NULL OR lease_expires_at IS NOT NULL);
