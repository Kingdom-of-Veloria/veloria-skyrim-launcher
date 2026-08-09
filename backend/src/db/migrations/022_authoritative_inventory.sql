-- Conserved authoritative character inventory and single-use world drops.
CREATE TABLE item_definitions (
  id BINARY(16) NOT NULL,
  form_key VARCHAR(128) NOT NULL,
  metadata_json JSON NOT NULL,
  metadata_sha256 BINARY(32) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_item_definitions_form_key (form_key),
  UNIQUE KEY uq_item_definitions_form_metadata (form_key, metadata_sha256),
  CONSTRAINT chk_item_definitions_form_key CHECK (form_key REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_item_definitions_metadata_object CHECK (JSON_TYPE(metadata_json) = 'OBJECT')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE character_inventories (
  character_id BINARY(16) NOT NULL,
  version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (character_id),
  CONSTRAINT fk_character_inventories_character FOREIGN KEY (character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_character_inventories_version CHECK (version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE character_inventory_stacks (
  id BINARY(16) NOT NULL,
  character_id BINARY(16) NOT NULL,
  item_definition_id BINARY(16) NOT NULL,
  quantity BIGINT NOT NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_character_inventory_stacks_item (character_id, item_definition_id),
  KEY ix_character_inventory_stacks_definition (item_definition_id, id),
  CONSTRAINT fk_character_inventory_stacks_inventory FOREIGN KEY (character_id) REFERENCES character_inventories(character_id) ON DELETE RESTRICT,
  CONSTRAINT fk_character_inventory_stacks_definition FOREIGN KEY (item_definition_id) REFERENCES item_definitions(id) ON DELETE RESTRICT,
  CONSTRAINT chk_character_inventory_stacks_quantity CHECK (quantity > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE world_drops (
  id BINARY(16) NOT NULL,
  server_id BINARY(16) NOT NULL,
  world_instance VARCHAR(128) NOT NULL,
  item_definition_id BINARY(16) NOT NULL,
  quantity BIGINT NOT NULL,
  state ENUM('available', 'claimed') NOT NULL,
  dropped_by_character_id BINARY(16) NOT NULL,
  claimed_by_character_id BINARY(16) NULL,
  created_at DATETIME(6) NOT NULL,
  claimed_at DATETIME(6) NULL,
  updated_at DATETIME(6) NOT NULL,
  version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  PRIMARY KEY (id),
  KEY ix_world_drops_server_world_state (server_id, world_instance, state, id),
  KEY ix_world_drops_definition (item_definition_id, id),
  KEY ix_world_drops_dropped_by (dropped_by_character_id, id),
  KEY ix_world_drops_claimed_by (claimed_by_character_id, id),
  CONSTRAINT fk_world_drops_server FOREIGN KEY (server_id) REFERENCES skymp_servers(id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_drops_definition FOREIGN KEY (item_definition_id) REFERENCES item_definitions(id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_drops_dropped_by FOREIGN KEY (dropped_by_character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_world_drops_claimed_by FOREIGN KEY (claimed_by_character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT chk_world_drops_world_instance CHECK (world_instance REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT chk_world_drops_quantity CHECK (quantity > 0),
  CONSTRAINT chk_world_drops_version CHECK (version >= 1),
  CONSTRAINT chk_world_drops_claim_state CHECK (
    (state = 'available' AND claimed_by_character_id IS NULL AND claimed_at IS NULL)
    OR (state = 'claimed' AND claimed_by_character_id IS NOT NULL AND claimed_at IS NOT NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE inventory_mutations (
  id BINARY(16) NOT NULL,
  action_request_id BINARY(16) NOT NULL,
  mutation_kind ENUM('DROP', 'CLAIM') NOT NULL,
  character_id BINARY(16) NOT NULL,
  item_definition_id BINARY(16) NOT NULL,
  drop_id BINARY(16) NOT NULL,
  quantity BIGINT NOT NULL,
  correlation_id BINARY(16) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_inventory_mutations_action_request (action_request_id),
  KEY ix_inventory_mutations_character_created (character_id, created_at, id),
  KEY ix_inventory_mutations_drop (drop_id, id),
  KEY ix_inventory_mutations_correlation (correlation_id),
  CONSTRAINT fk_inventory_mutations_action_request FOREIGN KEY (action_request_id) REFERENCES action_requests(id) ON DELETE RESTRICT,
  CONSTRAINT fk_inventory_mutations_character FOREIGN KEY (character_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CONSTRAINT fk_inventory_mutations_definition FOREIGN KEY (item_definition_id) REFERENCES item_definitions(id) ON DELETE RESTRICT,
  CONSTRAINT fk_inventory_mutations_drop FOREIGN KEY (drop_id) REFERENCES world_drops(id) ON DELETE RESTRICT,
  CONSTRAINT chk_inventory_mutations_quantity CHECK (quantity > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE inventory_ledger_entries (
  mutation_id BINARY(16) NOT NULL,
  entry_number TINYINT UNSIGNED NOT NULL,
  aggregate_kind ENUM('character_inventory', 'world_drop') NOT NULL,
  aggregate_id BINARY(16) NOT NULL,
  quantity_delta BIGINT NOT NULL,
  quantity_after BIGINT NOT NULL,
  aggregate_version BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (mutation_id, entry_number),
  UNIQUE KEY uq_inventory_ledger_mutation_aggregate (mutation_id, aggregate_kind),
  KEY ix_inventory_ledger_aggregate (aggregate_kind, aggregate_id, mutation_id),
  CONSTRAINT fk_inventory_ledger_mutation FOREIGN KEY (mutation_id) REFERENCES inventory_mutations(id) ON DELETE RESTRICT,
  CONSTRAINT chk_inventory_ledger_entry_number CHECK (entry_number IN (1, 2)),
  CONSTRAINT chk_inventory_ledger_delta CHECK (quantity_delta <> 0),
  CONSTRAINT chk_inventory_ledger_quantity_after CHECK (quantity_after >= 0),
  CONSTRAINT chk_inventory_ledger_aggregate_version CHECK (aggregate_version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO character_inventories (character_id, version, created_at, updated_at)
SELECT id, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
FROM accounts;
