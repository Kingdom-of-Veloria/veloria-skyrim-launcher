-- Task 6 lease fencing. Tokens are opaque, per-claim 128-bit capabilities
-- stored as BINARY(16); they are never event data, audit data, or key material.
ALTER TABLE outbox_events
  ADD COLUMN delivery_lease_token BINARY(16) NULL AFTER delivery_lease_owner,
  ADD UNIQUE KEY uq_outbox_events_lease_token (delivery_lease_token);

-- Workers holding a pre-token lease cannot safely complete after this upgrade.
-- Requeue those rows and clear every legacy lease field so only a newly fenced
-- claim can transition them.
UPDATE outbox_events
SET delivery_state = 'pending',
  available_at = UTC_TIMESTAMP(6),
  delivery_lease_owner = NULL,
  delivery_lease_token = NULL,
  delivery_lease_expires_at = NULL
WHERE delivery_state = 'leased';

ALTER TABLE outbox_events
  ADD CONSTRAINT chk_outbox_events_lease_fence CHECK (
    (
      delivery_state = 'leased'
      AND delivery_lease_owner IS NOT NULL
      AND delivery_lease_token IS NOT NULL
      AND delivery_lease_expires_at IS NOT NULL
      AND delivery_attempts >= 1
    )
    OR (
      delivery_state <> 'leased'
      AND delivery_lease_owner IS NULL
      AND delivery_lease_token IS NULL
      AND delivery_lease_expires_at IS NULL
    )
  );
