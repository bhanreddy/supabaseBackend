BEGIN;

ALTER TABLE public.leave_applications
  ADD COLUMN IF NOT EXISTS half_day_date date,
  ADD COLUMN IF NOT EXISTS half_day_period text;

CREATE OR REPLACE FUNCTION public.normalize_legacy_leave_half_day()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.half_day AND NEW.start_date = NEW.end_date THEN
    IF NEW.half_day_date IS NULL AND NEW.half_day_period IS NULL THEN
      NEW.half_day_date := NEW.start_date;
      NEW.half_day_period := 'unspecified';
    ELSIF TG_OP = 'UPDATE' THEN
      -- Older revisions update the two dates without sending either new column.
      IF OLD.start_date = OLD.end_date AND NEW.start_date IS DISTINCT FROM OLD.start_date
         AND NEW.half_day_date IS NOT DISTINCT FROM OLD.half_day_date
         AND NEW.half_day_period IS NOT DISTINCT FROM OLD.half_day_period THEN
        NEW.half_day_date := NEW.start_date;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_normalize_legacy_leave_half_day ON public.leave_applications;
CREATE TRIGGER trg_normalize_legacy_leave_half_day
BEFORE INSERT OR UPDATE ON public.leave_applications
FOR EACH ROW EXECUTE FUNCTION public.normalize_legacy_leave_half_day();

UPDATE public.leave_applications
SET half_day_date = start_date, half_day_period = 'unspecified'
WHERE half_day AND start_date = end_date AND half_day_date IS NULL AND half_day_period IS NULL;

ALTER TABLE public.leave_applications
  DROP CONSTRAINT IF EXISTS chk_leave_half_day_single_date,
  DROP CONSTRAINT IF EXISTS chk_leave_half_day_details;
ALTER TABLE public.leave_applications ADD CONSTRAINT chk_leave_half_day_details CHECK (
  (NOT half_day AND half_day_date IS NULL AND half_day_period IS NULL)
  OR (half_day AND half_day_date IS NOT NULL AND half_day_date BETWEEN start_date AND end_date
      AND half_day_period IS NOT NULL
      AND (half_day_period IN ('morning', 'afternoon')
           OR (half_day_period = 'unspecified' AND start_date = end_date)))
);

COMMIT;
