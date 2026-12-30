-- Apply after 20261218_nexmaxx_class_votes.sql. Only the trusted SchoolIMS API
-- can access these tables. No client policies, assignments or notification jobs.
CREATE TABLE IF NOT EXISTS public.textbook_lesson_rescues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id),
  academic_year_id uuid NOT NULL REFERENCES public.academic_years(id),
  class_section_id uuid NOT NULL REFERENCES public.class_sections(id),
  subject_id uuid NOT NULL REFERENCES public.subjects(id),
  user_id uuid NOT NULL REFERENCES public.users(id),
  staff_id uuid NOT NULL REFERENCES public.staff(id),
  student_id uuid NOT NULL REFERENCES public.students(id),
  enrollment_id uuid NOT NULL REFERENCES public.student_enrollments(id),
  skill_id uuid NOT NULL REFERENCES public.competencies(id),
  prerequisite_id uuid NOT NULL REFERENCES public.competencies(id),
  revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
  state text NOT NULL DEFAULT 'checking' CHECK(state IN
    ('checking','passed','draft','approved','practised','recovered','support','declined','cancelled','review','dismissed')),
  return_day date,
  return_session text CHECK(return_session IN ('morning','afternoon')),
  manual_return boolean NOT NULL DEFAULT false,
  assessment jsonb,
  practice text CHECK(length(trim(practice)) BETWEEN 1 AND 500),
  recheck jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  assessed_at timestamptz,
  approved_at timestamptz,
  completed_at timestamptz,
  rechecked_at timestamptz,
  reason text,
  CHECK ((return_day IS NULL) = (return_session IS NULL)),
  CHECK (state NOT IN ('draft','approved','practised','recovered','support') OR
    (practice IS NOT NULL AND return_day IS NOT NULL AND
     assessment @> '{"kind":"independent","correct":false}'::jsonb AND assessment IS NOT NULL)),
  CHECK (state NOT IN ('approved','practised','recovered','support') OR approved_at IS NOT NULL),
  CHECK (state NOT IN ('recovered','support') OR (completed_at IS NOT NULL AND recheck IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS rescue_open_skill
  ON public.textbook_lesson_rescues(school_id,academic_year_id,student_id,skill_id)
  WHERE state IN ('checking','draft','approved','practised','review') AND rechecked_at IS NULL;
CREATE INDEX IF NOT EXISTS rescue_attendance_return
  ON public.textbook_lesson_rescues(school_id,enrollment_id,return_day);
CREATE TABLE IF NOT EXISTS public.textbook_lesson_rescue_sources (
  rescue_id uuid NOT NULL REFERENCES public.textbook_lesson_rescues(id),
  delivery_id uuid NOT NULL REFERENCES public.textbook_deliveries(id),
  attendance_id uuid NOT NULL,
  session text NOT NULL CHECK(session IN ('morning','afternoon')),
  valid boolean NOT NULL DEFAULT true,
  PRIMARY KEY(rescue_id,delivery_id)
);
CREATE INDEX IF NOT EXISTS rescue_absence ON public.textbook_lesson_rescue_sources(attendance_id) WHERE valid;
CREATE INDEX IF NOT EXISTS rescue_delivery ON public.textbook_lesson_rescue_sources(delivery_id) WHERE valid;
CREATE TABLE IF NOT EXISTS public.textbook_lesson_rescue_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rescue_id uuid NOT NULL REFERENCES public.textbook_lesson_rescues(id),
  school_id integer NOT NULL REFERENCES public.schools(id),
  revision integer NOT NULL,
  actor_id uuid REFERENCES public.users(id),
  event_id uuid,
  request_digest char(64),
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(rescue_id,revision),
  UNIQUE(school_id,actor_id,event_id)
);
ALTER TABLE public.textbook_lesson_rescues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.textbook_lesson_rescue_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.textbook_lesson_rescue_events ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS preserve_rescue_event ON public.textbook_lesson_rescue_events;
CREATE TRIGGER preserve_rescue_event BEFORE UPDATE OR DELETE ON public.textbook_lesson_rescue_events
  FOR EACH ROW EXECUTE FUNCTION public.preserve_textbook_delivery();

-- All writers, including day clearing and sync, invalidate the same evidence.
-- Never revive decisions when a later correction changes the mark back.
CREATE OR REPLACE FUNCTION public.invalidate_rescue_evidence(
  target uuid, cause text, lost_return boolean DEFAULT false
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  r public.textbook_lesson_rescues%ROWTYPE;
  next_state text;
BEGIN
  SELECT * INTO r FROM public.textbook_lesson_rescues WHERE id=target FOR UPDATE;
  IF NOT FOUND OR r.state IN ('declined','cancelled','dismissed','review') THEN RETURN; END IF;
  next_state := CASE
    WHEN r.approved_at IS NOT NULL THEN 'review'
    WHEN NOT EXISTS (SELECT FROM public.textbook_lesson_rescue_sources WHERE rescue_id=target AND valid) THEN 'cancelled'
    WHEN lost_return AND r.state='passed' THEN 'cancelled'
    WHEN lost_return THEN 'checking'
    ELSE r.state END;
  -- A completed older case can need review while a new episode is open.
  UPDATE public.textbook_lesson_rescues SET revision=revision+1, state=next_state, reason=cause,
    return_day=CASE WHEN lost_return AND approved_at IS NULL THEN NULL ELSE return_day END,
    return_session=CASE WHEN lost_return AND approved_at IS NULL THEN NULL ELSE return_session END,
    manual_return=CASE WHEN lost_return AND approved_at IS NULL THEN false ELSE manual_return END,
    assessment=CASE WHEN next_state='checking' THEN NULL ELSE assessment END,
    assessed_at=CASE WHEN next_state='checking' THEN NULL ELSE assessed_at END,
    practice=CASE WHEN next_state IN ('checking','cancelled') THEN NULL ELSE practice END
    WHERE id=target;
  INSERT INTO public.textbook_lesson_rescue_events(rescue_id,school_id,revision,action,detail)
    VALUES(target,r.school_id,r.revision+1,cause,jsonb_build_object('from',r.state,'state',next_state));
END $$;

CREATE OR REPLACE FUNCTION public.rescue_attendance_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  target uuid;
  removed boolean;
BEGIN
  IF TG_OP='UPDATE' AND
    (OLD.school_id,OLD.id,OLD.student_enrollment_id,OLD.attendance_date,OLD.deleted_at,OLD.morning_status,OLD.afternoon_status)
    IS NOT DISTINCT FROM
    (NEW.school_id,NEW.id,NEW.student_enrollment_id,NEW.attendance_date,NEW.deleted_at,NEW.morning_status,NEW.afternoon_status)
    THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' AND OLD.school_id=1 AND OLD.deleted_at IS NULL THEN
    removed := TG_OP='DELETE' OR NEW.deleted_at IS NOT NULL OR
      (OLD.id,OLD.school_id,OLD.student_enrollment_id,OLD.attendance_date)
      IS DISTINCT FROM (NEW.id,NEW.school_id,NEW.student_enrollment_id,NEW.attendance_date);
    IF removed OR (OLD.morning_status,OLD.afternoon_status) IS DISTINCT FROM (NEW.morning_status,NEW.afternoon_status) THEN
      FOR target IN UPDATE public.textbook_lesson_rescue_sources
        SET valid=false WHERE attendance_id=OLD.id AND valid AND (removed OR
          CASE session WHEN 'morning' THEN NEW.morning_status ELSE NEW.afternoon_status END IS DISTINCT FROM 'absent')
        RETURNING rescue_id
      LOOP PERFORM public.invalidate_rescue_evidence(target,'absence_changed'); END LOOP;
      -- Before the first check the phone may already have cached a return.
      -- Invalidate that revision even if a later correction restores the same mark.
      FOR target IN SELECT r.id FROM public.textbook_lesson_rescues r
        WHERE r.school_id=OLD.school_id AND r.enrollment_id=OLD.student_enrollment_id
          AND r.state='checking' AND r.return_day IS NULL
          AND EXISTS (
            SELECT FROM public.textbook_lesson_rescue_sources s
            JOIN public.textbook_deliveries d ON d.id=s.delivery_id
            WHERE s.rescue_id=r.id AND s.valid AND (
              (d.school_date < OLD.attendance_date AND OLD.morning_status IN ('present','late')
                AND (removed OR COALESCE(NEW.morning_status IN ('present','late'),false)=false))
              OR ((d.school_date < OLD.attendance_date OR
                  (d.school_date=OLD.attendance_date AND s.session='morning'))
                AND OLD.afternoon_status IN ('present','late')
                AND (removed OR COALESCE(NEW.afternoon_status IN ('present','late'),false)=false))
            )
          )
      LOOP PERFORM public.invalidate_rescue_evidence(target,'return_changed',true); END LOOP;
      FOR target IN SELECT id FROM public.textbook_lesson_rescues
        WHERE school_id=OLD.school_id AND enrollment_id=OLD.student_enrollment_id AND return_day=OLD.attendance_date
          AND NOT manual_return AND (removed OR COALESCE(
            CASE return_session WHEN 'morning' THEN NEW.morning_status ELSE NEW.afternoon_status END
            IN ('present','late'),false)=false)
      LOOP PERFORM public.invalidate_rescue_evidence(target,'return_changed',true); END LOOP;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.school_id=1 AND NEW.deleted_at IS NULL THEN
    UPDATE public.textbook_lesson_rescues SET manual_return=false
      WHERE school_id=NEW.school_id AND enrollment_id=NEW.student_enrollment_id AND return_day=NEW.attendance_date
        AND manual_return AND CASE return_session WHEN 'morning' THEN NEW.morning_status ELSE NEW.afternoon_status END
          IN ('present','late');
    FOR target IN SELECT id FROM public.textbook_lesson_rescues
      WHERE school_id=NEW.school_id AND enrollment_id=NEW.student_enrollment_id AND return_day=NEW.attendance_date
        AND manual_return AND CASE return_session WHEN 'morning' THEN NEW.morning_status ELSE NEW.afternoon_status END
          IS NOT NULL AND CASE return_session WHEN 'morning' THEN NEW.morning_status ELSE NEW.afternoon_status END
          NOT IN ('present','late')
    LOOP PERFORM public.invalidate_rescue_evidence(target,'return_changed',true); END LOOP;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS rescue_mark_changed ON public.daily_attendance;
CREATE TRIGGER rescue_mark_changed AFTER INSERT OR UPDATE OR DELETE ON public.daily_attendance
  FOR EACH ROW EXECUTE FUNCTION public.rescue_attendance_change();

CREATE OR REPLACE FUNCTION public.rescue_vote_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE target uuid;
BEGIN
  FOR target IN UPDATE public.textbook_lesson_rescue_sources s SET valid=false
    FROM public.textbook_lesson_rescues r WHERE s.delivery_id=NEW.delivery_id AND s.valid
      AND r.id=s.rescue_id AND r.enrollment_id=NEW.enrollment_id
    RETURNING s.rescue_id
  LOOP PERFORM public.invalidate_rescue_evidence(target,'vote_conflict'); END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS rescue_answer_changed ON public.class_vote_responses;
CREATE TRIGGER rescue_answer_changed AFTER INSERT OR UPDATE ON public.class_vote_responses
  FOR EACH ROW WHEN (NEW.response IN ('A','B','C','D')) EXECUTE FUNCTION public.rescue_vote_change();
