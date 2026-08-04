-- Task 7 fix round 3: reserve a one-time credential durably before the
-- WebSocket 101 response, then either commit consumption or release it.
ALTER TABLE bridge_channel_credentials
  ADD COLUMN reservation_token BINARY(16) NULL AFTER revoked_at,
  ADD COLUMN reservation_expires_at DATETIME(6) NULL AFTER reservation_token,
  ADD UNIQUE KEY uq_bridge_channel_credentials_reservation (reservation_token),
  ADD CONSTRAINT chk_bridge_channel_credentials_reservation CHECK (
    (reservation_token IS NULL AND reservation_expires_at IS NULL)
    OR (reservation_token IS NOT NULL AND reservation_expires_at IS NOT NULL)
  );
