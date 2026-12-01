-- Question Paper Generator sources only. No lessons/content publications.
CREATE TABLE IF NOT EXISTS public.paperforge_banks (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), package_id text NOT NULL, package_hash text NOT NULL CHECK(package_hash ~ '^[a-f0-9]{64}$'),
 board text NOT NULL, class_level text NOT NULL, subject text NOT NULL, language text NOT NULL, edition text NOT NULL,
 chapter text NOT NULL, source jsonb NOT NULL, provenance jsonb NOT NULL, import_operator text NOT NULL,
 review_state text NOT NULL DEFAULT 'READY_FOR_REVIEW' CHECK(review_state='READY_FOR_REVIEW'),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(package_id,package_hash)
);
CREATE TABLE IF NOT EXISTS public.paperforge_bank_questions (
 id uuid PRIMARY KEY, bank_id uuid NOT NULL REFERENCES public.paperforge_banks(id),external_code text NOT NULL,
 pedagogical_type text NOT NULL CHECK(pedagogical_type IN ('MCQ','VSA','SA','LA')),marks numeric NOT NULL CHECK(marks>0),
 difficulty text NOT NULL,bloom text NOT NULL,document jsonb NOT NULL,checksum text NOT NULL CHECK(checksum ~ '^[a-f0-9]{64}$'),
 UNIQUE(bank_id,external_code)
);
CREATE INDEX IF NOT EXISTS paperforge_bank_questions_selection ON public.paperforge_bank_questions(bank_id,pedagogical_type,marks);
CREATE TABLE IF NOT EXISTS public.paperforge_bank_assets (
 id uuid PRIMARY KEY,bank_id uuid NOT NULL REFERENCES public.paperforge_banks(id),logical_key text NOT NULL,
 role text NOT NULL CHECK(role IN ('student','teacher')),checksum text NOT NULL CHECK(checksum ~ '^[a-f0-9]{64}$'),
 bucket text NOT NULL,storage_key text NOT NULL,size_bytes integer NOT NULL CHECK(size_bytes>0),
 width_px integer NOT NULL CHECK(width_px>0),height_px integer NOT NULL CHECK(height_px>0), UNIQUE(bank_id,logical_key)
);
CREATE TABLE IF NOT EXISTS public.paperforge_school_banks (
 school_id integer NOT NULL REFERENCES public.schools(id),bank_id uuid NOT NULL REFERENCES public.paperforge_banks(id),
 active boolean NOT NULL DEFAULT true,assigned_by text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(school_id,bank_id)
);
ALTER TABLE public.schools ADD COLUMN IF NOT EXISTS pf_enabled boolean NOT NULL DEFAULT false;
-- Existing paper history is the frozen per-school output; stable retry keys prevent duplicate papers.
ALTER TABLE public.generated_papers ADD COLUMN IF NOT EXISTS generation_key text;
ALTER TABLE public.generated_papers ADD COLUMN IF NOT EXISTS generation_hash text;
ALTER TABLE public.generated_papers ADD COLUMN IF NOT EXISTS subject_id text;
ALTER TABLE public.generated_papers ADD COLUMN IF NOT EXISTS sections jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.generated_papers ADD COLUMN IF NOT EXISTS total_marks numeric;
ALTER TABLE public.generated_papers ALTER COLUMN total_marks TYPE numeric USING total_marks::numeric;
ALTER TABLE public.generated_papers ADD COLUMN IF NOT EXISTS created_by_user uuid REFERENCES public.users(id);
CREATE UNIQUE INDEX IF NOT EXISTS paperforge_generated_request ON public.generated_papers(school_id,created_by,generation_key) WHERE generation_key IS NOT NULL;
CREATE OR REPLACE FUNCTION public.paperforge_bank_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'PaperForge source revisions are immutable; import a new package revision'; END $$;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['paperforge_banks','paperforge_bank_questions','paperforge_bank_assets'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname=t||'_immutable') THEN
   EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.paperforge_bank_immutable()',t||'_immutable',t);
  END IF;
 END LOOP;
END $$;
ALTER TABLE public.paperforge_banks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_banks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_questions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_assets FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_school_banks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_school_banks FORCE ROW LEVEL SECURITY;
-- Keys and teacher diagrams are backend-only; browser Supabase roles have no direct access.
REVOKE ALL ON public.paperforge_banks,public.paperforge_bank_questions,public.paperforge_bank_assets,public.paperforge_school_banks FROM PUBLIC,anon,authenticated;

-- Existing generated_papers tenant policies are too broad for teacher keys.
-- A restrictive policy keeps new bank snapshots off direct browser DB paths.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='generated_papers' AND policyname='paperforge_bank_backend_only') THEN
  CREATE POLICY paperforge_bank_backend_only ON public.generated_papers AS RESTRICTIVE FOR ALL TO anon,authenticated
    USING (COALESCE(blueprint->>'source','') <> 'question_bank')
    WITH CHECK (COALESCE(blueprint->>'source','') <> 'question_bank');
 END IF;
END $$;
CREATE OR REPLACE FUNCTION public.paperforge_snapshot_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.blueprint->>'source'='question_bank' THEN RAISE EXCEPTION 'Bank paper snapshots are frozen; generate a new paper'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='paperforge_bank_snapshot_immutable') THEN
  CREATE TRIGGER paperforge_bank_snapshot_immutable BEFORE UPDATE OR DELETE ON public.generated_papers FOR EACH ROW EXECUTE FUNCTION public.paperforge_snapshot_immutable();
 END IF;
END $$;
