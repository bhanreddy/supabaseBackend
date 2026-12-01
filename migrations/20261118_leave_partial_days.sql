-- A request may contain one morning/afternoon half-day, including multi-day leave.
-- Historical half-days keep an explicit unknown session; never invent HR details.
BEGIN;
ALTER TABLE leave_applications
  ADD COLUMN IF NOT EXISTS half_day_date DATE,
  ADD COLUMN IF NOT EXISTS half_day_period TEXT;

UPDATE leave_applications
SET half_day_date = start_date, half_day_period = 'unspecified'
WHERE half_day = true AND half_day_date IS NULL AND half_day_period IS NULL;

ALTER TABLE leave_applications DROP CONSTRAINT IF EXISTS chk_leave_half_day_single_date;
ALTER TABLE leave_applications DROP CONSTRAINT IF EXISTS chk_leave_half_day_details;
ALTER TABLE leave_applications ADD CONSTRAINT chk_leave_half_day_details CHECK (
  (half_day = false AND half_day_date IS NULL AND half_day_period IS NULL)
  OR (half_day = true AND half_day_date IS NOT NULL
      AND half_day_date BETWEEN start_date AND end_date
      AND half_day_period IS NOT NULL
      AND (half_day_period IN ('morning', 'afternoon')
           OR (half_day_period = 'unspecified' AND start_date = end_date)))
);
COMMIT;
