-- Task 4 registration records the exact Seven Edicts acceptance.
ALTER TABLE accounts
  ADD COLUMN terms_version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL AFTER password_hash,
  ADD COLUMN terms_accepted_at DATETIME(6) NOT NULL AFTER terms_version;
