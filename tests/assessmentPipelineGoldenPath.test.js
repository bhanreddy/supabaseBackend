import test from 'node:test';
import assert from 'node:assert/strict';
import {isolatedTestDatabaseUrl} from './support/isolatedDatabaseGuard.js';
const isolatedTarget=isolatedTestDatabaseUrl();
const sql=isolatedTarget?(await import('../db.js')).default:null;

// Services
const load=async name=>isolatedTarget?(await import(`../services/${name}.js`)).default:null;
const QuestionBankService=await load('questionBankService'),AssessmentSnapshotService=await load('assessmentSnapshotService'),AssessmentAttemptService=await load('assessmentAttemptService'),AssessmentEvaluationEngine=await load('assessmentEvaluationEngine'),AssessmentResultService=await load('assessmentResultService'),MasteryEvidenceService=await load('masteryEvidenceService'),MasteryAggregationEngine=await load('masteryAggregationEngine'),CurriculumRootService=await load('curriculumRootService'),CurriculumHierarchyService=await load('curriculumHierarchyService'),CurriculumAssessmentService=await load('curriculumAssessmentService');

const PILOT_SCHOOL_ID = 1;

test('Assessment Data Pipeline: Complete End-to-End Golden-Path & Failure Battery (isolated database only)',{skip:!isolatedTarget}, async (t) => {
  let testCurriculum = null;
  let testLesson = null;
  let testCompetency = null;
  let testAssessment = null;
  let testAssignment = null;
  let testAttempt = null;
  let testStudentId = null;
  const createdQuestionIds = [];

  try {
    // ══════════════════════════════════════════════════════════════════
    // STEP 1: Setup Curriculum, Node & Competency
    // ══════════════════════════════════════════════════════════════════
    await t.test('1. Setup Curriculum, Node & Competency foundation', async () => {
      // Find a real student for school_id = 1
      const [studentRow] = await sql`
        SELECT id FROM public.students 
        WHERE school_id = ${PILOT_SCHOOL_ID} AND deleted_at IS NULL 
        LIMIT 1
      `;
      assert.ok(studentRow, 'Pilot school 1 must have at least one active student');
      testStudentId = studentRow.id;

      // Create Curriculum
      testCurriculum = await CurriculumRootService.createCurriculum({
        schoolId: PILOT_SCHOOL_ID,
        name: 'Mathematics Mastery Framework',
        code: 'MATH-MASTER-' + Date.now(),
        academic_year: '2026-27'
      });
      assert.ok(testCurriculum.id);

      // Create Lesson Node
      testLesson = await CurriculumHierarchyService.createNode({
        schoolId: PILOT_SCHOOL_ID,
        curriculumId: testCurriculum.id,
        data: {
          type: 'lesson',
          code: 'LESSON-FRAC-01',
          title: 'Fractions Addition and Simplification'
        }
      });
      assert.ok(testLesson.id);

      // Create Competency
      const [comp] = await sql`
        INSERT INTO public.competencies (
          school_id, code, name, category, description, status
        ) VALUES (
          ${PILOT_SCHOOL_ID},
          ${'COMP-FRAC-' + Date.now()},
          'Fraction Addition and Simplification',
          'MATHEMATICS',
          'Ability to add like and unlike fractions and reduce them to simplest form',
          'active'
        )
        RETURNING *
      `;
      testCompetency = comp;
      assert.ok(testCompetency.id);
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 2: Author 10 Questions with Fractional Competency Mappings
    // ══════════════════════════════════════════════════════════════════
    await t.test('2. Author 10 Questions in Question Bank with Competency Mapping', async () => {
      for (let i = 1; i <= 10; i++) {
        const q = await QuestionBankService.createQuestion({
          schoolId: PILOT_SCHOOL_ID,
          data: {
            curriculum_node_id: testLesson.id,
            code: `Q-FRAC-${i}`,
            title: `Fraction Problem #${i}`,
            question_text: `What is 1/${i + 1} + 1/${i + 1}?`,
            question_type: 'mcq',
            difficulty: i <= 8 ? 'medium' : 'hard',
            default_marks: 1.0,
            options: [
              { id: 'A', text: `2/${i + 1}` },
              { id: 'B', text: `1/${(i + 1) * 2}` },
              { id: 'C', text: '1' }
            ],
            correct_answer: ['A'], // Correct option is A
            competencies: [
              { competency_id: testCompetency.id, weight: 1.000 }
            ]
          }
        });

        assert.ok(q.id);
        assert.equal(q.competencies.length, 1);
        assert.equal(Number(q.competencies[0].weight), 1.000);
        createdQuestionIds.push(q.id);
      }

      assert.equal(createdQuestionIds.length, 10);
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 3: Create Assessment & Freeze Question Snapshots
    // ══════════════════════════════════════════════════════════════════
    await t.test('3. Create Assessment and Publish to Freeze Snapshots', async () => {
      testAssessment = await CurriculumAssessmentService.createAssessment({
        schoolId: PILOT_SCHOOL_ID,
        curriculumId: testCurriculum.id,
        data: {
          node_id: testLesson.id,
          title: 'Formative Assessment: Fractions Diagnostic',
          type: 'formative',
          delivery_mode: 'online',
          total_marks: 10.0,
          passing_marks: 4.0
        }
      });
      assert.ok(testAssessment.id);
      assert.equal(testAssessment.status, 'draft');

      // Publish assessment with the 10 questions
      const publishRes = await AssessmentSnapshotService.publishAssessment({
        schoolId: PILOT_SCHOOL_ID,
        assessmentId: testAssessment.id,
        questionIds: createdQuestionIds
      });

      assert.equal(publishRes.assessment.status, 'published');
      assert.equal(publishRes.snapshots.length, 10);
      assert.equal(Number(publishRes.assessment.total_marks), 10.0);

      // Verify snapshots can be retrieved in student-safe format
      const studentSnapshots = await AssessmentSnapshotService.getAssessmentSnapshots({
        schoolId: PILOT_SCHOOL_ID,
        assessmentId: testAssessment.id,
        studentView: true
      });
      assert.equal(studentSnapshots.length, 10);
      // Ensure correct_answer is stripped in student view
      assert.equal(studentSnapshots[0].question_snapshot.correct_answer, undefined);
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 4: Assignment & Student Attempt Lifecycle
    // ══════════════════════════════════════════════════════════════════
    let studentSnapshots = [];
    await t.test('4. Assign to Class and Start Student Attempt', async () => {
      // Get class from DB
      const [classRow] = await sql`SELECT id FROM public.classes WHERE school_id = ${PILOT_SCHOOL_ID} LIMIT 1`;
      const classId = classRow ? classRow.id : '00000000-0000-0000-0000-000000000002';

      testAssignment = await CurriculumAssessmentService.createAssignment({
        schoolId: PILOT_SCHOOL_ID,
        assessmentId: testAssessment.id,
        data: {
          class_id: classId,
          available_from: new Date(Date.now() - 3600000), // opened 1h ago
          due_at: new Date(Date.now() + 86400000)         // closes in 24h
        }
      });
      assert.ok(testAssignment.id);

      // Student starts attempt
      const startRes = await AssessmentAttemptService.startAttempt({
        schoolId: PILOT_SCHOOL_ID,
        assignmentId: testAssignment.id,
        studentId: testStudentId
      });

      assert.ok(startRes.attempt_id);
      assert.equal(startRes.status, 'in_progress');
      assert.equal(startRes.questions.length, 10);
      testAttempt = startRes;
      studentSnapshots = startRes.questions;
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 5: Save Responses: 8 Correct, 2 Incorrect
    // ══════════════════════════════════════════════════════════════════
    await t.test('5. Save 10 Granular Question Responses (8 Correct, 2 Incorrect)', async () => {
      const responsePayload = studentSnapshots.map((q, idx) => ({
        snapshot_question_id: q.snapshot_id,
        answer: idx < 8 ? ['A'] : ['B'], // 8 correct ('A'), 2 incorrect ('B')
        response_time_ms: 12000
      }));

      const saveRes = await AssessmentAttemptService.saveQuestionResponses({
        schoolId: PILOT_SCHOOL_ID,
        attemptId: testAttempt.attempt_id,
        studentId: testStudentId,
        responses: responsePayload
      });

      assert.equal(saveRes.saved_count, 10);

      // Verify responses in database
      const [respCount] = await sql`
        SELECT COUNT(*)::int AS count 
        FROM public.student_question_responses 
        WHERE attempt_id = ${testAttempt.attempt_id}
      `;
      assert.equal(respCount.count, 10);
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 6: Submit Attempt & Deterministic Evaluation
    // ══════════════════════════════════════════════════════════════════
    await t.test('6. Submit Attempt, Evaluate, and Generate Canonical Result', async () => {
      const submitRes = await AssessmentAttemptService.submitAttempt({
        schoolId: PILOT_SCHOOL_ID,
        attemptId: testAttempt.attempt_id,
        studentId: testStudentId,
        idempotencyKey: 'golden-path-attempt-sub-1'
      });

      assert.ok(['submitted', 'evaluated'].includes(submitRes.status));

      // Fetch canonical result
      const result = await AssessmentResultService.getResultByAttemptId({
        schoolId: PILOT_SCHOOL_ID,
        attemptId: testAttempt.attempt_id
      });

      assert.ok(result);
      assert.equal(Number(result.total_score), 8.0);
      assert.equal(Number(result.maximum_score), 10.0);
      assert.equal(Number(result.percentage), 80.0);
      assert.equal(result.correct_count, 8);
      assert.equal(result.incorrect_count, 2);

      // Verify competency breakdown in result
      assert.ok(result.competency_breakdown[testCompetency.id]);
      assert.equal(result.competency_breakdown[testCompetency.id].total_marks, 8.0);
      assert.equal(result.competency_breakdown[testCompetency.id].max_marks, 10.0);
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 7: Verify Mastery Evidence & Updated Student Mastery Profile
    // ══════════════════════════════════════════════════════════════════
    await t.test('7. Verify Immutable Mastery Evidence and Student Mastery Profile', async () => {
      // 1. Exactly 10 active evidence rows must exist
      const evidenceRows = await sql`
        SELECT * FROM public.mastery_evidence
        WHERE attempt_id = ${testAttempt.attempt_id}
          AND school_id = ${PILOT_SCHOOL_ID}
          AND status = 'ACTIVE'
        ORDER BY recorded_at ASC
      `;
      assert.equal(evidenceRows.length, 10);

      // 8 rows should have score_ratio = 1.0000, 2 rows should have 0.0000
      const correctEv = evidenceRows.filter(e => Number(e.score_ratio) === 1.0);
      const wrongEv = evidenceRows.filter(e => Number(e.score_ratio) === 0.0);
      assert.equal(correctEv.length, 8);
      assert.equal(wrongEv.length, 2);

      // 2. Verify Student Competency Mastery Profile
      const profiles = await MasteryAggregationEngine.getStudentMasteryProfile({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId
      });

      const fracProfile = profiles.find(p => p.competency_uuid === testCompetency.id || p.competency_id === testCompetency.code);
      assert.ok(fracProfile, 'Mastery profile for competency must exist');
      assert.equal(Number(fracProfile.mastery_score), 80.0);
      assert.equal(fracProfile.mastery_state, 'MASTERED');
      assert.equal(fracProfile.evidence_count, 10);
      assert.ok(fracProfile.evidence_summary);
      assert.equal(fracProfile.evidence_summary.evidence_count, 10);
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 8: Teacher Override Scenario (Correct -> Incorrect)
    // ══════════════════════════════════════════════════════════════════
    await t.test('8. Teacher Re-evaluation Scenario: Correct -> Incorrect Override', async () => {
      // Fetch response #3 (which was previously evaluated correct with 1.0 marks)
      const responses = await sql`
        SELECT r.* FROM public.student_question_responses r
        WHERE r.attempt_id = ${testAttempt.attempt_id}
        ORDER BY r.created_at ASC
      `;
      const targetResponse = responses[2]; // Question 3
      assert.equal(targetResponse.is_correct, true);

      // Teacher overrides Question 3 to 0 marks (incorrect, e.g. after plagiarism check or manual review)
      const evalRes = await AssessmentEvaluationEngine.evaluateAttempt({
        schoolId: PILOT_SCHOOL_ID,
        attemptId: testAttempt.attempt_id,
        manualEvaluations: [
          {
            response_id: targetResponse.id,
            marks_awarded: 0,
            is_correct: false,
            reason: 'Teacher moderation: Incomplete working steps shown'
          }
        ]
      });

      assert.equal(evalRes.evaluated_count, 10);

      // 1. Verify evaluation versioning in response_evaluations
      const evalVersions = await sql`
        SELECT * FROM public.response_evaluations
        WHERE response_id = ${targetResponse.id}
        ORDER BY evaluation_version ASC
      `;
      assert.equal(evalVersions.length, 2);
      assert.equal(evalVersions[0].evaluation_version, 1);
      assert.equal(evalVersions[0].is_current, false); // old version superseded
      assert.ok(evalVersions[0].superseded_at);

      assert.equal(evalVersions[1].evaluation_version, 2);
      assert.equal(evalVersions[1].is_current, true);
      assert.equal(Number(evalVersions[1].marks_awarded), 0);
      assert.equal(evalVersions[1].is_correct, false);

      // 2. Verify Canonical Result is recalculated: 7/10 (70%)
      const updatedResult = await AssessmentResultService.getResultByAttemptId({
        schoolId: PILOT_SCHOOL_ID,
        attemptId: testAttempt.attempt_id
      });
      assert.equal(Number(updatedResult.total_score), 7.0);
      assert.equal(Number(updatedResult.percentage), 70.0);
      assert.equal(updatedResult.correct_count, 7);
      assert.equal(updatedResult.incorrect_count, 3);

      // 3. Verify Mastery Evidence Superseding
      const supersededEv = await sql`
        SELECT * FROM public.mastery_evidence
        WHERE response_id = ${targetResponse.id}
          AND status = 'SUPERSEDED'
      `;
      assert.equal(supersededEv.length, 1);
      assert.equal(Number(supersededEv[0].score_ratio), 1.0); // old evidence was 1.0

      const activeEv = await sql`
        SELECT * FROM public.mastery_evidence
        WHERE response_id = ${targetResponse.id}
          AND status = 'ACTIVE'
      `;
      assert.equal(activeEv.length, 1);
      assert.equal(Number(activeEv[0].score_ratio), 0.0); // new active evidence is 0.0

      // 4. Verify Recalculated Student Mastery Profile
      const profiles = await MasteryAggregationEngine.getStudentMasteryProfile({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId
      });
      const fracProfile = profiles.find(p => p.competency_uuid === testCompetency.id || p.competency_id === testCompetency.code);
      assert.equal(Number(fracProfile.mastery_score), 70.0);
      assert.equal(fracProfile.mastery_state, 'PROFICIENT'); // dropped from MASTERED to PROFICIENT

      // 5. Verify Audit History
      const historyRows = await sql`
        SELECT * FROM public.student_competency_mastery_history
        WHERE student_id = ${testStudentId}
          AND competency_id = ${testCompetency.code}
        ORDER BY recorded_at DESC
      `;
      assert.ok(historyRows.length >= 2);
      assert.equal(Number(historyRows[0].new_mastery_score), 70.0);
      assert.equal(Number(historyRows[0].old_mastery_score), 80.0);
    });

    // ══════════════════════════════════════════════════════════════════
    // STEP 9: Failure & Concurrency Battery
    // ══════════════════════════════════════════════════════════════════
    await t.test('9. Failure Battery: Duplicate Submit, Weight Violation, and State Guards', async () => {
      // 9a: Student double submit (should be idempotent without error or duplicates)
      const resubmit = await AssessmentAttemptService.submitAttempt({
        schoolId: PILOT_SCHOOL_ID,
        attemptId: testAttempt.attempt_id,
        studentId: testStudentId
      });
      assert.ok(['submitted', 'evaluated'].includes(resubmit.status));

      // 9b: Cannot save responses after attempt is already finalized
      await assert.rejects(async () => {
        await AssessmentAttemptService.saveQuestionResponses({
          schoolId: PILOT_SCHOOL_ID,
          attemptId: testAttempt.attempt_id,
          studentId: testStudentId,
          responses: [{ snapshot_question_id: studentSnapshots[0].snapshot_id, answer: ['A'] }]
        });
      }, /Cannot save responses for attempt with status/);

      // 9c: Weight sum violation (competency weights sum to 0.70 instead of 1.00)
      await assert.rejects(async () => {
        await QuestionBankService.createQuestion({
          schoolId: PILOT_SCHOOL_ID,
          data: {
            question_text: 'Invalid weight sum question',
            competencies: [{ competency_id: testCompetency.id, weight: 0.70 }]
          }
        });
      }, /Competency weights must sum to 1.00/);

      // 9d: Cross-tenant isolation (attempt for school 999 must not be accessible by school 1)
      const [crossTenantCheck] = await sql`
        SELECT * FROM public.assessment_attempts
        WHERE id = ${testAttempt.attempt_id} AND school_id = 999
      `;
      assert.equal(crossTenantCheck, undefined);
    });

  } finally {
    // Teardown test artifacts cleanly in reverse dependency order
    try {
      if (testAttempt?.attempt_id) {
        await sql`DELETE FROM public.mastery_evidence WHERE attempt_id = ${testAttempt.attempt_id}`;
        await sql`DELETE FROM public.assessment_results WHERE attempt_id = ${testAttempt.attempt_id}`;
        await sql`DELETE FROM public.student_question_responses WHERE attempt_id = ${testAttempt.attempt_id}`;
        await sql`DELETE FROM public.assessment_attempts WHERE id = ${testAttempt.attempt_id}`;
      }
      if (testAssignment?.id) {
        await sql`DELETE FROM public.assessment_assignments WHERE id = ${testAssignment.id}`;
      }
      if (testAssessment?.id) {
        await sql`DELETE FROM public.assessment_question_snapshots WHERE assessment_id = ${testAssessment.id}`;
        await sql`DELETE FROM public.curriculum_v1_assessments WHERE id = ${testAssessment.id}`;
      }
      if (createdQuestionIds.length > 0) {
        await sql`DELETE FROM public.question_bank_items WHERE id = ANY(${createdQuestionIds})`;
      }
      if (testCompetency?.id) {
        if (testStudentId) {
          await sql`DELETE FROM public.mastery_evidence WHERE competency_id = ${testCompetency.id}`;
          await sql`DELETE FROM public.student_competency_mastery WHERE competency_uuid = ${testCompetency.id} OR competency_id = ${testCompetency.code}`;
          await sql`DELETE FROM public.student_competency_mastery_history WHERE competency_id = ${testCompetency.code}`;
        }
        await sql`DELETE FROM public.competencies WHERE id = ${testCompetency.id}`;
      }
      if (testLesson?.id) {
        await sql`DELETE FROM public.curriculum_nodes WHERE id = ${testLesson.id}`;
      }
      if (testCurriculum?.id) {
        await sql`DELETE FROM public.curricula WHERE id = ${testCurriculum.id}`;
      }
    } catch (err) {
      console.error('Error during test teardown:', err);
    }
  }
});
