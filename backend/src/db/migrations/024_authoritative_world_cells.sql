-- Server-scoped authoritative world-cell leases and provisioned object state.
SET time_zone = '+00:00';

CREATE TABLE world_zones (
  id BINARY(16) NOT NULL,
  zone_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  definition_version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'active',
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_world_zones_key (zone_key),
  CONSTRAINT chk_world_zones_zone_key CHECK (zone_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_world_zones_definition_version CHECK (definition_version >= 1),
  CONSTRAINT chk_world_zones_status CHECK (status IN ('active', 'disabled'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_cells (
  id BINARY(16) NOT NULL,
  zone_id BINARY(16) NOT NULL,
  cell_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  definition_version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'active',
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_world_cells_zone_key (zone_id, cell_key),
  UNIQUE KEY uq_world_cells_zone_id (zone_id, id),
  CONSTRAINT fk_world_cells_zone FOREIGN KEY (zone_id) REFERENCES world_zones(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_cells_cell_key CHECK (cell_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_world_cells_definition_version CHECK (definition_version >= 1),
  CONSTRAINT chk_world_cells_status CHECK (status IN ('active', 'disabled'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_zone_server_memberships (
  zone_id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'active',
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (zone_id, server_id),
  KEY ix_world_zone_server_memberships_server (server_id, zone_id),
  CONSTRAINT fk_world_zone_memberships_zone FOREIGN KEY (zone_id) REFERENCES world_zones(id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_zone_memberships_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_zone_memberships_status CHECK (status IN ('active', 'disabled'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_object_definitions (
  id BINARY(16) NOT NULL,
  cell_id BINARY(16) NOT NULL,
  object_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  definition_version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'active',
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_world_object_definitions_cell_key (cell_id, object_key),
  UNIQUE KEY uq_world_object_definitions_cell_id (cell_id, id),
  CONSTRAINT fk_world_object_definitions_cell FOREIGN KEY (cell_id) REFERENCES world_cells(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_object_definitions_object_key CHECK (object_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_world_object_definitions_version CHECK (definition_version >= 1),
  CONSTRAINT chk_world_object_definitions_status CHECK (status IN ('active', 'disabled'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_object_allowed_states (
  object_definition_id BINARY(16) NOT NULL,
  state_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (object_definition_id, state_key),
  CONSTRAINT fk_world_object_allowed_states_definition FOREIGN KEY (object_definition_id)
    REFERENCES world_object_definitions(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_object_allowed_states_state_key CHECK (state_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_cell_states (
  cell_id BINARY(16) NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (cell_id),
  CONSTRAINT fk_world_cell_states_cell FOREIGN KEY (cell_id) REFERENCES world_cells(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_cell_states_revision CHECK (revision >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_object_states (
  object_definition_id BINARY(16) NOT NULL,
  cell_id BINARY(16) NOT NULL,
  state_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  object_version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (object_definition_id),
  UNIQUE KEY uq_world_object_states_cell_definition (cell_id, object_definition_id),
  CONSTRAINT fk_world_object_states_definition_cell FOREIGN KEY (cell_id, object_definition_id)
    REFERENCES world_object_definitions(cell_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_object_states_allowed_state FOREIGN KEY (object_definition_id, state_key)
    REFERENCES world_object_allowed_states(object_definition_id, state_key) ON DELETE RESTRICT,
  CONSTRAINT chk_world_object_states_state_key CHECK (state_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_world_object_states_version CHECK (object_version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_cell_leases (
  cell_id BINARY(16) NOT NULL,
  zone_id BINARY(16) NOT NULL,
  holder_server_id BINARY(16) NOT NULL,
  lease_id BINARY(16) NOT NULL,
  fencing_token BIGINT UNSIGNED NOT NULL,
  acquired_at DATETIME(6) NOT NULL,
  renewed_at DATETIME(6) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  PRIMARY KEY (cell_id),
  UNIQUE KEY uq_world_cell_leases_lease_id (lease_id),
  KEY ix_world_cell_leases_holder (holder_server_id, expires_at),
  CONSTRAINT fk_world_cell_leases_cell_zone FOREIGN KEY (zone_id, cell_id)
    REFERENCES world_cells(zone_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_cell_leases_server FOREIGN KEY (holder_server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_cell_leases_fence CHECK (fencing_token >= 1),
  CONSTRAINT chk_world_cell_leases_times CHECK (renewed_at >= acquired_at AND expires_at > renewed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_cell_commands (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  idempotency_key BINARY(16) NOT NULL,
  request_digest BINARY(32) NOT NULL,
  command_type VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  command_version SMALLINT UNSIGNED NOT NULL,
  cell_id BINARY(16) NOT NULL,
  correlation_id BINARY(16) NOT NULL,
  state VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  http_status SMALLINT UNSIGNED NULL,
  response_code VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  response_body MEDIUMBLOB NULL,
  response_digest BINARY(32) NULL,
  received_at DATETIME(6) NOT NULL,
  completed_at DATETIME(6) NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_world_cell_commands_server_idempotency (server_id, idempotency_key),
  KEY ix_world_cell_commands_cell_received (cell_id, received_at),
  KEY ix_world_cell_commands_correlation (correlation_id),
  CONSTRAINT fk_world_cell_commands_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_cell_commands_cell FOREIGN KEY (cell_id) REFERENCES world_cells(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_cell_commands_version CHECK (command_version = 1),
  CONSTRAINT chk_world_cell_commands_state CHECK (state IN ('received', 'completed', 'rejected')),
  CONSTRAINT chk_world_cell_commands_response CHECK (
    (state = 'received' AND http_status IS NULL AND response_code IS NULL AND response_body IS NULL AND response_digest IS NULL AND completed_at IS NULL)
    OR
    (state IN ('completed', 'rejected') AND http_status IS NOT NULL AND response_code IS NOT NULL AND response_body IS NOT NULL AND response_digest IS NOT NULL AND completed_at IS NOT NULL)
  ),
  CONSTRAINT chk_world_cell_commands_http_status CHECK (http_status IS NULL OR http_status BETWEEN 200 AND 599),
  CONSTRAINT chk_world_cell_commands_response_size CHECK (response_body IS NULL OR OCTET_LENGTH(response_body) <= 524288)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_object_state_changes (
  id BINARY(16) NOT NULL,
  command_id BINARY(16) NOT NULL,
  cell_id BINARY(16) NOT NULL,
  object_definition_id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  fencing_token BIGINT UNSIGNED NOT NULL,
  from_state_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  to_state_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  object_version_before BIGINT UNSIGNED NOT NULL,
  object_version_after BIGINT UNSIGNED NOT NULL,
  cell_revision BIGINT UNSIGNED NOT NULL,
  correlation_id BINARY(16) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_world_object_state_changes_command (command_id),
  UNIQUE KEY uq_world_object_state_changes_cell_revision (cell_id, cell_revision),
  KEY ix_world_object_state_changes_object (object_definition_id, object_version_after),
  CONSTRAINT fk_world_object_state_changes_command FOREIGN KEY (command_id) REFERENCES world_cell_commands(id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_object_state_changes_object_cell FOREIGN KEY (cell_id, object_definition_id)
    REFERENCES world_object_definitions(cell_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_object_state_changes_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_object_state_changes_from_state FOREIGN KEY (object_definition_id, from_state_key)
    REFERENCES world_object_allowed_states(object_definition_id, state_key) ON DELETE RESTRICT,
  CONSTRAINT fk_world_object_state_changes_to_state FOREIGN KEY (object_definition_id, to_state_key)
    REFERENCES world_object_allowed_states(object_definition_id, state_key) ON DELETE RESTRICT,
  CONSTRAINT chk_world_object_state_changes_from_state_key CHECK (from_state_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_world_object_state_changes_to_state_key CHECK (to_state_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_world_object_state_changes_fence CHECK (fencing_token >= 1),
  CONSTRAINT chk_world_object_state_changes_versions CHECK (
    object_version_before >= 1 AND object_version_after = object_version_before + 1
  ),
  CONSTRAINT chk_world_object_state_changes_revision CHECK (cell_revision >= 1),
  CONSTRAINT chk_world_object_state_changes_changed CHECK (BINARY from_state_key <> BINARY to_state_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TRIGGER trg_world_object_state_changes_no_update
BEFORE UPDATE ON world_object_state_changes FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'world_object_state_changes is immutable';

CREATE TRIGGER trg_world_object_state_changes_no_delete
BEFORE DELETE ON world_object_state_changes FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'world_object_state_changes is immutable';
