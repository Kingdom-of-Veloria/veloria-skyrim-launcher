-- Additive Task 10 operator audit context. Existing rows remain valid.
ALTER TABLE gameplay_audit
  ADD COLUMN operator_phase VARCHAR(16) NULL AFTER operator_id,
  ADD COLUMN operator_reason VARCHAR(256) NULL AFTER operator_phase,
  ADD CONSTRAINT chk_gameplay_audit_operator_phase CHECK (
    operator_phase IS NULL OR operator_phase IN ('attempt', 'outcome')
  );
