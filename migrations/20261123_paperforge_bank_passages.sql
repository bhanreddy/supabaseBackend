CREATE TABLE public.paperforge_bank_passages (
  id uuid PRIMARY KEY,
  bank_id uuid NOT NULL REFERENCES public.paperforge_banks(id),
  external_code text NOT NULL CHECK (external_code ~ '^[A-Za-z0-9._-]{1,100}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  kind text NOT NULL CHECK (kind IN ('seen_prose','seen_poetry','unseen_prose','unseen_poetry','data','grammar','editing','cloze','vocabulary')),
  body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 16000),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  provenance jsonb NOT NULL CHECK (jsonb_typeof(provenance) = 'object'),
  UNIQUE (bank_id, id),
  UNIQUE (bank_id, external_code),
  UNIQUE (bank_id, checksum)
);

ALTER TABLE public.paperforge_bank_questions ADD COLUMN passage_id uuid;
ALTER TABLE public.paperforge_bank_questions ADD CONSTRAINT paperforge_question_passage_bank
  FOREIGN KEY (bank_id, passage_id) REFERENCES public.paperforge_bank_passages(bank_id, id);
CREATE INDEX paperforge_question_passage
  ON public.paperforge_bank_questions(bank_id, passage_id) WHERE passage_id IS NOT NULL;

CREATE TRIGGER paperforge_bank_passages_immutable
  BEFORE UPDATE OR DELETE ON public.paperforge_bank_passages
  FOR EACH ROW EXECUTE FUNCTION public.paperforge_bank_immutable();
ALTER TABLE public.paperforge_bank_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paperforge_bank_passages FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.paperforge_bank_passages FROM PUBLIC, anon, authenticated;
