-- Task 7 fix round 1: channel credentials durably retain the issuance
-- environment and exact fixed v1 scopes instead of deriving them at consume.
ALTER TABLE bridge_channel_credentials
  ADD COLUMN environment VARCHAR(16) NULL AFTER server_id,
  ADD COLUMN scopes JSON NULL AFTER environment;

UPDATE bridge_channel_credentials credential
JOIN skymp_servers server ON server.id = credential.server_id
SET credential.environment = server.environment,
  credential.scopes = '{"version":1,"allowed":["events:read","events:ack"]}'
WHERE credential.environment IS NULL OR credential.scopes IS NULL;

ALTER TABLE bridge_channel_credentials
  MODIFY environment VARCHAR(16) NOT NULL,
  MODIFY scopes JSON NOT NULL,
  ADD CONSTRAINT chk_bridge_channel_credentials_environment
    CHECK (environment IN ('development', 'test', 'production')),
  ADD CONSTRAINT chk_bridge_channel_credentials_scopes CHECK (
    COALESCE(
      JSON_TYPE(scopes) = 'OBJECT'
      AND JSON_LENGTH(scopes) = 2
      AND JSON_EXTRACT(scopes, '$.version') = 1
      AND JSON_TYPE(JSON_EXTRACT(scopes, '$.allowed')) = 'ARRAY'
      AND JSON_LENGTH(JSON_EXTRACT(scopes, '$.allowed')) = 2
      AND JSON_UNQUOTE(JSON_EXTRACT(scopes, '$.allowed[0]')) = 'events:read'
      AND JSON_UNQUOTE(JSON_EXTRACT(scopes, '$.allowed[1]')) = 'events:ack',
      0
    )
  );
