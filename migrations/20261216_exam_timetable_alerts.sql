-- One job per published/withdrawn timetable revision and one reminder per
-- exam day. Keep a cancellation snapshot even when the exam itself is deleted.
CREATE TABLE IF NOT EXISTS public.exam_timetable_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  exam_id uuid NOT NULL,
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('PUBLISHED', 'CANCELLED', 'REMINDER')),
  exam_date date,
  cancellation jsonb,
  due_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','SKIPPED','FAILED')),
  attempts integer NOT NULL DEFAULT 0,
  failure_reason text,
  sent_at timestamptz,
  CHECK ((kind = 'REMINDER') = (exam_date IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS exam_timetable_alert_version
  ON public.exam_timetable_alerts (school_id, exam_id, kind, version) WHERE exam_date IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS exam_timetable_alert_day
  ON public.exam_timetable_alerts (school_id, exam_id, exam_date) WHERE exam_date IS NOT NULL;
CREATE INDEX IF NOT EXISTS exam_timetable_alert_due
  ON public.exam_timetable_alerts (due_at) WHERE status = 'PENDING';
ALTER TABLE public.exam_timetable_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.exam_timetable_alerts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.exam_timetable_alerts TO service_role;

-- Cover already published timetables without replaying announcements or
-- reminders that were already due under the old per-paper schedule.
INSERT INTO public.exam_timetable_alerts (school_id, exam_id, version, kind, exam_date, due_at)
SELECT e.school_id, e.id, e.timetable_published_version, 'REMINDER', p.exam_date,
  (p.exam_date - 1 + COALESCE(MIN(p.start_time), time '09:00')) AT TIME ZONE 'Asia/Kolkata'
FROM public.exams e
JOIN public.exam_subjects p ON p.school_id = e.school_id AND p.exam_id = e.id
WHERE e.deleted_at IS NULL AND p.deleted_at IS NULL AND e.timetable_published
  AND e.status NOT IN ('cancelled', 'completed') AND p.exam_date > (now() AT TIME ZONE 'Asia/Kolkata')::date
GROUP BY e.school_id, e.id, e.timetable_published_version, p.exam_date
HAVING (p.exam_date - 1 + COALESCE(MIN(p.start_time), time '09:00')) AT TIME ZONE 'Asia/Kolkata' > now()
ON CONFLICT DO NOTHING;
