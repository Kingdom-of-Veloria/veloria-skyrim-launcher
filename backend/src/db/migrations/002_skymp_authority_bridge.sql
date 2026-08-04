-- SkyMP bridge persistence. UUIDs are BINARY(16); timestamps are UTC DATETIME(6).
SET time_zone = '+00:00';

CREATE TABLE skymp_servers (
  id BINARY(16) NOT NULL,
  environment VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL,
  public_name VARCHAR(128) NOT NULL,
  current_key_version VARCHAR(64) NOT NULL,
  next_key_version VARCHAR(64) NULL,
  capabilities JSON NOT NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  CONSTRAINT chk_skymp_servers_environment CHECK (environment IN ('development', 'test', 'production')),
  CONSTRAINT chk_skymp_servers_status CHECK (status IN ('active', 'disabled', 'draining')),
  CONSTRAINT chk_skymp_servers_capabilities CHECK (
    COALESCE(
      JSON_TYPE(capabilities) = 'OBJECT'
      AND JSON_LENGTH(capabilities) = 2
      AND JSON_TYPE(JSON_EXTRACT(capabilities, '$.version')) = 'INTEGER'
      AND JSON_EXTRACT(capabilities, '$.version') = 1
      AND JSON_TYPE(JSON_EXTRACT(capabilities, '$.allowed')) = 'ARRAY',
      0
    )
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE game_tickets
  ADD CONSTRAINT fk_game_tickets_consumed_server FOREIGN KEY (consumed_by_server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT;

CREATE TABLE game_connections (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  account_id BINARY(16) NOT NULL,
  character_id BINARY(16) NOT NULL,
  game_ticket_id BINARY(16) NULL,
  actor_reference VARCHAR(128) NOT NULL,
  state VARCHAR(16) NOT NULL,
  version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  closed_at DATETIME(6) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_game_connections_actor (server_id, actor_reference),
  KEY ix_game_connections_expiry (expires_at),
  KEY ix_game_connections_character_state (character_id, state),
  CONSTRAINT fk_game_connections_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_game_connections_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_game_connections_character FOREIGN KEY (character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_game_connections_ticket FOREIGN KEY (game_ticket_id) REFERENCES game_tickets(id) ON DELETE RESTRICT,
  CONSTRAINT chk_game_connections_character_identity CHECK (account_id = character_id),
  CONSTRAINT chk_game_connections_state CHECK (state IN ('active', 'closed', 'expired'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE action_requests (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  character_id BINARY(16) NOT NULL,
  idempotency_key BINARY(16) NOT NULL,
  request_digest BINARY(32) NOT NULL,
  action_type VARCHAR(64) NOT NULL,
  action_version INT UNSIGNED NOT NULL,
  state VARCHAR(16) NOT NULL,
  response_code VARCHAR(64) NULL,
  response_payload JSON NULL,
  amount_minor BIGINT NULL,
  correlation_id BINARY(16) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_action_requests_server_idempotency (server_id, idempotency_key),
  KEY ix_action_requests_character_created (character_id, created_at),
  KEY ix_action_requests_correlation (correlation_id),
  CONSTRAINT fk_action_requests_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_action_requests_character FOREIGN KEY (character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_action_requests_state CHECK (state IN ('received', 'processing', 'completed', 'rejected', 'failed')),
  CONSTRAINT chk_action_requests_response CHECK ((state IN ('completed', 'rejected')) = (response_code IS NOT NULL AND response_payload IS NOT NULL)),
  CONSTRAINT chk_action_requests_response_version CHECK (response_payload IS NULL OR COALESCE(JSON_TYPE(JSON_EXTRACT(response_payload, '$.version')) = 'INTEGER' AND JSON_EXTRACT(response_payload, '$.version') >= 1, 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE character_event_streams (
  id BINARY(16) NOT NULL,
  character_id BINARY(16) NOT NULL,
  stream_kind VARCHAR(32) NOT NULL,
  next_sequence BIGINT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_character_event_streams_character_kind (character_id, stream_kind),
  CONSTRAINT fk_character_event_streams_character FOREIGN KEY (character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_character_event_streams_kind CHECK (stream_kind IN ('character'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE outbox_events (
  id BINARY(16) NOT NULL,
  stream_id BINARY(16) NOT NULL,
  sequence_number BIGINT UNSIGNED NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  schema_version INT UNSIGNED NOT NULL,
  payload JSON NOT NULL,
  payload_digest BINARY(32) NOT NULL,
  delivery_state VARCHAR(16) NOT NULL,
  available_at DATETIME(6) NOT NULL,
  delivery_lease_owner BINARY(16) NULL,
  delivery_lease_expires_at DATETIME(6) NULL,
  delivery_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  quarantined_at DATETIME(6) NULL,
  correlation_id BINARY(16) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_outbox_events_stream_sequence (stream_id, sequence_number),
  KEY ix_outbox_events_delivery (delivery_state, available_at),
  KEY ix_outbox_events_lease_expiry (delivery_lease_expires_at),
  KEY ix_outbox_events_correlation (correlation_id),
  CONSTRAINT fk_outbox_events_stream FOREIGN KEY (stream_id) REFERENCES character_event_streams(id) ON DELETE RESTRICT,
  CONSTRAINT chk_outbox_events_delivery_state CHECK (delivery_state IN ('pending', 'leased', 'delivered', 'quarantined')),
  CONSTRAINT chk_outbox_events_payload_version CHECK (COALESCE(JSON_TYPE(JSON_EXTRACT(payload, '$.version')) = 'INTEGER' AND JSON_EXTRACT(payload, '$.version') >= 1 AND JSON_EXTRACT(payload, '$.version') = schema_version, 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE event_consumer_cursors (
  server_id BINARY(16) NOT NULL,
  stream_id BINARY(16) NOT NULL,
  acknowledged_sequence BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (server_id, stream_id),
  KEY ix_event_consumer_cursors_stream (stream_id, acknowledged_sequence),
  CONSTRAINT fk_event_consumer_cursors_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_event_consumer_cursors_stream FOREIGN KEY (stream_id) REFERENCES character_event_streams(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE bridge_channel_credentials (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  credential_digest BINARY(32) NOT NULL,
  key_version VARCHAR(64) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  revoked_at DATETIME(6) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_bridge_channel_credentials_digest (credential_digest),
  KEY ix_bridge_channel_credentials_expiry (expires_at),
  CONSTRAINT fk_bridge_channel_credentials_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE bridge_worker_leases (
  lease_name VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  owner_id BINARY(16) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (lease_name),
  KEY ix_bridge_worker_leases_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE bridge_snapshots (
  id BINARY(16) NOT NULL,
  stream_id BINARY(16) NOT NULL,
  snapshot_version BIGINT UNSIGNED NOT NULL,
  payload JSON NOT NULL,
  payload_digest BINARY(32) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_bridge_snapshots_stream_version (stream_id, snapshot_version),
  KEY ix_bridge_snapshots_stream_created (stream_id, created_at),
  CONSTRAINT fk_bridge_snapshots_stream FOREIGN KEY (stream_id) REFERENCES character_event_streams(id) ON DELETE RESTRICT,
  CONSTRAINT chk_bridge_snapshots_payload_version CHECK (COALESCE(JSON_TYPE(JSON_EXTRACT(payload, '$.version')) = 'INTEGER' AND JSON_EXTRACT(payload, '$.version') >= 1, 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE security_nonces (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  nonce_digest BINARY(32) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_security_nonces_server_digest (server_id, nonce_digest),
  KEY ix_security_nonces_expiry (expires_at),
  CONSTRAINT fk_security_nonces_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE gameplay_audit (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NULL,
  account_id BINARY(16) NULL,
  character_id BINARY(16) NULL,
  action_type VARCHAR(64) NOT NULL,
  aggregate_type VARCHAR(64) NOT NULL,
  aggregate_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  before_version BIGINT UNSIGNED NULL,
  after_version BIGINT UNSIGNED NULL,
  outcome VARCHAR(32) NOT NULL,
  correlation_id BINARY(16) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  KEY ix_gameplay_audit_correlation (correlation_id),
  KEY ix_gameplay_audit_character_created (character_id, created_at),
  CONSTRAINT fk_gameplay_audit_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_gameplay_audit_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_gameplay_audit_character FOREIGN KEY (character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_gameplay_audit_outcome CHECK (outcome IN ('accepted', 'rejected', 'failed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
