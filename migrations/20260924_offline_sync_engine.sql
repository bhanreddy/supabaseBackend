-- =====================================================================
-- Migration: 20260924_offline_sync_engine.sql
-- Description: Offline-First Synchronization Engine, Transactional Outbox,
--              and Durable Idempotency Registry.
-- Scope: Multi-tenant, strictly enforces school_id scoping.
-- =====================================================================

-- 1. Monotonic Change Sequence
CREATE SEQUENCE IF NOT EXISTS sync_change_seq AS BIGINT START WITH 1 INCREMENT BY 1;

-- 2. Transactional Outbox: sync_change_log
CREATE TABLE IF NOT EXISTS sync_change_log (
    id BIGINT PRIMARY KEY DEFAULT nextval('sync_change_seq'),
    school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
    domain VARCHAR(64) NOT NULL,
    entity_type VARCHAR(64) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    operation VARCHAR(16) NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    record_version BIGINT NOT NULL,
    payload JSONB,
    actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sync_change_log_stream 
ON sync_change_log (school_id, domain, id ASC);

CREATE INDEX IF NOT EXISTS idx_sync_change_log_retention 
ON sync_change_log (created_at);

-- 3. Durable Idempotency Registry: mutation_idempotency
CREATE TABLE IF NOT EXISTS mutation_idempotency (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
    idempotency_key VARCHAR(128) NOT NULL,
    actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    device_id VARCHAR(128) NOT NULL,
    operation VARCHAR(64) NOT NULL,
    payload_hash CHAR(64) NOT NULL, -- SHA-256 fingerprint
    status VARCHAR(32) NOT NULL CHECK (status IN ('COMMITTED', 'REJECTED')),
    response_code INTEGER NOT NULL,
    response_body JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
    CONSTRAINT uq_mutation_idempotency_key UNIQUE (school_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_mutation_idempotency_lookup 
ON mutation_idempotency (school_id, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_mutation_idempotency_expiry 
ON mutation_idempotency (expires_at);

-- 4. Optimistic Version Columns on Domain Tables
ALTER TABLE daily_attendance 
ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

ALTER TABLE diary_entries 
ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

ALTER TABLE students 
ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

-- 5. Trigger Function to increment version on update
CREATE OR REPLACE FUNCTION trg_increment_version()
RETURNS TRIGGER AS $$
BEGIN
    NEW.version = COALESCE(OLD.version, 0) + 1;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_daily_attendance_version ON daily_attendance;
CREATE TRIGGER trg_daily_attendance_version
BEFORE UPDATE ON daily_attendance
FOR EACH ROW EXECUTE FUNCTION trg_increment_version();

DROP TRIGGER IF EXISTS trg_diary_entries_version ON diary_entries;
CREATE TRIGGER trg_diary_entries_version
BEFORE UPDATE ON diary_entries
FOR EACH ROW EXECUTE FUNCTION trg_increment_version();

DROP TRIGGER IF EXISTS trg_students_version ON students;
CREATE TRIGGER trg_students_version
BEFORE UPDATE ON students
FOR EACH ROW EXECUTE FUNCTION trg_increment_version();
