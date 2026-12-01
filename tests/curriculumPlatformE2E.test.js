import test from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';

// Configure environment so both SchoolIMS and SuperAdmin services connect
dotenv.config({ path: './.env' });
process.env.SCHOOL_DATABASE_URL = process.env.DATABASE_URL;
process.env.SCHOOL_SUPABASE_URL = process.env.SUPABASE_URL;
process.env.SCHOOL_SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
process.env.SCHOOL_SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

import sql from '../db.js';
import CurriculumAssignmentService from '../services/curriculumAssignmentService.js';
import CurriculumOverrideService from '../services/curriculumOverrideService.js';
import CurriculumConflictEngine from '../services/curriculumConflictEngine.js';
import EffectiveCurriculumResolver from '../services/effectiveCurriculumResolver.js';
import { createCurriculumAuthoringService } from '../services/curriculum/curriculumAuthoringService.js';

const authoring = createCurriculumAuthoringService(sql);
const CurriculumMasterService = authoring;
const CurriculumPublicationService = authoring;

const TEST_SCHOOL_A = 13;
const TEST_SCHOOL_B = 14;
const TEST_ACADEMIC_YEAR = 1;
const TEST_ADMIN_USER_ID = '00000000-0000-0000-0000-000000000001';

test('Curriculum Platform Comprehensive End-to-End Suite', async (t) => {
  let testProductId = null;
  let v1Id = null;
  let v2Id = null;
  let offeringId = null;
  let unitId = null;
  let chapterId = null;
  let lessonId = null;
  let overrideId = null;

  t.after(async () => {
    // Teardown: Clean up all artifacts created during this test
    try {
      if (testProductId) {
        await sql`DELETE FROM curriculum_assignment_history WHERE school_id IN (${TEST_SCHOOL_A}, ${TEST_SCHOOL_B})`;
        await sql`DELETE FROM school_curriculum_overrides WHERE school_id IN (${TEST_SCHOOL_A}, ${TEST_SCHOOL_B})`;
        await sql`DELETE FROM school_curriculum_content WHERE school_id IN (${TEST_SCHOOL_A}, ${TEST_SCHOOL_B})`;
        await sql`DELETE FROM school_curriculum_assignments WHERE curriculum_product_id = ${testProductId}`;
        await sql`DELETE FROM curriculum_override_conflicts WHERE target_version_id IN (${v1Id || -1}, ${v2Id || -1})`;
        await sql`DELETE FROM curriculum_review_comments WHERE curriculum_version_id IN (${v1Id || -1}, ${v2Id || -1})`;
        await sql`DELETE FROM curriculum_reviews WHERE curriculum_version_id IN (${v1Id || -1}, ${v2Id || -1})`;
        await sql`DELETE FROM curriculum_publications WHERE curriculum_version_id IN (${v1Id || -1}, ${v2Id || -1})`;
        await sql`DELETE FROM curriculum_version_snapshots WHERE curriculum_version_id IN (${v1Id || -1}, ${v2Id || -1})`;
        
        // Remove offerings, units, chapters, lessons
        if (offeringId) {
          await sql`DELETE FROM curriculum_master_lessons WHERE chapter_id = ${chapterId || -1}`;
          await sql`DELETE FROM curriculum_master_chapters WHERE unit_id = ${unitId || -1}`;
          await sql`DELETE FROM curriculum_master_units WHERE offering_id = ${offeringId}`;
          await sql`DELETE FROM curriculum_offerings WHERE curriculum_version_id IN (${v1Id || -1}, ${v2Id || -1})`;
        }
        // Must withdraw versions before deletion to satisfy immutability trigger
        await sql`UPDATE curriculum_versions SET status = 'WITHDRAWN' WHERE curriculum_product_id = ${testProductId}`;
        await sql`DELETE FROM curriculum_versions WHERE curriculum_product_id = ${testProductId}`;
        await sql`DELETE FROM curriculum_products WHERE id = ${testProductId}`;
      }
    } catch (cleanupErr) {
      console.error('Teardown warning:', cleanupErr.message);
    } finally {
      setTimeout(() => process.exit(0), 1000).unref();
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 1. MASTER PRODUCT & DRAFT VERSION AUTHORING
  // ──────────────────────────────────────────────────────────────────────────
  await t.test('1. Authoring: Create Product, Version 1.0.0, and Hierarchical Nodes', async () => {
    // 1.1 Create Product
    const testCode = `E2E-PROD-${Date.now()}`;
    const product = await CurriculumMasterService.createProduct({
      code: testCode,
      name: 'E2E Test Science Curriculum',
      description: 'Test Curriculum for Automated Lifecycle Validation',
      boardOrFramework: 'CBSE',
      curriculumType: 'CORE',
      defaultLanguage: 'en',
      userId: TEST_ADMIN_USER_ID
    });
    assert.ok(product?.id, 'Product must be created with ID');
    testProductId = product.id;

    // 1.2 Create Version 1.0.0 (starts in DRAFT)
    const version = await CurriculumMasterService.createVersion({
      productId: testProductId,
      major: 1,
      minor: 0,
      patch: 0,
      releaseNotes: 'Initial v1.0.0 E2E Draft',
      userId: TEST_ADMIN_USER_ID
    });
    assert.ok(version?.id, 'Version 1.0.0 created');
    assert.equal(version.status, 'DRAFT');
    assert.equal(version.version_label, '1.0.0');
    v1Id = version.id;

    // 1.3 Create Offering (Grade 5, Science)
    const offering = await CurriculumMasterService.createOffering(v1Id, {
      standardGradeLevel: 'GRADE_5',
      canonicalSubjectCode: 'SCIENCE',
      title: 'Grade 5 General Science',
      academicPeriodsPerWeek: 5
    });
    assert.ok(offering?.id, 'Offering created');
    offeringId = offering.id;

    // 1.4 Create Unit
    const unit = await CurriculumMasterService.createUnit(offeringId, {
      unitNumber: 1,
      code: 'G5-SCI-U01',
      title: 'Matter and Its States',
      estimatedPeriods: 12
    });
    assert.ok(unit?.id, 'Unit created');
    unitId = unit.id;

    // 1.5 Create Chapter
    const chapter = await CurriculumMasterService.createChapter(unitId, {
      chapterNumber: 1,
      code: 'G5-SCI-U01-CH01',
      title: 'Physical Properties of Matter',
      estimatedPeriods: 4
    });
    assert.ok(chapter?.id, 'Chapter created');
    chapterId = chapter.id;

    // 1.6 Create Lesson
    const lesson = await CurriculumMasterService.createLesson(chapterId, {
      lessonNumber: 1,
      code: 'G5-SCI-U01-CH01-L01',
      title: 'Solids, Liquids, and Gases',
      estimatedMinutes: 45,
      teacherGuidance: 'Use ice, water, and steam demonstrations.'
    });
    assert.ok(lesson?.id, 'Lesson created');
    assert.equal(lesson.estimated_minutes, 45);
    lessonId = lesson.id;

    // 1.7 Fetch Full Tree in 0 N+1 single batch query
    const tree = await CurriculumMasterService.getFullTree(v1Id);
    assert.equal(tree.version.id, v1Id);
    assert.equal(tree.offerings.length, 1);
    assert.equal(tree.offerings[0].units.length, 1);
    assert.equal(tree.offerings[0].units[0].chapters.length, 1);
    assert.equal(tree.offerings[0].units[0].chapters[0].lessons.length, 1);
    assert.equal(tree.offerings[0].units[0].chapters[0].lessons[0].code, 'G5-SCI-U01-CH01-L01');
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 2. REVIEW GATES, BLOCKER PREVENTION, & ATOMIC PUBLICATION
  // ──────────────────────────────────────────────────────────────────────────
  await t.test('2. Review Lifecycle: Blocker Halts Approval, Resolution Allows Publish & Immutability', async () => {
    // 2.1 Submit for review
    const inReview = await CurriculumPublicationService.submitForReview(v1Id, TEST_ADMIN_USER_ID);
    assert.equal(inReview.status, 'IN_REVIEW');

    // 2.2 Add a BLOCKER comment
    const comment = await CurriculumPublicationService.addComment(v1Id, {
      severity: 'BLOCKER',
      targetEntityType: 'LESSON',
      targetEntityId: lessonId,
      comment: 'Safety guideline missing for boiling water demonstration!',
      authorId: TEST_ADMIN_USER_ID
    });
    assert.ok(comment?.id, 'Blocker comment added');
    assert.equal(comment.severity, 'BLOCKER');
    assert.equal(comment.status, 'OPEN');

    // 2.3 Attempt to Approve -> MUST FAIL with 409 CURRICULUM_REVIEW_BLOCKED
    await assert.rejects(
      async () => {
        await CurriculumPublicationService.approveVersion(v1Id, TEST_ADMIN_USER_ID);
      },
      (err) => {
        assert.equal(err.code, 'CURRICULUM_REVIEW_BLOCKED');
        assert.ok(err.message.includes('BLOCKER'));
        return true;
      },
      'Version approval must be prevented while open BLOCKER comments exist'
    );

    // 2.4 Resolve the blocker comment
    const resolved = await CurriculumPublicationService.resolveComment(comment.id, {
      resolvedBy: TEST_ADMIN_USER_ID,
      resolutionNotes: 'Updated teacher guidance with lab safety apparatus specs.'
    });
    assert.equal(resolved.status, 'RESOLVED');

    // 2.5 Add Review Sign-off & Approve
    await CurriculumPublicationService.addReview(v1Id, {
      reviewType: 'PEDAGOGICAL',
      reviewerId: TEST_ADMIN_USER_ID,
      status: 'APPROVED',
      summary: 'Science curriculum meets all pedagogical criteria.'
    });

    const approved = await CurriculumPublicationService.approveVersion(v1Id, TEST_ADMIN_USER_ID);
    assert.equal(approved.status, 'APPROVED');

    // 2.6 Publish Version -> Generates SHA-256 Snapshot & Locks Version
    const published = await CurriculumPublicationService.publishVersion(v1Id, {
      releaseNotes: 'Official Release v1.0.0 of Science Curriculum',
      publishedBy: TEST_ADMIN_USER_ID
    });
    assert.equal(published.version.status, 'PUBLISHED');
    assert.ok(published.checksum, 'Published version must have cryptographic SHA-256 checksum');

    // Verify snapshot in database
    const [snap] = await sql`SELECT * FROM curriculum_version_snapshots WHERE curriculum_version_id = ${v1Id}`;
    assert.ok(snap, 'Snapshot record must be persisted');
    assert.equal(snap.checksum, published.checksum);

    // 2.7 Verify Database Immutability Trigger
    // Attempting to mutate published version metadata directly MUST fail closed via Postgres trigger
    await assert.rejects(
      async () => {
        await sql`UPDATE curriculum_versions SET status = 'DRAFT' WHERE id = ${v1Id};`;
      },
      (err) => {
        assert.ok(err.message.includes('CURRICULUM_VERSION_IMMUTABLE'), 'Trigger must abort reversion of published version to DRAFT');
        return true;
      }
    );

    // Attempting to directly delete a published version MUST fail closed
    await assert.rejects(
      async () => {
        await sql`DELETE FROM curriculum_versions WHERE id = ${v1Id};`;
      },
      (err) => {
        assert.ok(err.message.includes('CURRICULUM_VERSION_IMMUTABLE'), 'Trigger must abort deletion of published version');
        return true;
      }
    );
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 3. SCHOOL ASSIGNMENT & DEPLOYMENT POLICIES
  // ──────────────────────────────────────────────────────────────────────────
  await t.test('3. School Deployment: Assign Published Version to School A', async () => {
    // 3.1 Assign to School A
    const assignment = await CurriculumAssignmentService.assignCurriculum({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR,
      productId: testProductId,
      versionId: v1Id,
      policy: 'MANUAL',
      assignedBy: TEST_ADMIN_USER_ID,
      reason: 'Deployment for Academic Year 2026-27'
    });
    assert.ok(assignment?.id, 'Assignment created');
    assert.equal(assignment.status, 'ACTIVE');
    assert.equal(assignment.curriculum_version_id, v1Id);

    // 3.2 Verify audit log entry
    const history = await CurriculumAssignmentService.getAssignmentHistory({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR
    });
    assert.ok(history.length >= 1, 'Assignment history logged');
    assert.equal(history[0].action, 'ASSIGN');
    assert.equal(history[0].to_version_id, v1Id);

    // 3.3 Verify active assignment lookup
    const active = await CurriculumAssignmentService.getSchoolAssignment({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR
    });
    assert.ok(active, 'Active assignment found');
    assert.equal(active.version_label, '1.0.0');
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 4. SCHOOL OVERRIDES, WHITELISTS, & RUNTIME EFFECTIVE RESOLUTION
  // ──────────────────────────────────────────────────────────────────────────
  await t.test('4. Overrides: Strict Whitelist, Base Snapshot, and Effective Layering', async () => {
    // 4.1 Reject unwhitelisted field mutation
    await assert.rejects(
      async () => {
        await CurriculumOverrideService.createOverride({
          schoolId: TEST_SCHOOL_A,
          academicYearId: TEST_ACADEMIC_YEAR,
          entityType: 'LESSON',
          entityId: lessonId,
          overrideType: 'MODIFY',
          payload: { unauthorized_column_name: 'HACKED' },
          reason: 'Attempting illegal mutation'
        });
      },
      (err) => {
        assert.equal(err.statusCode, 400);
        return true;
      },
      'Non-whitelisted override field must be rejected'
    );

    // 4.2 Create Valid Override on Lesson (45 mins -> 60 mins)
    const override = await CurriculumOverrideService.createOverride({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR,
      entityType: 'LESSON',
      entityId: lessonId,
      overrideType: 'MODIFY',
      payload: {
        estimated_minutes: 60,
        local_notes: 'Extended lab session for practical demonstration'
      },
      reason: 'School A lab expansion',
      userId: TEST_ADMIN_USER_ID
    });
    assert.ok(override?.id, 'Override created');
    assert.equal(override.override_payload.estimated_minutes, 60);
    assert.equal(override.base_snapshot.estimated_minutes, 45, 'Base snapshot must accurately record original master value');
    overrideId = override.id;

    // Approve override
    await CurriculumOverrideService.approveOverride({
      overrideId: override.id,
      schoolId: TEST_SCHOOL_A,
      approvedBy: TEST_ADMIN_USER_ID
    });

    // 4.3 Resolve Effective Curriculum for School A
    const effectiveA = await EffectiveCurriculumResolver.getEffectiveCurriculum({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR,
      standardGradeLevel: 'GRADE_5',
      canonicalSubjectCode: 'SCIENCE'
    });

    assert.ok(effectiveA, 'Effective curriculum resolved for School A');
    assert.equal(effectiveA.version_label, '1.0.0');
    assert.ok(effectiveA.units.length > 0);
    const effLessonA = effectiveA.units[0].chapters[0].lessons[0];
    assert.equal(effLessonA.estimated_minutes, 60, 'School A must see overridden duration of 60 minutes');
    assert.equal(effLessonA.has_override, true, 'Lesson must indicate active override');
    assert.equal(effLessonA.local_notes, 'Extended lab session for practical demonstration');

    // 4.4 Verify Tenant Isolation: Assign School B to same product and verify NO overrides leak
    await CurriculumAssignmentService.assignCurriculum({
      schoolId: TEST_SCHOOL_B,
      academicYearId: TEST_ACADEMIC_YEAR,
      productId: testProductId,
      versionId: v1Id,
      policy: 'MANUAL',
      assignedBy: TEST_ADMIN_USER_ID
    });

    const effectiveB = await EffectiveCurriculumResolver.getEffectiveCurriculum({
      schoolId: TEST_SCHOOL_B,
      academicYearId: TEST_ACADEMIC_YEAR,
      standardGradeLevel: 'GRADE_5',
      canonicalSubjectCode: 'SCIENCE'
    });

    const effLessonB = effectiveB.units[0].chapters[0].lessons[0];
    assert.equal(effLessonB.estimated_minutes, 45, 'School B must see pristine master duration of 45 minutes');
    assert.equal(effLessonB.has_override, false, 'School B must NOT inherit School A overrides');
    assert.equal(effLessonB.local_notes, null);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 5. NEW MASTER RELEASE (v1.1.0) & 3-WAY MERGE CONFLICT DETECTION
  // ──────────────────────────────────────────────────────────────────────────
  await t.test('5. Release Evolution: Clone v1.1.0, Modify Master Field, and Run 3-Way Conflict Engine', async () => {
    // 5.1 Clone v1.0.0 to create v1.1.0 Draft
    const v2 = await CurriculumMasterService.createVersion({
      productId: testProductId,
      major: 1,
      minor: 1,
      patch: 0,
      cloneFromVersionId: v1Id,
      releaseNotes: 'v1.1.0 updated lab guidelines and standard lesson durations',
      userId: TEST_ADMIN_USER_ID
    });
    assert.ok(v2?.id, 'v1.1.0 Draft created from clone');
    assert.equal(v2.version_label, '1.1.0');
    v2Id = v2.id;

    // 5.2 In v1.1.0 Draft, locate the cloned lesson and modify its duration from 45 to 50 mins
    const [clonedLesson] = await sql`
      SELECT tl.id, tl.code, tl.estimated_minutes
      FROM curriculum_master_lessons tl
      JOIN curriculum_master_chapters tch ON tch.id = tl.chapter_id
      JOIN curriculum_master_units tu ON tu.id = tch.unit_id
      JOIN curriculum_offerings tco ON tco.id = tu.offering_id
      WHERE tco.curriculum_version_id = ${v2Id}
        AND tl.code = 'G5-SCI-U01-CH01-L01';
    `;
    assert.ok(clonedLesson, 'Cloned lesson found in v1.1.0');

    await sql`
      UPDATE curriculum_master_lessons
      SET estimated_minutes = 50, updated_at = now()
      WHERE id = ${clonedLesson.id};
    `;

    // 5.3 Publish v1.1.0
    await CurriculumPublicationService.submitForReview(v2Id, TEST_ADMIN_USER_ID);
    await CurriculumPublicationService.approveVersion(v2Id, TEST_ADMIN_USER_ID);
    await CurriculumPublicationService.publishVersion(v2Id, {
      releaseNotes: 'Official Release v1.1.0',
      publishedBy: TEST_ADMIN_USER_ID
    });

    // 5.4 Run 3-Way Merge Conflict Detection for School A
    // Old Master = 45 mins, School A Override = 60 mins, New Master = 50 mins
    const preview = await CurriculumConflictEngine.previewUpgrade({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR,
      targetVersionId: v2Id
    });

    assert.equal(preview.from_version, '1.0.0');
    assert.equal(preview.to_version, '1.1.0');
    assert.equal(preview.conflicts_count, 1, 'Exactly one 3-way merge conflict must be flagged');
    const conflict = preview.conflicts[0];
    assert.equal(conflict.field_path, 'estimated_minutes');
    assert.equal(conflict.old_master_value, 45);
    assert.equal(conflict.school_override_value, 60);
    assert.equal(conflict.new_master_value, 50);

    // 5.5 & 5.6 Execute Upgrade to v1.1.0 with Conflict Resolution
    const upgraded = await CurriculumConflictEngine.executeUpgrade({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR,
      targetVersionId: v2Id,
      userId: TEST_ADMIN_USER_ID,
      conflictResolutions: [{
        override_id: overrideId,
        resolution: 'KEEP_SCHOOL_OVERRIDE',
        field_path: 'estimated_minutes'
      }]
    });
    assert.equal(upgraded.success, true);
    assert.equal(upgraded.upgraded_to_version_id, v2Id);

    // Verify School A effective curriculum now runs on v1.1.0 with preserved 60-min override
    const effectiveAUpgraded = await EffectiveCurriculumResolver.getEffectiveCurriculum({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR,
      standardGradeLevel: 'GRADE_5',
      canonicalSubjectCode: 'SCIENCE'
    });
    assert.equal(effectiveAUpgraded.version_label, '1.1.0');
    assert.equal(effectiveAUpgraded.units[0].chapters[0].lessons[0].estimated_minutes, 60);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 6. NON-DESTRUCTIVE ROLLBACK & AUDIT TRAIL
  // ──────────────────────────────────────────────────────────────────────────
  await t.test('6. Rollback: Revert to v1.0.0 Without Mutating History', async () => {
    const rollbackResult = await CurriculumAssignmentService.rollbackAssignment({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR,
      targetVersionId: v1Id,
      reason: 'Rollback to v1.0.0 pending board exam syllabus alignment',
      performedBy: TEST_ADMIN_USER_ID
    });

    assert.equal(rollbackResult.active_version_label, '1.0.0');
    assert.equal(rollbackResult.previous_version_id, v2Id);

    // Check assignment history
    const history = await CurriculumAssignmentService.getAssignmentHistory({
      schoolId: TEST_SCHOOL_A,
      academicYearId: TEST_ACADEMIC_YEAR
    });
    const latestEvent = history[0];
    assert.equal(latestEvent.action, 'ROLLBACK');
    assert.equal(latestEvent.from_version_id, v2Id);
    assert.equal(latestEvent.to_version_id, v1Id);
    assert.ok(latestEvent.reason.includes('Rollback to v1.0.0'));
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 7. MULTI-TENANT ISOLATION & FAIL-CLOSED BOUNDARIES
  // ──────────────────────────────────────────────────────────────────────────
  await t.test('7. Tenant Security: School A Cannot View or Modify School B Overrides', async () => {
    // School B attempts to list overrides for School A's tenant -> empty
    const schoolBOverrides = await CurriculumOverrideService.listOverrides({
      schoolId: TEST_SCHOOL_B,
      academicYearId: TEST_ACADEMIC_YEAR
    });
    const leak = schoolBOverrides.some((o) => o.school_id === TEST_SCHOOL_A);
    assert.equal(leak, false, 'School B must never receive School A override rows');

    // Attempt direct override lookup across boundary fails
    await assert.rejects(
      async () => {
        await CurriculumOverrideService.approveOverride({
          overrideId: overrideId,
          schoolId: TEST_SCHOOL_B, // Tampered schoolId
          approvedBy: TEST_ADMIN_USER_ID
        });
      },
      (err) => {
        assert.equal(err.statusCode, 404);
        return true;
      },
      'Approving an override belonging to another school must fail with 404 (fail-closed)'
    );
  });
});
