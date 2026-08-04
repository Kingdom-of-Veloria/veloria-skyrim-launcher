-- Additive Task 6 event authentication metadata. The ALTER intentionally
-- refuses to upgrade while a legacy undelivered row remains: such a row must
-- be inspected and recovered before signed stream delivery can be enabled.
-- Legacy rows already marked delivered remain valid historical records.
ALTER TABLE outbox_events
  ADD COLUMN event_key_version VARCHAR(64) NULL AFTER payload_digest,
  ADD COLUMN event_mac BINARY(32) NULL AFTER event_key_version,
  ADD KEY ix_outbox_events_claim (available_at, stream_id, sequence_number, id),
  ADD CONSTRAINT chk_outbox_events_event_auth CHECK (
    (event_key_version IS NOT NULL AND event_mac IS NOT NULL)
    OR (
      event_key_version IS NULL
      AND event_mac IS NULL
      AND delivery_state = 'delivered'
    )
  );
