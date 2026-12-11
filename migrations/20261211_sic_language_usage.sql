CREATE TABLE IF NOT EXISTS public.sic_language_usage (
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  month_start date NOT NULL,
  micro_rupees integer NOT NULL CHECK (micro_rupees >= 0),
  settled boolean NOT NULL DEFAULT false,
  PRIMARY KEY (owner_id, request_id)
);
CREATE INDEX IF NOT EXISTS sic_language_usage_owner_month_idx
  ON public.sic_language_usage (owner_id, month_start);
ALTER TABLE public.sic_language_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sic_language_usage FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.sic_language_usage TO service_role;
