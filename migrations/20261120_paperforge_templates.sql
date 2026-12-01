CREATE TABLE public.paperforge_bank_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_id uuid NOT NULL REFERENCES public.paperforge_banks(id),
  concept_key text NOT NULL,
  name text NOT NULL,
  parent_id uuid,
  UNIQUE (bank_id, id),
  UNIQUE (bank_id, concept_key),
  FOREIGN KEY (bank_id, parent_id) REFERENCES public.paperforge_bank_topics(bank_id, id)
);

CREATE UNIQUE INDEX paperforge_question_bank_identity ON public.paperforge_bank_questions(bank_id, id);
CREATE TABLE public.paperforge_bank_question_topics (
  question_id uuid PRIMARY KEY,
  bank_id uuid NOT NULL,
  topic_id uuid NOT NULL,
  FOREIGN KEY (bank_id, question_id) REFERENCES public.paperforge_bank_questions(bank_id, id),
  FOREIGN KEY (bank_id, topic_id) REFERENCES public.paperforge_bank_topics(bank_id, id)
);
CREATE INDEX paperforge_topic_inventory ON public.paperforge_bank_question_topics(bank_id, topic_id);

-- Import only explicit parent IDs. Prerequisite links are not a taxonomy.
CREATE FUNCTION public.paperforge_index_bank_topics(target_bank uuid) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE source_map jsonb; concepts jsonb; expected integer; indexed integer;
BEGIN
  SELECT provenance #> '{companions,concept_map.json}' INTO source_map
  FROM paperforge_banks WHERE id = target_bank;
  IF source_map IS NULL THEN RETURN; END IF;

  -- Current bundles use several explicit shapes for the same concept metadata.
  SELECT jsonb_agg(jsonb_build_object(
    'concept_id', coalesce(data->>'concept_id', data->>'id', objective_key),
    'topic', coalesce(data->>'topic', data->>'title', data->>'label', data->>'objective'),
    'parent_concept_id', coalesce(data->>'parent_concept_id', data->>'parent_id')
  )) INTO concepts
  FROM (
    SELECT value AS data, NULL::text AS objective_key FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(source_map) = 'array' THEN source_map
           WHEN jsonb_typeof(source_map->'concepts') = 'array' THEN source_map->'concepts'
           ELSE '[]'::jsonb END
    )
    UNION ALL
    SELECT value, key FROM jsonb_each(
      CASE WHEN jsonb_typeof(source_map->'objectives') = 'object' THEN source_map->'objectives'
           ELSE '{}'::jsonb END
    )
  ) entries;
  IF concepts IS NULL THEN RETURN; END IF;
  expected := jsonb_array_length(concepts);
  INSERT INTO paperforge_bank_topics(bank_id, concept_key, name)
  SELECT target_bank, trim(concept_id), trim(topic)
  FROM jsonb_to_recordset(concepts) AS c(concept_id text, topic text)
  WHERE nullif(trim(concept_id), '') IS NOT NULL AND nullif(trim(topic), '') IS NOT NULL
  ON CONFLICT (bank_id, concept_key) DO NOTHING;
  WITH RECURSIVE source AS (
    SELECT trim(concept_id) AS key, nullif(trim(parent_concept_id), '') AS parent
    FROM jsonb_to_recordset(concepts) AS c(concept_id text, parent_concept_id text)
  ), tree AS (
    SELECT key, parent FROM source WHERE parent IS NULL
    UNION
    SELECT child.key, child.parent FROM source child JOIN tree ON tree.key = child.parent
  )
  SELECT count(DISTINCT key) INTO indexed FROM tree;
  IF indexed <> expected OR
     (SELECT count(*) FROM paperforge_bank_topics WHERE bank_id = target_bank) <> expected THEN
    RAISE EXCEPTION 'Invalid PaperForge concept map for bank %', target_bank;
  END IF;

  UPDATE paperforge_bank_topics child SET parent_id = parent.id
  FROM jsonb_to_recordset(concepts) AS c(concept_id text, parent_concept_id text)
  JOIN paperforge_bank_topics parent ON parent.bank_id = target_bank
    AND parent.concept_key = trim(c.parent_concept_id)
  WHERE child.bank_id = target_bank AND child.concept_key = trim(c.concept_id)
    AND child.parent_id IS DISTINCT FROM parent.id;

  INSERT INTO paperforge_bank_question_topics(question_id, bank_id, topic_id)
  SELECT q.id, q.bank_id, t.id
  FROM paperforge_bank_questions q JOIN paperforge_bank_topics t
    ON t.bank_id = q.bank_id AND t.concept_key = trim(q.document #>> '{metadata,bank,teacherMetadata,primary_concept}')
  WHERE q.bank_id = target_bank
  ON CONFLICT (question_id) DO NOTHING;
END $$;

CREATE UNIQUE INDEX paperforge_classes_tenant_identity ON public.classes(school_id, id);
CREATE UNIQUE INDEX paperforge_subjects_tenant_identity ON public.subjects(school_id, id);
ALTER TABLE public.paperforge_school_banks
  ADD COLUMN class_id uuid,
  ADD COLUMN subject_id uuid,
  ADD CHECK ((class_id IS NULL) = (subject_id IS NULL)),
  ADD FOREIGN KEY (school_id, class_id) REFERENCES public.classes(school_id, id),
  ADD FOREIGN KEY (school_id, subject_id) REFERENCES public.subjects(school_id, id);
CREATE INDEX paperforge_mapped_banks ON public.paperforge_school_banks(school_id, class_id, subject_id) WHERE active;

CREATE FUNCTION public.paperforge_match_school_banks(target_bank uuid DEFAULT NULL) RETURNS void
LANGUAGE sql SET search_path = public, pg_temp AS $$
  UPDATE paperforge_school_banks a SET class_id = matched.class_id, subject_id = matched.subject_id
  FROM (
    SELECT assignment.school_id, assignment.bank_id, (array_agg(DISTINCT c.id))[1] AS class_id,
           (array_agg(DISTINCT s.id))[1] AS subject_id
    FROM paperforge_school_banks assignment
    JOIN paperforge_banks b ON b.id = assignment.bank_id
    JOIN classes c ON c.school_id = assignment.school_id AND c.deleted_at IS NULL
      AND regexp_replace(lower(trim(normalize(c.name, NFKC))), '^(class|grade|standard)[[:space:]]*', '') =
          regexp_replace(lower(trim(normalize(b.class_level, NFKC))), '^(class|grade|standard)[[:space:]]*', '')
    JOIN subjects s ON s.school_id = assignment.school_id AND s.deleted_at IS NULL
      AND regexp_replace(lower(trim(normalize(s.name, NFKC))), '[[:space:]]+', ' ', 'g') =
          regexp_replace(lower(trim(normalize(b.subject, NFKC))), '[[:space:]]+', ' ', 'g')
    WHERE assignment.class_id IS NULL AND (target_bank IS NULL OR b.id = target_bank)
    GROUP BY assignment.school_id, assignment.bank_id
    HAVING count(DISTINCT c.id) = 1 AND count(DISTINCT s.id) = 1
  ) matched
  WHERE a.school_id = matched.school_id AND a.bank_id = matched.bank_id AND a.class_id IS NULL
$$;

CREATE TABLE public.paperforge_format_presets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id),
  created_by uuid NOT NULL REFERENCES public.users(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  format jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, id)
);
CREATE UNIQUE INDEX paperforge_active_preset_name ON public.paperforge_format_presets(school_id, lower(name)) WHERE archived_at IS NULL;

CREATE TABLE public.paperforge_paper_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id integer NOT NULL REFERENCES public.schools(id),
  created_by uuid NOT NULL REFERENCES public.users(id),
  academic_year_id uuid NOT NULL REFERENCES public.academic_years(id),
  class_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  exam_title text NOT NULL CHECK (length(exam_title) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Submitted','Returned','Generated')),
  scope jsonb NOT NULL,
  preset_id uuid NOT NULL,
  preset_revision integer NOT NULL CHECK (preset_revision > 0),
  preset_name text NOT NULL,
  format jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  version_count integer NOT NULL DEFAULT 0 CHECK (version_count >= 0),
  return_reason text,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'Generated') = (version_count > 0)),
  UNIQUE (school_id, id),
  FOREIGN KEY (school_id, class_id) REFERENCES public.classes(school_id, id),
  FOREIGN KEY (school_id, subject_id) REFERENCES public.subjects(school_id, id),
  FOREIGN KEY (school_id, preset_id) REFERENCES public.paperforge_format_presets(school_id, id)
);
CREATE INDEX paperforge_staff_templates ON public.paperforge_paper_templates(school_id, created_by, updated_at DESC, id DESC);
CREATE INDEX paperforge_admin_template_queue ON public.paperforge_paper_templates(school_id, status, updated_at DESC, id DESC);

ALTER TABLE public.generated_papers
  ADD COLUMN template_id uuid,
  ADD COLUMN template_revision integer,
  ADD COLUMN template_version integer,
  ADD COLUMN question_fingerprint text,
  ADD FOREIGN KEY (school_id, template_id) REFERENCES public.paperforge_paper_templates(school_id, id),
  ADD CHECK (
    (template_id IS NULL AND template_revision IS NULL AND template_version IS NULL AND question_fingerprint IS NULL)
    OR (template_id IS NOT NULL AND template_revision IS NOT NULL AND template_revision > 0
      AND template_version IS NOT NULL AND template_version > 0 AND question_fingerprint IS NOT NULL
      AND question_fingerprint ~ '^[a-f0-9]{64}$' AND coalesce(blueprint->>'source', '') = 'question_bank')
  );
CREATE UNIQUE INDEX paperforge_template_versions ON public.generated_papers(school_id, template_id, template_version) WHERE template_id IS NOT NULL;
CREATE UNIQUE INDEX paperforge_template_question_sets ON public.generated_papers(school_id, template_id, question_fingerprint) WHERE template_id IS NOT NULL;

ALTER TABLE public.paperforge_bank_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_question_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_format_presets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_paper_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_topics FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_question_topics FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_format_presets FORCE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_paper_templates FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paperforge_bank_topics, public.paperforge_bank_question_topics,
  public.paperforge_format_presets, public.paperforge_paper_templates FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.paperforge_index_bank_topics(uuid), public.paperforge_match_school_banks(uuid)
  FROM PUBLIC, anon, authenticated;

SELECT public.paperforge_index_bank_topics(id) FROM public.paperforge_banks;
SELECT public.paperforge_match_school_banks();
