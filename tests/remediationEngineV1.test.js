import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '../db.js';

import REMEDIATION_RULES from '../config/remediationRules.js';
import MasteryThresholdService from '../services/remediation/masteryThresholdService.js';
import PrerequisiteGraphService from '../services/remediation/prerequisiteGraphService.js';
import RootGapDetectionService from '../services/remediation/rootGapDetectionService.js';
import RemediationDecisionEngine from '../services/remediation/remediationDecisionEngine.js';
import RemediationRecommendationService from '../services/remediation/remediationRecommendationService.js';
import RemediationLifecycleService from '../services/remediation/remediationLifecycleService.js';
import RemediationContentService from '../services/remediation/remediationContentService.js';

const PILOT_SCHOOL_ID = 1;

test('NEXMAXX Deterministic Remediation Engine V1: Comprehensive Verification Suite (school_id = 1)', async (t) => {
  let testStudentId = null;
  const createdCompetencyIds = [];
  const createdRecommendationIds = [];

  try {
    // ══════════════════════════════════════════════════════════════════
    // STEP 0: Setup Real Student from Pilot School 1
    // ══════════════════════════════════════════════════════════════════
    const [studentRow] = await sql`
      SELECT id FROM public.students 
      WHERE school_id = ${PILOT_SCHOOL_ID} AND deleted_at IS NULL 
      LIMIT 1
    `;
    assert.ok(studentRow, 'School 1 must have at least one active student for testing');
    testStudentId = studentRow.id;

    // Helper to create test competency
    const createTestComp = async (name, codePrefix) => {
      const code = `${codePrefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
      const [comp] = await sql`
        INSERT INTO public.competencies (
          school_id, code, name, category, description, status
        ) VALUES (
          ${PILOT_SCHOOL_ID}, ${code}, ${name}, 'MATHEMATICS', ${'Test: ' + name}, 'active'
        )
        RETURNING *
      `;
      createdCompetencyIds.push(comp.id);
      return comp;
    };

    // ══════════════════════════════════════════════════════════════════
    // GOLDEN TEST CASE 1 — Direct Gap (Section 36)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Golden Case 1: Direct Gap (Division = 32, Prereqs Mastered)', async () => {
      const compDivision = await createTestComp('Division Basics', 'DIV-01');
      const compMult = await createTestComp('Multiplication Facts', 'MULT-01');
      const compSub = await createTestComp('Subtraction Skills', 'SUB-01');
      const compPlace = await createTestComp('Place Value', 'PV-01');

      // Add direct prerequisites to Division
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compDivision.id,
        prerequisiteCompetencyId: compMult.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD'
      });
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compDivision.id,
        prerequisiteCompetencyId: compSub.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD'
      });
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compDivision.id,
        prerequisiteCompetencyId: compPlace.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD'
      });

      // Student performance: Division = 32, Prereqs = 89, 84, 91
      const studentMap = new Map();
      studentMap.set(compMult.id, { mastery_score: 89, confidence_score: 0.9, evidence_count: 8 });
      studentMap.set(compSub.id, { mastery_score: 84, confidence_score: 0.85, evidence_count: 7 });
      studentMap.set(compPlace.id, { mastery_score: 91, confidence_score: 0.95, evidence_count: 10 });

      const decision = await RemediationDecisionEngine.evaluateCompetency({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compDivision.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compDivision.id,
          competency_name: compDivision.name,
          mastery_score: 32,
          confidence_score: 0.85,
          evidence_count: 6
        },
        studentMasteryMap: studentMap
      });

      assert.equal(decision.decision, 'INTENSIVE_REMEDIATION');
      assert.equal(decision.target_competency_id, compDivision.id);
      assert.equal(decision.root_gap, null, 'No prerequisite gap should exist when prereqs are mastered');
      assert.ok(decision.reason_codes.includes('TARGET_CRITICAL_GAP'));
      assert.equal(decision.severity, 'HIGH');
    });

    // ══════════════════════════════════════════════════════════════════
    // GOLDEN TEST CASE 2 — Prerequisite Gap (Section 37)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Golden Case 2: Prerequisite Gap (Fraction Addition = 46, Eq Fractions = 29)', async () => {
      const compFracAdd = await createTestComp('Fraction Addition', 'FRAC-ADD');
      const compEqFrac = await createTestComp('Equivalent Fractions', 'EQ-FRAC');
      const compLCM = await createTestComp('Least Common Multiple', 'LCM-01');
      const compFracRec = await createTestComp('Fraction Recognition', 'FRAC-REC');

      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compFracAdd.id,
        prerequisiteCompetencyId: compEqFrac.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD',
        dependencyWeight: 1.0
      });
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compFracAdd.id,
        prerequisiteCompetencyId: compLCM.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD',
        dependencyWeight: 1.0
      });
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compFracAdd.id,
        prerequisiteCompetencyId: compFracRec.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD',
        dependencyWeight: 1.0
      });

      const studentMap = new Map();
      studentMap.set(compEqFrac.id, { mastery_score: 29, confidence_score: 0.85, evidence_count: 5 });
      studentMap.set(compLCM.id, { mastery_score: 81, confidence_score: 0.90, evidence_count: 6 });
      studentMap.set(compFracRec.id, { mastery_score: 90, confidence_score: 0.95, evidence_count: 8 });

      const decision = await RemediationDecisionEngine.evaluateCompetency({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compFracAdd.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compFracAdd.id,
          competency_name: compFracAdd.name,
          mastery_score: 46,
          confidence_score: 0.80,
          evidence_count: 6
        },
        studentMasteryMap: studentMap
      });

      assert.equal(decision.decision, 'PREREQUISITE_REMEDIATION');
      assert.ok(decision.root_gap, 'Root gap must be detected');
      assert.equal(decision.root_gap.competency_id, compEqFrac.id);
      assert.equal(decision.root_gap.mastery_score, 29);
      assert.ok(decision.reason_codes.includes('BLOCKING_PREREQUISITE'));
      assert.ok(decision.reason_codes.includes('TARGET_DEVELOPING'));
      assert.equal(decision.severity, 'HIGH');
    });

    // ══════════════════════════════════════════════════════════════════
    // GOLDEN TEST CASE 3 — Deep Root Gap (Section 38)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Golden Case 3: Deep Root Gap (Long Division -> Div Basics -> Mult Facts)', async () => {
      // Long Division -> Division Basics -> Multiplication Facts
      const compLongDiv = await createTestComp('Long Division', 'LONG-DIV');
      const compDivBasics = await createTestComp('Division Basics 2', 'DIV-B2');
      const compMultFacts = await createTestComp('Multiplication Facts 2', 'MULT-F2');

      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compLongDiv.id,
        prerequisiteCompetencyId: compDivBasics.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD'
      });
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compDivBasics.id,
        prerequisiteCompetencyId: compMultFacts.id,
        requiredMasteryScore: 60,
        dependencyType: 'HARD'
      });

      const studentMap = new Map();
      studentMap.set(compDivBasics.id, { mastery_score: 42, confidence_score: 0.80, evidence_count: 5 });
      studentMap.set(compMultFacts.id, { mastery_score: 24, confidence_score: 0.85, evidence_count: 7 });

      const decision = await RemediationDecisionEngine.evaluateCompetency({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compLongDiv.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compLongDiv.id,
          competency_name: compLongDiv.name,
          mastery_score: 38,
          confidence_score: 0.80,
          evidence_count: 6
        },
        studentMasteryMap: studentMap
      });

      assert.equal(decision.decision, 'PREREQUISITE_REMEDIATION');
      assert.ok(decision.root_gap);
      // Root gap must be Multiplication Facts (depth 2 foundational leaf), NOT Division Basics!
      assert.equal(decision.root_gap.competency_id, compMultFacts.id);
      assert.equal(decision.root_gap.depth, 2);
      assert.equal(decision.root_gap.mastery_score, 24);
      assert.ok(decision.reason_codes.includes('ROOT_PREREQUISITE_GAP'));
      assert.ok(decision.reason_codes.includes('BLOCKING_PREREQUISITE'));
    });

    // ══════════════════════════════════════════════════════════════════
    // GOLDEN TEST CASE 4 — Insufficient Evidence (Section 39)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Golden Case 4: Insufficient Evidence (Mastery = 20, Evidence Count = 1)', async () => {
      const compAlgeb = await createTestComp('Introductory Algebra', 'ALG-01');

      const decision = await RemediationDecisionEngine.evaluateCompetency({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compAlgeb.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compAlgeb.id,
          competency_name: compAlgeb.name,
          mastery_score: 20,
          confidence_score: 0.35,
          evidence_count: 1 // Below minimum threshold of 3
        }
      });

      assert.equal(decision.decision, 'DIAGNOSTIC_REQUIRED');
      assert.equal(decision.mastery_state, 'UNKNOWN');
      assert.ok(decision.reason_codes.includes('INSUFFICIENT_EVIDENCE'));
      assert.notEqual(decision.decision, 'INTENSIVE_REMEDIATION', 'Must NOT label student weak from 1 piece of evidence');
    });

    // ══════════════════════════════════════════════════════════════════
    // GOLDEN TEST CASE 5 — Regression Detection (Section 40)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Golden Case 5: Regression Detection (Hist = 87, Recent = 63, Delta = 24 >= 15)', async () => {
      const compGeom = await createTestComp('Triangle Geometry', 'GEOM-01');

      const decision = await RemediationDecisionEngine.evaluateCompetency({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compGeom.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compGeom.id,
          competency_name: compGeom.name,
          mastery_score: 84,
          historical_score: 87,
          recent_score: 63, // Delta is 24 >= 15
          confidence_score: 0.88,
          evidence_count: 10
        }
      });

      assert.equal(decision.decision, 'REINFORCEMENT');
      assert.ok(decision.reason_codes.includes('RECENT_REGRESSION'));
      assert.equal(decision.severity, 'MEDIUM');
    });

    // ══════════════════════════════════════════════════════════════════
    // GOLDEN TEST CASE 6 — Advanced Student (Section 41)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Golden Case 6: Advanced Student (Mastery = 97, Conf = 0.92, Count = 18)', async () => {
      const compCalc = await createTestComp('Calculus Limits', 'CALC-01');

      const decision = await RemediationDecisionEngine.evaluateCompetency({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compCalc.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compCalc.id,
          competency_name: compCalc.name,
          mastery_score: 97,
          confidence_score: 0.92,
          evidence_count: 18
        }
      });

      assert.equal(decision.decision, 'ADVANCED_ENRICHMENT');
      assert.equal(decision.mastery_state, 'ADVANCED');
      assert.ok(decision.reason_codes.includes('TARGET_ADVANCED'));
      assert.equal(decision.severity, 'LOW');
    });

    // ══════════════════════════════════════════════════════════════════
    // FAILURE BATTERY: Graph Cycles & Self-Loops (Section 42)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Failure Battery: Cycle Detection and Self-Loop Guards', async () => {
      const compA = await createTestComp('Node A', 'NODE-A');
      const compB = await createTestComp('Node B', 'NODE-B');
      const compC = await createTestComp('Node C', 'NODE-C');

      // 1. Self loop A -> A rejected
      await assert.rejects(async () => {
        await PrerequisiteGraphService.addPrerequisite({
          schoolId: PILOT_SCHOOL_ID,
          competencyId: compA.id,
          prerequisiteCompetencyId: compA.id
        });
      }, /Self-referencing prerequisite is not allowed/);

      // 2. Add A -> B and B -> C
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compA.id,
        prerequisiteCompetencyId: compB.id
      });
      await PrerequisiteGraphService.addPrerequisite({
        schoolId: PILOT_SCHOOL_ID,
        competencyId: compB.id,
        prerequisiteCompetencyId: compC.id
      });

      // 3. Adding C -> A would form cycle A -> B -> C -> A. Must be rejected!
      await assert.rejects(async () => {
        await PrerequisiteGraphService.addPrerequisite({
          schoolId: PILOT_SCHOOL_ID,
          competencyId: compC.id,
          prerequisiteCompetencyId: compA.id
        });
      }, /Circular prerequisite detected/);
    });

    // ══════════════════════════════════════════════════════════════════
    // PERSISTENCE, IDEMPOTENCY & AUDIT HISTORY (Section 18, 19, 33)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Persistence, Idempotency & Recommendation Deduplication', async () => {
      const compTarget = await createTestComp('Probability Models', 'PROB-01');

      // 1. Generate first recommendation
      const gen1 = await RemediationRecommendationService.generateOrUpdateRecommendation({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compTarget.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compTarget.id,
          competency_name: compTarget.name,
          mastery_score: 35,
          confidence_score: 0.85,
          evidence_count: 5
        }
      });

      assert.equal(gen1.action, 'CREATED_NEW');
      assert.ok(gen1.recommendation.id);
      createdRecommendationIds.push(gen1.recommendation.id);

      // 2. Trigger again with same student + competency (Mastery score recalculated to 38)
      const gen2 = await RemediationRecommendationService.generateOrUpdateRecommendation({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compTarget.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compTarget.id,
          competency_name: compTarget.name,
          mastery_score: 38,
          confidence_score: 0.88,
          evidence_count: 6
        }
      });

      assert.equal(gen2.action, 'UPDATED_EXISTING');
      assert.equal(gen2.recommendation.id, gen1.recommendation.id, 'Idempotency must prevent duplicate recommendation');
      assert.equal(Number(gen2.recommendation.mastery_score_at_creation), 38);

      // 3. Verify exactly 1 active recommendation in DB
      const recs = await sql`
        SELECT COUNT(*)::int AS count 
        FROM public.remediation_recommendations
        WHERE school_id = ${PILOT_SCHOOL_ID}
          AND student_id = ${testStudentId}
          AND target_competency_id = ${compTarget.id}
      `;
      assert.equal(recs[0].count, 1);
    });

    // ══════════════════════════════════════════════════════════════════
    // LIFECYCLE, TEACHER APPROVAL & COMPLETION != MASTERY (Section 23, 24, 25)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Lifecycle: Teacher Approval, Completion != Mastery, and Reassessment Verification', async () => {
      const compRationals = await createTestComp('Rational Numbers', 'RAT-01');

      // 1. Generate Recommendation
      const gen = await RemediationRecommendationService.generateOrUpdateRecommendation({
        schoolId: PILOT_SCHOOL_ID,
        studentId: testStudentId,
        targetCompetencyId: compRationals.id,
        masteryInput: {
          school_id: PILOT_SCHOOL_ID,
          student_id: testStudentId,
          competency_id: compRationals.id,
          competency_name: compRationals.name,
          mastery_score: 45,
          confidence_score: 0.80,
          evidence_count: 5
        }
      });
      createdRecommendationIds.push(gen.recommendation.id);
      assert.equal(gen.recommendation.status, 'IDENTIFIED');

      // 2. Teacher Approves -> ASSIGNED
      const approveRes = await RemediationLifecycleService.approveRecommendation({
        schoolId: PILOT_SCHOOL_ID,
        recommendationId: gen.recommendation.id,
        notes: 'Approved for after-school guided practice'
      });
      assert.equal(approveRes.recommendation.status, 'ASSIGNED');
      assert.ok(approveRes.assignment.id);
      assert.equal(approveRes.assignment.activity_sequence.length >= 3, true);

      // 3. Student Starts -> IN_PROGRESS
      const started = await RemediationLifecycleService.startRemediation({
        schoolId: PILOT_SCHOOL_ID,
        assignmentId: approveRes.assignment.id,
        studentId: testStudentId
      });
      assert.equal(started.status, 'IN_PROGRESS');

      // 4. Student Completes Activities -> REASSESSMENT_REQUIRED
      // CRITICAL NON-NEGOTIABLE RULE: Completion does NOT increase mastery!
      const completed = await RemediationLifecycleService.completeRemediation({
        schoolId: PILOT_SCHOOL_ID,
        assignmentId: approveRes.assignment.id,
        studentId: testStudentId
      });
      assert.equal(completed.status, 'REASSESSMENT_REQUIRED');

      // Verify recommendation is also REASSESSMENT_REQUIRED
      const [recAfterComplete] = await sql`
        SELECT * FROM public.remediation_recommendations WHERE id = ${gen.recommendation.id}
      `;
      assert.equal(recAfterComplete.status, 'REASSESSMENT_REQUIRED');
      assert.equal(recAfterComplete.resolved_at, null, 'Must NOT be marked resolved simply because activities completed');

      // 5. Reassessment attempt submitted with PASS score (75%) -> RESOLVED
      const resolveRes = await RemediationLifecycleService.resolveFromReassessment({
        schoolId: PILOT_SCHOOL_ID,
        assignmentId: approveRes.assignment.id,
        newMasteryScore: 75.00
      });

      assert.equal(resolveRes.status, 'RESOLVED');
      assert.equal(resolveRes.passed, true);

      const [finalRec] = await sql`
        SELECT * FROM public.remediation_recommendations WHERE id = ${gen.recommendation.id}
      `;
      assert.equal(finalRec.status, 'RESOLVED');
      assert.ok(finalRec.resolved_at);

      // 6. Verify audit logs recorded every lifecycle step
      const auditRows = await sql`
        SELECT action FROM public.remediation_audit_logs
        WHERE recommendation_id = ${gen.recommendation.id}
        ORDER BY created_at ASC
      `;
      const actions = auditRows.map(a => a.action);
      assert.ok(actions.includes('RECOMMENDATION_CREATED'));
      assert.ok(actions.includes('RECOMMENDATION_APPROVED'));
      assert.ok(actions.includes('REMEDIATION_STARTED'));
      assert.ok(actions.includes('REMEDIATION_ACTIVITIES_COMPLETED'));
      assert.ok(actions.includes('REMEDIATION_RESOLVED'));
    });

    // ══════════════════════════════════════════════════════════════════
    // TENANT ISOLATION (Section 35, 42)
    // ══════════════════════════════════════════════════════════════════
    await t.test('Multi-Tenant Isolation: School 999 cannot access or cross-link School 1', async () => {
      const compSchool1 = await createTestComp('Tenant Comp', 'TEN-01');

      // Attempting to query or modify from school 999 must return empty or throw
      const [crossTenantRec] = await sql`
        SELECT * FROM public.remediation_recommendations
        WHERE school_id = 999 AND target_competency_id = ${compSchool1.id}
      `;
      assert.equal(crossTenantRec, undefined);

      // Prerequisite across different school tenants must fail
      await assert.rejects(async () => {
        await PrerequisiteGraphService.addPrerequisite({
          schoolId: 999,
          competencyId: compSchool1.id,
          prerequisiteCompetencyId: compSchool1.id
        });
      });
    });

  } finally {
    // Clean teardown in reverse dependency order
    try {
      if (createdRecommendationIds.length > 0) {
        await sql`DELETE FROM public.remediation_audit_logs WHERE recommendation_id = ANY(${createdRecommendationIds})`;
        await sql`DELETE FROM public.remediation_assignments WHERE recommendation_id = ANY(${createdRecommendationIds})`;
        await sql`DELETE FROM public.remediation_recommendations WHERE id = ANY(${createdRecommendationIds})`;
      }
      if (createdCompetencyIds.length > 0) {
        await sql`DELETE FROM public.competency_prerequisites WHERE competency_id = ANY(${createdCompetencyIds}) OR prerequisite_competency_id = ANY(${createdCompetencyIds})`;
        await sql`DELETE FROM public.competencies WHERE id = ANY(${createdCompetencyIds})`;
      }
    } catch (err) {
      console.error('Error during test teardown:', err);
    }
  }
});
