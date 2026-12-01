BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.sic_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  state jsonb,
  CHECK (state IS NULL OR (jsonb_typeof(state) = 'object' AND octet_length(state::text) <= 4096))
);

CREATE INDEX IF NOT EXISTS idx_sic_conversations_owner
  ON public.sic_conversations (school_id, owner_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_sic_conversations_expiry
  ON public.sic_conversations (expires_at);

-- Backend-only. The application pool may bypass RLS and must filter both owner and tenant.
ALTER TABLE public.sic_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sic_conversations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.sic_conversations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sic_conversations TO service_role;
DROP POLICY IF EXISTS sic_backend_only ON public.sic_conversations;
CREATE POLICY sic_backend_only ON public.sic_conversations TO service_role USING (true) WITH CHECK (true);

COMMIT;
