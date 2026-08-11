SET time_zone = '+00:00';
SET @server_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000001', '-', ''));
SET @alice_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000002', '-', ''));
SET @bob_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000003', '-', ''));
SET @zone_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000004', '-', ''));
SET @cell_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000005', '-', ''));
SET @object_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000006', '-', ''));
SET @item_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000007', '-', ''));
SET @alice_stack_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000008', '-', ''));
SET @bob_stack_id = UNHEX(REPLACE('018f0000-0000-7000-8000-000000000009', '-', ''));

INSERT INTO skymp_servers (
  id, environment, status, public_name, current_key_version, next_key_version,
  capabilities, created_at, updated_at
) VALUES (
  @server_id, 'test', 'disabled', 'Veloria Local Staff Alpha', 'local-v1', NULL,
  JSON_OBJECT(
    'version', 1,
    'allowed', JSON_ARRAY(
      'admission', 'actions', 'economy.transfer', 'events',
      'inventory.mutate', 'world-drop.claim', 'world-cells.lease', 'world-cells.mutate'
    )
  ), UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
) ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO accounts (
  id, email_display, email_normalized, character_name_display, character_name_normalized,
  password_hash, terms_version, terms_accepted_at, email_verified_at, state, game_ready,
  whitelist_state, version, auth_version, created_at, updated_at
) VALUES
  (@alice_id, 'alice@staff.invalid', _binary'alice@staff.invalid', 'StaffAlice', _binary'staffalice',
   'local-rehearsal-no-login', 'staff-alpha-v1', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), 'active', 1,
   'approved', 1, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)),
  (@bob_id, 'bob@staff.invalid', _binary'bob@staff.invalid', 'StaffBob', _binary'staffbob',
   'local-rehearsal-no-login', 'staff-alpha-v1', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), 'active', 1,
   'approved', 1, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE
  character_name_display = VALUES(character_name_display),
  character_name_normalized = VALUES(character_name_normalized),
  updated_at = VALUES(updated_at);

INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES
  (@alice_id, 500, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)),
  (@bob_id, 500, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO character_inventories (character_id, version, created_at, updated_at) VALUES
  (@alice_id, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)),
  (@bob_id, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO item_definitions (
  id, form_key, metadata_json, metadata_sha256, created_at, updated_at
) VALUES (
  @item_id, 'Skyrim.esm:0005ACDE', JSON_OBJECT('name', 'Iron Ore', 'rehearsal', TRUE),
  UNHEX(SHA2('{"name":"Iron Ore","rehearsal":true}', 256)), UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
) ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO character_inventory_stacks (
  id, character_id, item_definition_id, quantity, created_at, updated_at
) VALUES
  (@alice_stack_id, @alice_id, @item_id, 4, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)),
  (@bob_stack_id, @bob_id, @item_id, 4, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO world_zones (id, zone_key, definition_version, status, created_at, updated_at)
VALUES (@zone_id, 'veloria.local.staff', 1, 'active', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO world_cells (id, zone_id, cell_key, definition_version, status, created_at, updated_at)
VALUES (@cell_id, @zone_id, 'veloria.local.staff.cell', 1, 'active', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO world_zone_server_memberships (zone_id, server_id, status, created_at, updated_at)
VALUES (@zone_id, @server_id, 'active', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO world_object_definitions (
  id, cell_id, object_key, definition_version, status, created_at, updated_at
) VALUES (
  @object_id, @cell_id, 'veloria.local.staff.test-door', 1, 'active', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
) ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT IGNORE INTO world_object_allowed_states (object_definition_id, state_key, created_at) VALUES
  (@object_id, 'closed', UTC_TIMESTAMP(6)),
  (@object_id, 'open', UTC_TIMESTAMP(6));

INSERT INTO world_cell_states (cell_id, revision, created_at, updated_at)
VALUES (@cell_id, 0, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))
ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

INSERT INTO world_object_states (
  object_definition_id, cell_id, state_key, object_version, created_at, updated_at
) VALUES (
  @object_id, @cell_id, 'closed', 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
) ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at);

SELECT server.status,
       JSON_LENGTH(JSON_EXTRACT(server.capabilities, '$.allowed')) AS capability_count,
       (SELECT COUNT(*) FROM accounts WHERE id IN (@alice_id, @bob_id)) AS cohort_count,
       (SELECT COUNT(*) FROM world_zone_server_memberships
         WHERE zone_id = @zone_id AND server_id = @server_id AND status = 'active') AS membership_count
FROM skymp_servers server
WHERE server.id = @server_id;
