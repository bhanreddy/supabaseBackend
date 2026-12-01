CREATE FUNCTION public.paperforge_earliest_exam_year(origins jsonb)
RETURNS smallint
LANGUAGE sql
IMMUTABLE PARALLEL SAFE STRICT
SET search_path = pg_catalog
AS $$
  SELECT min(CASE
    WHEN entry->>'exam_date' ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
    THEN left(entry->>'exam_date', 4)::smallint
  END)
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(origins) = 'array' THEN origins ELSE '[]'::jsonb END
  ) AS origin(entry);
$$;

ALTER TABLE public.paperforge_bank_questions
  ADD COLUMN exam_year smallint GENERATED ALWAYS AS (
    public.paperforge_earliest_exam_year(document #> '{metadata,bank,teacherMetadata,exam_origins}')
  ) STORED;

COMMENT ON COLUMN public.paperforge_bank_questions.exam_year IS
  'Earliest verified exam year recorded in the question source metadata. NULL for questions without a dated exam source.';
