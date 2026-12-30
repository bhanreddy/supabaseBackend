-- Apply after the remediation engine migration. No historical rows are updated.
ALTER TABLE public.remediation_recommendations ALTER COLUMN mastery_score_at_creation DROP NOT NULL;
