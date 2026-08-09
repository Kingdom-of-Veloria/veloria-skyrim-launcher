-- Authenticated binding world membership for character-stream world-drop delivery.
SET time_zone = '+00:00';

ALTER TABLE game_connections
  ADD COLUMN world_instance VARCHAR(128) NULL AFTER actor_reference,
  ADD KEY ix_game_connections_world_delivery (
    server_id, world_instance, state, expires_at, character_id
  ),
  ADD CONSTRAINT chk_game_connections_world_instance CHECK (
    world_instance IS NULL
    OR world_instance REGEXP '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  );
