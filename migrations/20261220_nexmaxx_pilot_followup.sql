-- Apply after 20261218_nexmaxx_class_votes.sql. Only the trusted classroom API can write.
CREATE TABLE IF NOT EXISTS public.class_vote_week_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL UNIQUE,
  source_revision integer NOT NULL,
  FOREIGN KEY (delivery_id,source_revision) REFERENCES public.class_vote_reviews(delivery_id,revision),
  school_id integer NOT NULL REFERENCES public.schools(id),
  due_day date NOT NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  sync_until timestamptz NOT NULL,
  item jsonb NOT NULL,
  cohort uuid[] NOT NULL CHECK (cardinality(cohort)>0),
  CHECK (issued_at < expires_at AND expires_at < sync_until)
);
-- Protect concurrent openings for different lessons with overlapping cohorts.
CREATE TABLE IF NOT EXISTS public.class_vote_week_exposures (
  enrollment_id uuid NOT NULL REFERENCES public.student_enrollments(id),
  item_id text NOT NULL,
  check_id uuid NOT NULL REFERENCES public.class_vote_week_checks(id),
  PRIMARY KEY (enrollment_id,item_id)
);
ALTER TABLE public.class_vote_week_exposures ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS preserve_week_exposure ON public.class_vote_week_exposures;
CREATE TRIGGER preserve_week_exposure BEFORE UPDATE OR DELETE ON public.class_vote_week_exposures
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();
CREATE TABLE IF NOT EXISTS public.class_vote_week_reviews (
  check_id uuid NOT NULL REFERENCES public.class_vote_week_checks(id),
  revision integer NOT NULL CHECK (revision>0),
  reviewer_id uuid NOT NULL REFERENCES public.users(id),
  event_id uuid NOT NULL UNIQUE,
  request_digest char(64) NOT NULL,
  reviewed_at timestamptz NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now(),
  unseen boolean NOT NULL,
  responses jsonb NOT NULL CHECK (jsonb_typeof(responses)='array'),
  summary jsonb NOT NULL,
  PRIMARY KEY(check_id, revision)
);
CREATE TABLE IF NOT EXISTS public.class_vote_pilot_decisions (
  school_id integer NOT NULL REFERENCES public.schools(id),
  group_digest char(64) NOT NULL,
  evidence_digest char(64) NOT NULL,
  revision integer NOT NULL CHECK (revision>0),
  principal_id uuid NOT NULL REFERENCES public.users(id),
  event_id uuid NOT NULL UNIQUE,
  request_digest char(64) NOT NULL,
  decided_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('expand','repeat','stop')),
  checks jsonb NOT NULL,
  PRIMARY KEY(school_id,group_digest,revision)
);
ALTER TABLE public.class_vote_week_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.class_vote_week_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.class_vote_pilot_decisions ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS preserve_week_check ON public.class_vote_week_checks;
CREATE TRIGGER preserve_week_check BEFORE UPDATE OR DELETE ON public.class_vote_week_checks
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();
DROP TRIGGER IF EXISTS preserve_week_review ON public.class_vote_week_reviews;
CREATE TRIGGER preserve_week_review BEFORE UPDATE OR DELETE ON public.class_vote_week_reviews
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();
DROP TRIGGER IF EXISTS preserve_pilot_decision ON public.class_vote_pilot_decisions;
CREATE TRIGGER preserve_pilot_decision BEFORE UPDATE OR DELETE ON public.class_vote_pilot_decisions
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();
