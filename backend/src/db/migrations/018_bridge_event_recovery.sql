-- Task 8 durable poison-stream state and immutable operator attribution.
CREATE TABLE bridge_stream_recovery (
  stream_id BINARY(16) NOT NULL,
  poisoned_event_id BINARY(16) NOT NULL,
  poisoned_sequence BIGINT UNSIGNED NOT NULL,
  delivery_attempts INT UNSIGNED NOT NULL,
  recovery_state VARCHAR(16) NOT NULL,
  operator_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  recovery_action VARCHAR(16) NULL,
  correlation_id BINARY(16) NULL,
  quarantined_at DATETIME(6) NOT NULL,
  recovered_at DATETIME(6) NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (stream_id),
  UNIQUE KEY uq_bridge_stream_recovery_event (poisoned_event_id),
  KEY ix_bridge_stream_recovery_state (recovery_state, updated_at),
  CONSTRAINT fk_bridge_stream_recovery_stream FOREIGN KEY (stream_id)
    REFERENCES character_event_streams(id) ON DELETE RESTRICT,
  CONSTRAINT fk_bridge_stream_recovery_event FOREIGN KEY (poisoned_event_id)
    REFERENCES outbox_events(id) ON DELETE RESTRICT,
  CONSTRAINT chk_bridge_stream_recovery_state CHECK (recovery_state IN ('quarantined', 'closed')),
  CONSTRAINT chk_bridge_stream_recovery_attempts CHECK (delivery_attempts >= 5),
  CONSTRAINT chk_bridge_stream_recovery_resolution CHECK (
    (
      recovery_state = 'quarantined'
      AND operator_id IS NULL
      AND recovery_action IS NULL
      AND correlation_id IS NULL
      AND recovered_at IS NULL
    )
    OR (
      recovery_state = 'closed'
      AND operator_id IS NOT NULL
      AND recovery_action = 'close'
      AND correlation_id IS NOT NULL
      AND recovered_at IS NOT NULL
    )
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE gameplay_audit
  ADD COLUMN operator_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL AFTER character_id,
  ADD KEY ix_gameplay_audit_operator_created (operator_id, created_at);

-- Legacy snapshots remain readable by their original writers but are not
-- eligible for authoritative gap recovery until all authenticated fields exist.
ALTER TABLE bridge_snapshots
  ADD COLUMN schema_version INT UNSIGNED NULL AFTER snapshot_version,
  ADD COLUMN through_sequence BIGINT UNSIGNED NULL AFTER schema_version,
  ADD COLUMN aggregate_version BIGINT UNSIGNED NULL AFTER through_sequence,
  ADD COLUMN snapshot_mac BINARY(32) NULL AFTER payload_digest,
  ADD KEY ix_bridge_snapshots_recovery (stream_id, through_sequence, created_at),
  ADD CONSTRAINT chk_bridge_snapshots_recovery_fields CHECK (
    (schema_version IS NULL AND through_sequence IS NULL AND aggregate_version IS NULL AND snapshot_mac IS NULL)
    OR (schema_version = 1 AND through_sequence IS NOT NULL AND aggregate_version IS NOT NULL AND snapshot_mac IS NOT NULL)
  );
