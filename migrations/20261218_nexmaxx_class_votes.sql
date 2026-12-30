-- Run after 20261217_nexmaxx_classroom.sql. A delivery is the voting session.
CREATE TABLE IF NOT EXISTS public.class_vote_reviews (
  delivery_id uuid NOT NULL REFERENCES public.textbook_deliveries(id),
  revision int NOT NULL CHECK (revision > 0),
  school_id integer NOT NULL REFERENCES public.schools(id),
  reviewer_id uuid NOT NULL REFERENCES public.users(id),
  event_id uuid NOT NULL,
  request_digest char(64) NOT NULL,
  reviewed_at timestamptz NOT NULL,
  synchronized_at timestamptz NOT NULL DEFAULT now(),
  discussion text NOT NULL CHECK (discussion IN ('exchange','compare','teacher')),
  items jsonb NOT NULL,
  responses jsonb NOT NULL CHECK (jsonb_typeof(responses)='array'),
  summary jsonb NOT NULL,
  PRIMARY KEY (delivery_id,revision),
  UNIQUE (school_id,reviewer_id,event_id)
);
-- Revisions preserve the reviewed inputs. Each cell below represents one current observation.
CREATE TABLE IF NOT EXISTS public.class_vote_responses (
  delivery_id uuid NOT NULL,
  enrollment_id uuid NOT NULL REFERENCES public.student_enrollments(id),
  round text NOT NULL CHECK (round IN ('first','fresh')),
  page_code text NOT NULL,
  activity_id uuid NOT NULL,
  competency_id uuid NOT NULL REFERENCES public.competencies(id),
  item_id text NOT NULL,
  item_version int NOT NULL CHECK (item_version > 0),
  response text NOT NULL CHECK (response IN ('A','B','C','D','unanswered','unread','absent')),
  help text CHECK (help IN ('independent','assisted')),
  correct boolean,
  captured_at timestamptz NOT NULL,
  source text NOT NULL DEFAULT 'manual' CHECK (source='manual'),
  review_revision int NOT NULL,
  PRIMARY KEY (delivery_id,enrollment_id,round),
  FOREIGN KEY (delivery_id,review_revision) REFERENCES public.class_vote_reviews(delivery_id,revision),
  FOREIGN KEY (delivery_id,page_code,activity_id)
    REFERENCES public.textbook_delivery_activities(delivery_id,page_code,activity_id),
  CHECK (CASE WHEN response IN ('A','B','C','D') THEN correct IS NOT NULL AND help IS NOT NULL
              ELSE correct IS NULL AND help IS NULL END)
);
CREATE INDEX IF NOT EXISTS class_vote_evidence ON public.class_vote_responses(competency_id,enrollment_id);
ALTER TABLE public.class_vote_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.class_vote_responses ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS preserve_vote_review ON public.class_vote_reviews;
CREATE TRIGGER preserve_vote_review BEFORE UPDATE OR DELETE ON public.class_vote_reviews
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();
