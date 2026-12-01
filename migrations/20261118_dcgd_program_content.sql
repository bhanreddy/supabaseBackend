-- The release baseline already supplies the global DCGD program catalog.
BEGIN;

CREATE TABLE IF NOT EXISTS public.dcgd_program_content (
    id              SERIAL PRIMARY KEY,
    program_id      INTEGER NOT NULL REFERENCES public.dcgd_programs(id) ON DELETE CASCADE,
    title           TEXT NOT NULL,
    link_url        TEXT,
    pdf_url         TEXT,
    image_url       TEXT,
    content_body    TEXT,
    display_order   INTEGER NOT NULL DEFAULT 0,
    is_active       BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dcgd_content_program_order ON public.dcgd_program_content (program_id, display_order);
CREATE INDEX IF NOT EXISTS idx_dcgd_content_active ON public.dcgd_program_content (is_active) WHERE is_active = true;

DROP TRIGGER IF EXISTS trg_dcgd_content_updated ON public.dcgd_program_content;
CREATE TRIGGER trg_dcgd_content_updated
    BEFORE UPDATE ON public.dcgd_program_content
    FOR EACH ROW EXECUTE FUNCTION public.update_timestamp();

ALTER TABLE public.dcgd_program_content ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dcgd_program_content FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.dcgd_program_content TO authenticated, service_role;
GRANT USAGE, SELECT ON SEQUENCE public.dcgd_program_content_id_seq TO authenticated, service_role;

DROP POLICY IF EXISTS dcgd_content_super_admin_all ON public.dcgd_program_content;
CREATE POLICY dcgd_content_super_admin_all ON public.dcgd_program_content
    FOR ALL
    USING (auth.role() = 'service_role' OR public.is_super_admin())
    WITH CHECK (auth.role() = 'service_role' OR public.is_super_admin());

DROP POLICY IF EXISTS dcgd_content_student_read_active ON public.dcgd_program_content;
CREATE POLICY dcgd_content_student_read_active ON public.dcgd_program_content
    FOR SELECT
    USING (
        auth.role() = 'service_role'
        OR public.is_super_admin()
        OR (is_active = true AND public.auth_has_role(ARRAY['student']::text[]))
    );

COMMIT;
