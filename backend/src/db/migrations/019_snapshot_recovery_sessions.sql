CREATE TABLE bridge_snapshot_recoveries (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  stream_id BINARY(16) NOT NULL,
  snapshot_id BINARY(16) NOT NULL,
  snapshot_through_sequence BIGINT UNSIGNED NOT NULL,
  delivered_through_sequence BIGINT UNSIGNED NOT NULL,
  acknowledged_sequence BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_bridge_snapshot_recovery_consumer (server_id, stream_id),
  KEY ix_bridge_snapshot_recovery_expiry (expires_at),
  CONSTRAINT fk_bridge_snapshot_recovery_server FOREIGN KEY (server_id)
    REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_bridge_snapshot_recovery_stream FOREIGN KEY (stream_id)
    REFERENCES character_event_streams(id) ON DELETE RESTRICT,
  CONSTRAINT fk_bridge_snapshot_recovery_snapshot FOREIGN KEY (snapshot_id)
    REFERENCES bridge_snapshots(id) ON DELETE RESTRICT,
  CONSTRAINT chk_bridge_snapshot_recovery_frontier CHECK (
    acknowledged_sequence <= delivered_through_sequence
    AND snapshot_through_sequence <= delivered_through_sequence
  ),
  CONSTRAINT chk_bridge_snapshot_recovery_expiry CHECK (expires_at > created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
