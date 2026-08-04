ALTER TABLE game_connections
  ADD KEY ix_game_connections_server_id (server_id, id),
  ALGORITHM=INPLACE,
  LOCK=NONE;
