BEGIN;
SET LOCAL lock_timeout='5s';

-- Exports cover a contiguous prefix of each pool. Even unassigned values may
-- already be in artwork, so automatic claims must never take them again.
ALTER TABLE public.smartqr_pools ADD COLUMN excel_through integer NOT NULL DEFAULT 0
 CHECK (excel_through BETWEEN 0 AND capacity);

CREATE FUNCTION public.smartqr_keep_excel_reservations() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.excel_through < OLD.excel_through THEN RAISE EXCEPTION 'Permanent Excel reservations'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER smartqr_excel_reservations BEFORE UPDATE OF excel_through ON public.smartqr_pools
 FOR EACH ROW EXECUTE FUNCTION public.smartqr_keep_excel_reservations();

-- A worker running the previous allocator during a rolling upgrade must
-- fail closed if it chooses a slot already in a designer's workbook.
CREATE FUNCTION public.smartqr_check_excel_slot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE reserved_through int;
BEGIN
 SELECT excel_through INTO reserved_through FROM public.smartqr_pools WHERE id=NEW.pool_id FOR SHARE;
 IF NEW.slot <= reserved_through AND NEW.anchor IS DISTINCT FROM
    ('excel-' || NEW.pool_id::text || '-' || NEW.slot::text)
 THEN RAISE EXCEPTION 'Slot reserved for Excel'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER smartqr_excel_slot BEFORE INSERT ON public.smartqr_placements
 FOR EACH ROW WHEN (NEW.slot IS NOT NULL) EXECUTE FUNCTION public.smartqr_check_excel_slot();

COMMIT;
