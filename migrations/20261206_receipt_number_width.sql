-- Preserve four-digit receipts and retain every digit once a school reaches 10000.
CREATE OR REPLACE FUNCTION public.get_next_receipt_no(p_school_id INTEGER)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_next_number BIGINT;
BEGIN
    IF p_school_id IS NULL THEN
        RAISE EXCEPTION 'school_id is required to generate a receipt number';
    END IF;

    UPDATE public.receipt_number_counters AS counters
    SET last_number = counters.last_number + 1, updated_at = NOW()
    WHERE counters.school_id = p_school_id
    RETURNING last_number INTO v_next_number;

    IF NOT FOUND THEN
        INSERT INTO public.receipt_number_counters AS counters (school_id, last_number, updated_at)
        VALUES (
            p_school_id,
            GREATEST(1001::BIGINT, COALESCE((
                SELECT MAX(SUBSTRING(r.receipt_no FROM '([0-9]+)$')::BIGINT) + 1
                FROM public.receipts r
                WHERE r.school_id = p_school_id AND r.receipt_no ~ '[0-9]+$'
            ), 1001::BIGINT)),
            NOW()
        )
        ON CONFLICT (school_id) DO UPDATE
        SET last_number = counters.last_number + 1, updated_at = NOW()
        RETURNING last_number INTO v_next_number;
    END IF;

    RETURN 'RCT-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-'
        || LPAD(v_next_number::TEXT, GREATEST(4, LENGTH(v_next_number::TEXT)), '0');
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_next_receipt_no(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_next_receipt_no(INTEGER) TO service_role;
