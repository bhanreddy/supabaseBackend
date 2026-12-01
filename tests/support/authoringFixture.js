import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createCurriculumAuthoringService } from '../../services/curriculum/curriculumAuthoringService.js';
import { createChapterPresenceService } from '../../services/curriculum/chapterPresenceService.js';

const requireFromRoot = createRequire(import.meta.url);
const { PGlite } = requireFromRoot('@electric-sql/pglite');

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationSql = ['20260929_content_document_revisions.sql', '20260930_nexmaxx_authoring_hardening.sql', '20260930_nexmaxx_release_manifests.sql','20260930_nexmaxx_book_revisions.sql','20260930_nexmaxx_resource_revisions.sql','20260930_nexmaxx_control_workflow.sql','20260930_nexmaxx_artifact_invariants.sql','20260930_nexmaxx_asset_replication.sql']
  .map(name => fs.readFileSync(path.join(here, '../migrations', name), 'utf8')).join('\n');
const token = row => ({ revision: row.revision, edit_version: row.edit_version, checksum: row.checksum });

function createSql(db) {
  function compile(strings, values, params) {
    let text = '';
    strings.forEach((part, index) => {
      text += part;
      if (index >= values.length) return;
      const value = values[index];
      if (value && value.__fragment) {
        text += compile(value.strings, value.values, params);
        return;
      }
      if (value && value.__json) {
        params.push(JSON.stringify(value.value));
        text += `$${params.length}::jsonb`;
        return;
      }
      params.push(value);
      text += `$${params.length}`;
    });
    return text;
  }

  function sql(strings, ...values) {
    const params = [];
    const text = compile(strings, values, params);
    const run = db.query(text, params).then((result) => result.rows);
    run.__fragment = true;
    run.strings = strings;
    run.values = values;
    return run;
  }

  sql.json = (value) => ({ __json: true, value });
  sql.begin = async (fn) => {
    await db.exec('BEGIN');
    try {
      const result = await fn(sql);
      await db.exec('COMMIT');
      return result;
    } catch (err) {
      await db.exec('ROLLBACK');
      throw err;
    }
  };
  return sql;
}

const document = {
  version: 1,
  planVersion: 2,
  config: {
    grade: 4,
    subject: 'Mathematics',
    title: 'Chapter 1',
    unit: 'Numbers',
    theme: 'Place value',
    learningOutcomes: ['Read 4-digit numbers'],
    concepts: ['place value'],
  },
  sections: [{ id: 'start', stage: 'discover', title: 'Start', blockIds: ['block-1'] }],
  blocks: {
    'block-1': {
      id: 'block-1',
      archetypeId: 'explanation',
      curriculum: { type: 'explanation', learningOutcomeIds: ['outcome-1'] },
      semanticContent: { title: 'Place value', items: ['Thousands'] },
    },
  },
};

const authorId = '11111111-1111-4111-8111-111111111111';
const secondAuthorId = '44444444-4444-4444-8444-444444444444';
const legacySchoolUserId = '33333333-3333-4333-8333-333333333333';
const yearId = '22222222-2222-4222-8222-222222222222';
async function createFixture() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE schools (id integer PRIMARY KEY, name text);
    CREATE TABLE users (id uuid PRIMARY KEY);
    CREATE TABLE internal_users (
      id uuid PRIMARY KEY, email text, full_name text, employee_id text, role text, status text, token_version integer DEFAULT 0
    );
    CREATE TABLE academic_years (
      id uuid PRIMARY KEY, code text, start_date date, end_date date, school_id integer, deleted_at timestamptz
    );
    CREATE TABLE curriculum_products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE, name text, description text,
      board_or_framework text, curriculum_type text, default_language text, supported_languages text[],
      status text, metadata jsonb DEFAULT '{}', created_by uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), archived_at timestamptz
    );
    CREATE TABLE curriculum_versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), curriculum_product_id uuid, major int, minor int, patch int,
      version_label text, status text, based_on_version_id uuid, release_name text, release_notes text,
      checksum text, metadata jsonb DEFAULT '{}', created_by uuid, submitted_by uuid, approved_by uuid, published_by uuid,
      created_at timestamptz DEFAULT now(), submitted_at timestamptz, approved_at timestamptz, published_at timestamptz,
      superseded_at timestamptz, withdrawn_at timestamptz, updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE curriculum_offerings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), curriculum_version_id uuid, standard_grade_level text,
      canonical_subject_code text, canonical_subject_name text, subject_type text, sequence int, weekly_periods int,
      metadata jsonb DEFAULT '{}', created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE curriculum_master_units (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), offering_id uuid, code text, title text, description text,
      sequence int, estimated_periods int, metadata jsonb DEFAULT '{}', created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE curriculum_master_chapters (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), unit_id uuid, code text, title text, description text,
      sequence int, estimated_periods int, difficulty_level text, metadata jsonb DEFAULT '{}',
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE curriculum_master_lessons (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), chapter_id uuid, code text, title text, sequence int
    );
    CREATE TABLE curriculum_topics (id uuid PRIMARY KEY, title text);
    CREATE TABLE curriculum_audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid, actor_type text, school_id int, action text,
      entity_type text, entity_id uuid, before_state jsonb, after_state jsonb, reason text, request_id text,
      ip_address inet, created_at timestamptz DEFAULT now()
    );
    CREATE TABLE curriculum_publications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), curriculum_version_id uuid, published_by uuid NOT NULL,
      published_at timestamptz DEFAULT now(), checksum char(64), release_notes text
    );
    CREATE TABLE curriculum_version_snapshots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), curriculum_version_id uuid, snapshot_data jsonb,
      entity_count jsonb, checksum char(64)
    );
    CREATE TABLE curriculum_reviews (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), curriculum_version_id uuid, review_type text, reviewer_id uuid NOT NULL,
      status text, summary text, started_at timestamptz, completed_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE curriculum_review_comments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), curriculum_version_id uuid, review_id uuid, entity_type text,
      entity_id uuid, field_path text, severity text, comment text, status text, created_by uuid NOT NULL,
      resolved_by uuid, created_at timestamptz DEFAULT now(), resolved_at timestamptz, resolution_notes text
    );
    CREATE TABLE school_curriculum_assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id int, academic_year_id uuid, curriculum_product_id uuid,
      curriculum_version_id uuid, status text, effective_from date DEFAULT CURRENT_DATE, effective_until date, auto_upgrade_policy text DEFAULT 'MANUAL',assigned_by uuid, assigned_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(), UNIQUE(school_id,academic_year_id,curriculum_product_id)
    );
    CREATE TABLE curriculum_assignment_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,academic_year_id uuid,assignment_id uuid,from_version_id uuid,to_version_id uuid,action text,reason text,performed_by uuid,performed_at timestamptz DEFAULT now(),metadata jsonb DEFAULT '{}');
    CREATE TABLE school_curriculum_overrides(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,academic_year_id uuid,base_curriculum_version_id uuid,entity_type text,entity_id uuid,override_payload jsonb,base_snapshot jsonb,status text,revision int DEFAULT 1,updated_at timestamptz DEFAULT now(),UNIQUE(school_id,academic_year_id,entity_type,entity_id));
    INSERT INTO schools VALUES (1, 'Pilot'), (2, 'Other');
    INSERT INTO internal_users (id, email, full_name, employee_id, role, status) VALUES ('${authorId}', 'author@nexsyrus.test', 'Author', 'A1', 'FOUNDER', 'ACTIVE');
    INSERT INTO internal_users (id, email, full_name, employee_id, role, status) VALUES ('${secondAuthorId}', 'reviewer@nexsyrus.test', 'Second Author', 'A2', 'FOUNDER', 'ACTIVE');
    INSERT INTO users (id) VALUES ('${legacySchoolUserId}');
    INSERT INTO curriculum_publications (curriculum_version_id, published_by, checksum)
    VALUES (gen_random_uuid(), '${legacySchoolUserId}', repeat('0', 64));
    INSERT INTO academic_years (id, code, start_date, end_date, school_id) VALUES ('${yearId}', '2026', '2020-01-01', '2035-12-31', 1);
  `);
  await db.exec(migrationSql.replace(/^BEGIN;|^COMMIT;/gm, ''));
  return db;
}


export { migrationSql, PGlite, createFixture, createSql, document, authorId, secondAuthorId, legacySchoolUserId, yearId, token };
