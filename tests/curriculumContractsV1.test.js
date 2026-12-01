import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';

// Middlewares
import { sendCurriculumSuccess, sendCurriculumPaginated, sendCurriculumError } from '../middleware/curriculumEnvelope.js';
import { checkOptimisticMatch } from '../middleware/optimisticLocking.js';

// Services
import CurriculumRootService from '../services/curriculumRootService.js';
import CurriculumHierarchyService from '../services/curriculumHierarchyService.js';
import LessonPlanService from '../services/lessonPlanService.js';
import LearningOutcomeService from '../services/learningOutcomeService.js';
import CompetencyService from '../services/competencyService.js';
import CurriculumAssessmentService from '../services/curriculumAssessmentService.js';
import LearningResourceService from '../services/learningResourceService.js';
import CurriculumProgressEvidenceService from '../services/curriculumProgressEvidenceService.js';
import CurriculumPublishingService from '../services/curriculumPublishingService.js';
import CurriculumEffectiveService from '../services/curriculumEffectiveService.js';
import CurriculumSearchBulkService from '../services/curriculumSearchBulkService.js';
import CurriculumAIService from '../services/curriculumAIService.js';

const TEST_SCHOOL_ID = 1; // Section 1 & 50: school_id = 1 is the mandatory test tenant

test('Contract v1 - Suite 1: Standard Envelopes & Optimistic Concurrency', async (t) => {
  await t.test('Single-object envelope conforms to Section 1', () => {
    let captured = null;
    const mockRes = {
      req: { requestId: 'req_test_123' },
      status: (code) => {
        assert.equal(code, 200);
        return mockRes;
      },
      json: (data) => {
        captured = data;
        return data;
      }
    };

    sendCurriculumSuccess(mockRes, { id: 'cur_001', name: 'Test' });
    assert.equal(captured.success, true);
    assert.equal(captured.data.id, 'cur_001');
    assert.equal(captured.meta.request_id, 'req_test_123');
    assert.ok(captured.meta.timestamp);
  });

  await t.test('Paginated envelope conforms to Section 1 & 41', () => {
    let captured = null;
    const mockRes = {
      req: { requestId: 'req_page_456' },
      status: (code) => mockRes,
      json: (data) => {
        captured = data;
        return data;
      }
    };

    sendCurriculumPaginated(mockRes, [{ id: 1 }, { id: 2 }], { page: 1, limit: 25, total: 100, has_more: true });
    assert.equal(captured.success, true);
    assert.equal(captured.data.length, 2);
    assert.equal(captured.meta.page, 1);
    assert.equal(captured.meta.limit, 25);
    assert.equal(captured.meta.total, 100);
    assert.equal(captured.meta.has_more, true);
    assert.equal(captured.meta.request_id, 'req_page_456');
  });

  await t.test('Error envelope conforms to Section 1 & 39', () => {
    let captured = null;
    const mockRes = {
      req: { requestId: 'req_err_789' },
      status: (code) => {
        assert.equal(code, 400);
        return mockRes;
      },
      json: (data) => {
        captured = data;
        return data;
      }
    };

    sendCurriculumError(mockRes, 400, 'CURRICULUM_VALIDATION_ERROR', 'Validation failed', [{ field: 'code', reason: 'required' }]);
    assert.equal(captured.success, false);
    assert.equal(captured.error.code, 'CURRICULUM_VALIDATION_ERROR');
    assert.equal(captured.error.message, 'Validation failed');
    assert.equal(captured.error.details[0].field, 'code');
    assert.equal(captured.meta.request_id, 'req_err_789');
  });

  await t.test('Optimistic concurrency control matches If-Match header per Section 2', () => {
    assert.equal(checkOptimisticMatch(17, '17'), true);
    assert.equal(checkOptimisticMatch(17, '"17"'), true);
    assert.equal(checkOptimisticMatch(17, '18'), false);
    assert.equal(checkOptimisticMatch(17, undefined), true);
  });
});

test('Contract v1 - Suite 2: Curriculum Root & Generic Hierarchy Nodes', async () => {
  let curriculum = null;
  let unitNode = null;
  let chapterNode = null;
  let lessonNode = null;

  try {
    // Section 3: Create Curriculum
    curriculum = await CurriculumRootService.createCurriculum({
      schoolId: TEST_SCHOOL_ID,
      name: 'NexSyrus Test Curriculum',
      code: 'NS-TEST-' + Date.now(),
      academic_year: '2026-27',
      description: 'Test curriculum for contract validation',
      userId: null
    });

    assert.ok(curriculum.id);
    assert.ok(curriculum.current_version_id);
    assert.equal(curriculum.status, 'draft');
    assert.equal(curriculum.version, 1);

    // Section 4 & 5: Create Unit Node
    unitNode = await CurriculumHierarchyService.createNode({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        type: 'unit',
        code: 'U1',
        title: 'Living Systems',
        sequence: 1
      },
      userId: null
    });
    assert.equal(unitNode.type, 'unit');
    assert.equal(unitNode.parent_id, null);

    // Create Chapter Node under Unit
    chapterNode = await CurriculumHierarchyService.createNode({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        type: 'chapter',
        parent_id: unitNode.id,
        code: 'U1-C1',
        title: 'Plants and Animals',
        sequence: 1
      },
      userId: null
    });
    assert.equal(chapterNode.type, 'chapter');
    assert.equal(chapterNode.parent_id, unitNode.id);

    // Create Lesson Node under Chapter
    lessonNode = await CurriculumHierarchyService.createNode({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        type: 'lesson',
        parent_id: chapterNode.id,
        code: 'U1-C1-L1',
        title: 'Plant Photosynthesis',
        sequence: 1
      },
      userId: null
    });
    assert.equal(lessonNode.type, 'lesson');
    assert.equal(lessonNode.parent_id, chapterNode.id);

    // Verify Tree
    const treeRes = await CurriculumHierarchyService.getTree({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id
    });
    assert.equal(treeRes.curriculum_id, curriculum.id);
    assert.equal(treeRes.tree.length, 1);
    assert.equal(treeRes.tree[0].id, unitNode.id);
    assert.equal(treeRes.tree[0].children[0].id, chapterNode.id);
    assert.equal(treeRes.tree[0].children[0].children[0].id, lessonNode.id);

    // Test Circular Hierarchy Prevention (Section 5)
    await assert.rejects(
      async () => {
        await CurriculumHierarchyService.moveNode({
          schoolId: TEST_SCHOOL_ID,
          curriculumId: curriculum.id,
          nodeId: unitNode.id,
          new_parent_id: lessonNode.id, // cannot move unit under its own lesson descendant!
          userId: null
        });
      },
      { code: 'INVALID_HIERARCHY' }
    );
  } finally {
    if (curriculum?.id) {
      await sql`DELETE FROM public.curricula WHERE id = ${curriculum.id}`;
    }
  }
});

test('Contract v1 - Suite 3: Lesson Plans & Learning Outcomes', async () => {
  let curriculum = null;
  let lessonNode = null;
  let outcome = null;
  let plan = null;

  try {
    curriculum = await CurriculumRootService.createCurriculum({
      schoolId: TEST_SCHOOL_ID,
      name: 'Lesson Plan Test Framework',
      code: 'LP-TEST-' + Date.now(),
      academic_year: '2026-27'
    });

    lessonNode = await CurriculumHierarchyService.createNode({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        type: 'lesson',
        code: 'SCI-L1',
        title: 'Cell Structure'
      }
    });

    // Section 7: First-Class Learning Outcome
    outcome = await LearningOutcomeService.createOutcome({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        node_id: lessonNode.id,
        code: 'OUT-CELL-01',
        statement: 'Identify cell membrane and nucleus under microscope',
        domain: 'understanding',
        bloom_level: 'understand',
        expected_mastery_percentage: 85,
        measurable: true
      }
    });
    assert.equal(outcome.code, 'OUT-CELL-01');
    assert.equal(outcome.domain, 'understanding');

    // Section 6: Lesson Plan
    plan = await LessonPlanService.createLessonPlan({
      schoolId: TEST_SCHOOL_ID,
      lessonId: lessonNode.id,
      data: {
        title: 'Discovery of Cell Organelles',
        duration_minutes: 45,
        teaching_mode: 'activity',
        objectives: [outcome.id],
        prerequisites: ['Basic microscope handling']
      }
    });
    assert.equal(plan.title, 'Discovery of Cell Organelles');
    assert.equal(plan.teaching_mode, 'activity');
    assert.equal(plan.status, 'draft');

    // Section 6: Clone Lesson Plan
    const clone = await LessonPlanService.cloneLessonPlan({
      schoolId: TEST_SCHOOL_ID,
      lessonPlanId: plan.id
    });
    assert.ok(clone.id);
    assert.notEqual(clone.id, plan.id);
    assert.ok(clone.title.includes('(Copy)'));
  } finally {
    if (curriculum?.id) {
      await sql`DELETE FROM public.curricula WHERE id = ${curriculum.id}`;
    }
  }
});

test('Contract v1 - Suite 4: Assessments, Progress Evidence & Overrides', async () => {
  let curriculum = null;
  let lessonNode = null;
  let outcome = null;
  let assessment = null;

  try {
    curriculum = await CurriculumRootService.createCurriculum({
      schoolId: TEST_SCHOOL_ID,
      name: 'Assessment Test Framework',
      code: 'ASSESS-TEST-' + Date.now()
    });

    lessonNode = await CurriculumHierarchyService.createNode({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        type: 'lesson',
        code: 'BIO-L1',
        title: 'Photosynthesis'
      }
    });

    outcome = await LearningOutcomeService.createOutcome({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        node_id: lessonNode.id,
        code: 'OUT-PHOTO-01',
        statement: 'Explain light-dependent reaction stages',
        domain: 'understanding'
      }
    });

    // Section 9: Assessment
    assessment = await CurriculumAssessmentService.createAssessment({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        node_id: lessonNode.id,
        title: 'Photosynthesis Formative Quiz',
        type: 'quiz',
        outcomes: [outcome.id]
      }
    });
    assert.equal(assessment.title, 'Photosynthesis Formative Quiz');

    // Section 9: Questions
    const question = await CurriculumAssessmentService.addQuestion({
      schoolId: TEST_SCHOOL_ID,
      assessmentId: assessment.id,
      questionData: {
        type: 'mcq',
        question: 'Which pigment absorbs sunlight?',
        options: [{ id: 'A', text: 'Chlorophyll' }, { id: 'B', text: 'Hemoglobin' }],
        correct_answer: ['A'],
        marks: 1.0,
        outcomes: [outcome.id]
      }
    });
    assert.equal(question.type, 'mcq');

    // Section 18: Record Progress Evidence
    const testStudentId = '00000000-0000-0000-0000-000000000001';
    const evidenceRes = await CurriculumProgressEvidenceService.recordOutcomeEvidence({
      schoolId: TEST_SCHOOL_ID,
      studentId: testStudentId,
      outcomeId: outcome.id,
      evidenceData: {
        source_type: 'assessment',
        source_id: assessment.id,
        score: 90,
        max_score: 100
      }
    });
    assert.equal(Number(evidenceRes.evidence.score), 90);
    assert.ok(evidenceRes.outcome_progress);

    // Section 28: School Override
    const override = await CurriculumEffectiveService.createOverride({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        base_entity_type: 'lesson',
        base_entity_id: lessonNode.id,
        override_type: 'replace',
        payload: {
          title: 'Photosynthesis (School 1 Extended Lab Edition)'
        }
      }
    });
    assert.equal(override.override_type, 'replace');

    // Section 29: Effective Curriculum
    const effective = await CurriculumEffectiveService.getEffectiveCurriculum({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id
    });
    assert.equal(effective.overrides_applied_count >= 1, true);
  } finally {
    if (curriculum?.id) {
      await sql`DELETE FROM public.curricula WHERE id = ${curriculum.id}`;
    }
  }
});

test('Contract v1 - Suite 5: Publishing Engine (14-Step Transaction), Rollback & AI Proposals', async () => {
  let curriculum = null;
  let lessonNode = null;
  let outcome = null;

  try {
    curriculum = await CurriculumRootService.createCurriculum({
      schoolId: TEST_SCHOOL_ID,
      name: 'Publishing Engine Test Framework',
      code: 'PUB-TEST-' + Date.now()
    });

    lessonNode = await CurriculumHierarchyService.createNode({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        type: 'lesson',
        code: 'GEO-L1',
        title: 'Plate Tectonics'
      }
    });

    // Attempting to publish without outcomes must block with pre-publish error (Section 26)
    await assert.rejects(
      async () => {
        await CurriculumPublishingService.publishVersion({
          schoolId: TEST_SCHOOL_ID,
          versionId: curriculum.current_version_id,
          data: {}
        });
      },
      { code: 'CURRICULUM_NOT_PUBLISHABLE' }
    );

    // Add required outcome
    outcome = await LearningOutcomeService.createOutcome({
      schoolId: TEST_SCHOOL_ID,
      curriculumId: curriculum.id,
      data: {
        node_id: lessonNode.id,
        code: 'OUT-GEO-01',
        statement: 'Describe convergent and divergent plate boundaries',
        domain: 'knowledge'
      }
    });

    // 14-Step Publication succeeds
    const publishRes = await CurriculumPublishingService.publishVersion({
      schoolId: TEST_SCHOOL_ID,
      versionId: curriculum.current_version_id,
      data: {
        publish_scope: 'global'
      }
    });
    assert.equal(publishRes.success, true);
    assert.ok(publishRes.checksum);
    assert.equal(publishRes.version.status, 'published');

    // Section 48 Immutability Check: published node cannot be mutated directly
    await assert.rejects(
      async () => {
        await CurriculumHierarchyService.moveNode({
          schoolId: TEST_SCHOOL_ID,
          curriculumId: curriculum.id,
          nodeId: lessonNode.id,
          sequence: 5
        });
      },
      { code: 'ENTITY_ALREADY_PUBLISHED' }
    );

    // Section 43 & 44: AI Proposals
    const proposal = await CurriculumAIService.generateLessonPlanProposal({
      schoolId: TEST_SCHOOL_ID,
      lessonId: lessonNode.id,
      requirements: {
        duration_minutes: 50,
        teaching_style: 'activity_based'
      }
    });
    assert.equal(proposal.status, 'pending_review');
    assert.ok(proposal.proposal_id);

    // Accept proposal creates editable draft lesson plan
    const acceptRes = await CurriculumAIService.acceptProposal({
      schoolId: TEST_SCHOOL_ID,
      proposalId: proposal.proposal_id
    });
    assert.equal(acceptRes.status, 'accepted');
    assert.equal(acceptRes.lesson_plan.status, 'draft');
  } finally {
    if (curriculum?.id) {
      await sql`DELETE FROM public.curricula WHERE id = ${curriculum.id}`;
    }
  }
});
