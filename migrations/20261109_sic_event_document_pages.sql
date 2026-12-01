BEGIN;

CREATE TABLE public.sic_event_document_pages (
    school_id integer NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    document_id uuid NOT NULL REFERENCES public.event_documents(id) ON DELETE CASCADE,
    document_version integer NOT NULL CHECK (document_version > 0),
    location_kind text NOT NULL CHECK (location_kind IN ('page', 'section')),
    page_number integer NOT NULL CHECK (page_number BETWEEN 1 AND 200),
    body text NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
    search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, body)) STORED,
    PRIMARY KEY (school_id, document_id, document_version, page_number)
);

CREATE INDEX sic_event_document_pages_search ON public.sic_event_document_pages USING gin (search_vector);
ALTER TABLE public.sic_event_document_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sic_event_document_pages FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.sic_event_document_pages FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.sic_event_document_pages TO service_role;
CREATE POLICY sic_event_document_pages_backend ON public.sic_event_document_pages TO service_role USING (true) WITH CHECK (true);

COMMIT;
