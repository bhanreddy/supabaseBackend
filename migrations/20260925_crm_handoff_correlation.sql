-- CRM handoff correlation. School ids are not unique across clusters.
-- A retry after a crash finds the school by this key instead of inserting another row.
ALTER TABLE schools ADD COLUMN IF NOT EXISTS crm_correlation_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS schools_crm_correlation_key_uidx
  ON schools (crm_correlation_key)
  WHERE crm_correlation_key IS NOT NULL;
