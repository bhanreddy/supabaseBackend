CREATE TABLE IF NOT EXISTS public.diary_attachment_uploads (
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    storage_path TEXT NOT NULL,
    uploaded_by UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (school_id, storage_path)
);

ALTER TABLE public.diary_attachment_uploads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.diary_attachment_uploads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.diary_attachment_uploads TO service_role;
