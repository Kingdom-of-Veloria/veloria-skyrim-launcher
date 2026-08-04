-- Delivery has an explicit reversible lease and irreversible send boundary.
ALTER TABLE email_outbox
  MODIFY COLUMN status ENUM('pending', 'leased', 'sending', 'sent', 'uncertain', 'canceled', 'dead') NOT NULL DEFAULT 'pending',
  ADD COLUMN canceled_at DATETIME(6) NULL AFTER sent_at;

-- Version 004 represented an active claim as pending plus a live lease.
UPDATE email_outbox
SET status = 'leased'
WHERE status = 'pending' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL;
