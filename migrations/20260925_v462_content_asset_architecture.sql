-- ==============================================================================
-- MIGRATION: 20260925_v462_content_asset_architecture.sql
-- DESCRIPTION: Production-grade Content Asset Platform Schema
-- AUTHOR: NEXMAXX Principal Architect
-- DATE: 2026-09-25
-- ==============================================================================

-- 1. CORE CONTENT ASSETS TABLE (Section 5)
CREATE TABLE IF NOT EXISTS public.content_assets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE, -- NULL = Global NexSyrus Curriculum Content
    title VARCHAR(255) NOT NULL,
    description TEXT,
    asset_type VARCHAR(30) NOT NULL 
        CHECK (asset_type IN ('PDF', 'IMAGE', 'WORKSHEET', 'ANSWER_KEY', 'VIDEO', 'AUDIO', 'DOCUMENT', 'THUMBNAIL', 'INTERACTIVE')),
    mime_type VARCHAR(100) NOT NULL,
    original_filename VARCHAR(255) NOT NULL,
    storage_bucket VARCHAR(100) NOT NULL DEFAULT 'nexsyrus-content-private',
    storage_key VARCHAR(500) NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    status VARCHAR(30) NOT NULL DEFAULT 'UPLOADING' 
        CHECK (status IN ('UPLOADING', 'PROCESSING', 'READY', 'PUBLISHED', 'ARCHIVED', 'UPLOAD_FAILED', 'PROCESSING_FAILED', 'QUARANTINED')),
    file_size_bytes BIGINT NOT NULL DEFAULT 0,
    checksum_sha256 VARCHAR(64),
    width INTEGER,
    height INTEGER,
    duration_seconds NUMERIC(8,2),
    page_count INTEGER,
    visibility VARCHAR(30) NOT NULL DEFAULT 'SCHOOL' 
        CHECK (visibility IN ('PUBLIC', 'AUTHENTICATED', 'SCHOOL', 'ROLE', 'CLASS', 'SECTION', 'ASSIGNED_STUDENT', 'INTERNAL')),
    offline_allowed BOOLEAN NOT NULL DEFAULT true,
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    academic_year_id UUID,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    published_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ca_school_status 
ON public.content_assets(school_id, status);

CREATE INDEX IF NOT EXISTS idx_ca_asset_type 
ON public.content_assets(asset_type, status);

CREATE INDEX IF NOT EXISTS idx_ca_storage_key 
ON public.content_assets(storage_key);

-- 2. ASSET VARIANTS TABLE (Section 7)
CREATE TABLE IF NOT EXISTS public.content_asset_variants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    asset_id UUID NOT NULL REFERENCES public.content_assets(id) ON DELETE CASCADE,
    variant_type VARCHAR(30) NOT NULL 
        CHECK (variant_type IN ('ORIGINAL', 'THUMBNAIL', 'MOBILE', 'TABLET', 'DESKTOP', 'LOW_BANDWIDTH', 'PRINT', 'VIDEO_360P', 'VIDEO_480P', 'VIDEO_720P', 'POSTER', 'PREVIEW', 'AUDIO_ONLY')),
    mime_type VARCHAR(100) NOT NULL,
    format VARCHAR(20) NOT NULL,
    storage_key VARCHAR(500) NOT NULL,
    file_size_bytes BIGINT NOT NULL,
    width INTEGER,
    height INTEGER,
    bitrate INTEGER,
    quality INTEGER,
    checksum_sha256 VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_asset_variant UNIQUE (asset_id, variant_type)
);

CREATE INDEX IF NOT EXISTS idx_cav_asset_id 
ON public.content_asset_variants(asset_id);

-- 3. ASSET BINDINGS TABLE (Section 8)
CREATE TABLE IF NOT EXISTS public.content_asset_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER REFERENCES public.schools(id) ON DELETE CASCADE,
    asset_id UUID NOT NULL REFERENCES public.content_assets(id) ON DELETE CASCADE,
    entity_type VARCHAR(30) NOT NULL 
        CHECK (entity_type IN ('CURRICULUM', 'UNIT', 'CHAPTER', 'LESSON', 'ACTIVITY', 'COMPETENCY', 'ASSESSMENT', 'QUESTION', 'HOMEWORK', 'REMEDIATION', 'ACADEMIC_PLAN')),
    entity_id UUID NOT NULL,
    purpose VARCHAR(40) NOT NULL 
        CHECK (purpose IN ('EXPLANATION', 'PRACTICE', 'REFERENCE', 'WORKSHEET', 'ANSWER_KEY', 'VIDEO', 'ILLUSTRATION', 'ASSESSMENT_RESOURCE', 'REMEDIATION_RESOURCE')),
    sequence INTEGER NOT NULL DEFAULT 1,
    required BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_asset_entity_purpose UNIQUE (asset_id, entity_type, entity_id, purpose)
);

CREATE INDEX IF NOT EXISTS idx_cab_entity 
ON public.content_asset_bindings(entity_type, entity_id, purpose);

CREATE INDEX IF NOT EXISTS idx_cab_asset 
ON public.content_asset_bindings(asset_id);

-- 4. ACCESS CONTROL RULES TABLE (Section 23)
CREATE TABLE IF NOT EXISTS public.content_access_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    asset_id UUID NOT NULL REFERENCES public.content_assets(id) ON DELETE CASCADE,
    scope_type VARCHAR(30) NOT NULL 
        CHECK (scope_type IN ('PUBLIC', 'AUTHENTICATED', 'SCHOOL', 'ROLE', 'CLASS', 'SECTION', 'ASSIGNED_STUDENT', 'INTERNAL')),
    role_id VARCHAR(50), -- 'admin', 'teacher', 'staff', 'student'
    class_id UUID REFERENCES public.classes(id) ON DELETE CASCADE,
    section_id UUID REFERENCES public.sections(id) ON DELETE CASCADE,
    student_id UUID REFERENCES public.students(id) ON DELETE CASCADE,
    can_view BOOLEAN NOT NULL DEFAULT true,
    can_download BOOLEAN NOT NULL DEFAULT true,
    can_print BOOLEAN NOT NULL DEFAULT false,
    can_share BOOLEAN NOT NULL DEFAULT false,
    starts_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_car_school_asset 
ON public.content_access_rules(school_id, asset_id, scope_type);

-- 5. PROCESSING JOBS TABLE (Section 37)
CREATE TABLE IF NOT EXISTS public.content_processing_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    asset_id UUID NOT NULL REFERENCES public.content_assets(id) ON DELETE CASCADE,
    job_type VARCHAR(40) NOT NULL 
        CHECK (job_type IN ('IMAGE_COMPRESS', 'PDF_OPTIMIZE', 'PDF_PREVIEW', 'VIDEO_TRANSCODE', 'VIDEO_HLS', 'CHECKSUM', 'MALWARE_SCAN')),
    status VARCHAR(30) NOT NULL DEFAULT 'QUEUED' 
        CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
    attempt_number INTEGER NOT NULL DEFAULT 1,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    error_code VARCHAR(50),
    error_message TEXT,
    processor_version VARCHAR(20) NOT NULL DEFAULT 'v1.0',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cpj_asset_status 
ON public.content_processing_jobs(asset_id, status);

-- 6. DOWNLOAD EVENTS / TELEMETRY TABLE (Section 36, 38)
CREATE TABLE IF NOT EXISTS public.content_download_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
    asset_id UUID NOT NULL REFERENCES public.content_assets(id) ON DELETE CASCADE,
    variant_type VARCHAR(30),
    user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    student_id UUID REFERENCES public.students(id) ON DELETE SET NULL,
    client_type VARCHAR(30) DEFAULT 'MOBILE_APP',
    bytes_downloaded BIGINT DEFAULT 0,
    is_offline_sync BOOLEAN DEFAULT false,
    ip_address VARCHAR(45),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cde_school_student 
ON public.content_download_events(school_id, student_id, created_at DESC);
