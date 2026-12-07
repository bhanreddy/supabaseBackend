CREATE TABLE IF NOT EXISTS public.fee_collection_references (
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    transaction_ref TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (school_id, transaction_ref)
);

ALTER TABLE public.fee_collection_references ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fee_collection_references FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.fee_collection_references TO service_role;

-- Some baseline installs retained the global reference index alongside the
-- school-scoped one. Drop only the known global index after checking its replacement.
DO $$
DECLARE
    fee_table REGCLASS := to_regclass('public.fee_transactions');
    legacy_index REGCLASS := to_regclass('public.idx_fee_transactions_unique_ref');
    reference_col SMALLINT;
    school_col SMALLINT;
BEGIN
    IF fee_table IS NULL OR legacy_index IS NULL THEN RETURN; END IF;
    SELECT attnum INTO reference_col FROM pg_attribute WHERE attrelid = fee_table AND attname = 'transaction_ref';
    SELECT attnum INTO school_col FROM pg_attribute WHERE attrelid = fee_table AND attname = 'school_id';
    IF EXISTS (
        SELECT 1 FROM pg_index WHERE indexrelid = legacy_index AND indrelid = fee_table
            AND indisunique AND indnkeyatts = 1 AND indkey[0] = reference_col
    ) THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_index WHERE indrelid = fee_table AND indisunique AND indisvalid
                AND indnkeyatts = 2 AND indkey[0] = school_col AND indkey[1] = reference_col
                AND indpred IS NULL
        ) THEN
            RAISE EXCEPTION 'A valid unfiltered school/reference unique index is required before retiring the legacy index';
        END IF;
        DROP INDEX public.idx_fee_transactions_unique_ref;
    END IF;
END;
$$;
