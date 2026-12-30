-- Apply after the timetable, book revisions and curriculum assignment migrations.
-- A download grants a particular teacher a limited offline window. It is not a delivery.
CREATE TABLE IF NOT EXISTS public.textbook_period_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES schools(id),
  user_id uuid NOT NULL REFERENCES users(id),
  staff_id uuid NOT NULL REFERENCES staff(id),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  class_section_id uuid NOT NULL REFERENCES class_sections(id),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  school_date date NOT NULL,
  slot_id uuid NOT NULL,
  period_number smallint NOT NULL,
  book_id uuid NOT NULL REFERENCES curriculum_books(id),
  unit_id uuid NOT NULL REFERENCES curriculum_master_units(id),
  curriculum_version_id uuid NOT NULL REFERENCES curriculum_versions(id),
  content_digest char(64) NOT NULL,
  slot_digest char(64) NOT NULL,
  issued_at timestamptz NOT NULL,
  confirm_until timestamptz NOT NULL,
  sync_until timestamptz NOT NULL,
  UNIQUE(school_id,user_id,school_date,slot_id,slot_digest,content_digest)
);
CREATE INDEX IF NOT EXISTS textbook_grant_expiry ON textbook_period_grants(sync_until);

CREATE TABLE IF NOT EXISTS public.textbook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL UNIQUE REFERENCES textbook_period_grants(id),
  school_id integer NOT NULL REFERENCES schools(id),
  user_id uuid NOT NULL REFERENCES users(id),
  staff_id uuid NOT NULL REFERENCES staff(id),
  class_section_id uuid NOT NULL REFERENCES class_sections(id),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  school_date date NOT NULL,
  period_number smallint NOT NULL,
  event_id uuid NOT NULL,
  request_digest char(64) NOT NULL,
  confirmed_at timestamptz NOT NULL,
  synchronized_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(school_id,user_id,event_id),
  UNIQUE(school_id,class_section_id,school_date,period_number)
);
CREATE INDEX IF NOT EXISTS textbook_delivery_history ON textbook_deliveries(school_id,class_section_id,subject_id,school_date DESC);
CREATE TABLE IF NOT EXISTS public.textbook_delivery_activities (
  delivery_id uuid NOT NULL REFERENCES textbook_deliveries(id),
  page_code text NOT NULL,
  page_id text NOT NULL,
  lesson_id uuid NOT NULL,
  activity_id uuid NOT NULL,
  activity_revision integer NOT NULL CHECK (activity_revision > 0),
  skill_ids uuid[] NOT NULL CHECK (cardinality(skill_ids) > 0),
  snapshot jsonb NOT NULL,
  PRIMARY KEY(delivery_id,page_code,activity_id)
);
ALTER TABLE public.textbook_period_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.textbook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.textbook_delivery_activities ENABLE ROW LEVEL SECURITY;

-- A taught lesson remains a historical fact even after the curriculum is revised.
CREATE OR REPLACE FUNCTION public.preserve_textbook_delivery()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'TEXTBOOK_DELIVERY_IS_IMMUTABLE' USING ERRCODE='55000';
END;
$$;
DROP TRIGGER IF EXISTS preserve_delivery ON public.textbook_deliveries;
CREATE TRIGGER preserve_delivery BEFORE UPDATE OR DELETE ON public.textbook_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();
DROP TRIGGER IF EXISTS preserve_activity ON public.textbook_delivery_activities;
CREATE TRIGGER preserve_activity BEFORE UPDATE OR DELETE ON public.textbook_delivery_activities
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();
