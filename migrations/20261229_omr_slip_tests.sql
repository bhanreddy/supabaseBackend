-- Run before deploying the OMR routes. No existing marks or keys are changed.
INSERT INTO omr_templates (school_id, name, code, total_questions, options_per_question,
  is_system, answer_type, bubble_geometry, markers_geometry)
SELECT id, 'Slip Test 25-Question MCQ (4 Options)', 'A4_25Q_4OPT_V1', 25, 4, TRUE,
  'mcq_single', '{"columns":2,"questions_per_column":13,"bubble_radius":24,"option_spacing":106,"question_spacing":108}',
  '{"marker_size":48,"quiet_zone":60,"type":"square"}'
FROM schools
ON CONFLICT (school_id, code) WHERE deleted_at IS NULL DO NOTHING;

INSERT INTO omr_template_versions (school_id, template_id, version, geometry)
SELECT school_id, id, 1, jsonb_build_object('bubble_geometry', bubble_geometry,
 'markers_geometry', markers_geometry, 'total_questions',25,'options_per_question',4,'answer_type',answer_type)
FROM omr_templates WHERE code='A4_25Q_4OPT_V1' AND deleted_at IS NULL
ON CONFLICT (template_id,version) DO NOTHING;

ALTER TABLE omr_scans
  ADD COLUMN IF NOT EXISTS answer_key_id uuid REFERENCES omr_answer_keys(id),
  ADD COLUMN IF NOT EXISTS raw_capture jsonb,
  ADD COLUMN IF NOT EXISTS approval_required boolean NOT NULL DEFAULT false;
ALTER TABLE omr_scan_answers ADD COLUMN IF NOT EXISTS evidence_crop text;
ALTER TABLE omr_settings ADD COLUMN IF NOT EXISTS require_pass_change_approval boolean NOT NULL DEFAULT false;
-- Historical scans stay readable. Ambiguous legacy keys must be reconciled before posting.
UPDATE omr_scans s SET answer_key_id = k.id
FROM omr_answer_keys k WHERE s.omr_exam_id=k.omr_exam_id AND s.school_id=k.school_id
 AND s.answer_key_id IS NULL AND k.status='published' AND k.published_at<=s.created_at
 AND NOT EXISTS (SELECT 1 FROM omr_answer_keys newer WHERE newer.omr_exam_id=k.omr_exam_id
   AND newer.id<>k.id AND newer.published_at>=k.published_at AND newer.published_at<=s.created_at);
CREATE OR REPLACE FUNCTION omr_keep_original_scan() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.raw_capture IS NOT NULL AND NEW.raw_capture IS DISTINCT FROM OLD.raw_capture THEN
    RAISE EXCEPTION 'Original OMR capture is immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS omr_original_scan ON omr_scans;
CREATE TRIGGER omr_original_scan BEFORE UPDATE OF raw_capture ON omr_scans
FOR EACH ROW EXECUTE FUNCTION omr_keep_original_scan();

-- Repair only unused draft slip configurations. Published papers and saved evidence
-- need a human decision. Never truncate a key, move a scan, or change a mark.
UPDATE omr_exams oe SET template_id=target.id, updated_at=now()
FROM exam_subjects es JOIN exams e ON e.id=es.exam_id AND e.school_id=es.school_id
JOIN omr_templates target ON target.school_id=es.school_id
  AND target.code='A4_25Q_4OPT_V1' AND target.deleted_at IS NULL
WHERE oe.school_id=es.school_id AND oe.exam_subject_id=es.id AND oe.deleted_at IS NULL
  AND e.exam_type='slip_test' AND es.assessment_schema='consolidated' AND es.max_marks=25
  AND es.deleted_at IS NULL AND e.deleted_at IS NULL AND e.results_published IS NOT TRUE
  AND oe.status='draft' AND oe.positive_marks_per_question=1 AND oe.blank_marks_per_question=0
  AND EXISTS (SELECT 1 FROM omr_templates t WHERE t.id=oe.template_id AND t.school_id=oe.school_id
    AND t.total_questions=50 AND t.options_per_question=4)
  AND NOT EXISTS (SELECT 1 FROM omr_scans s WHERE s.omr_exam_id=oe.id)
  AND NOT EXISTS (SELECT 1 FROM omr_answer_keys k LEFT JOIN omr_answer_key_questions q ON q.answer_key_id=k.id
    WHERE k.omr_exam_id=oe.id AND (k.status<>'draft' OR q.question_number NOT BETWEEN 1 AND 25
      OR q.correct_option NOT IN ('A','B','C','D') OR q.weightage<>1));
