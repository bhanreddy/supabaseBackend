import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite, createSql } from './support/authoringFixture.js';
import Engine from '../services/remediation/remediationDecisionEngine.js';
import Recommendations from '../services/remediation/remediationRecommendationService.js';
import Lifecycle from '../services/remediation/remediationLifecycleService.js';
import { integrityReport } from '../services/remediation/integrityReport.js';
import { academicMetrics } from '../services/staffAcademicsService.js';
import { schoolDate } from '../services/academicScope.js';

test('school day rollover and measured zero are independent of the device timezone', async () => {
  assert.equal(await schoolDate(async () => [], 1, new Date('2026-12-16T20:00:00Z')), '2026-12-17');
  assert.equal(academicMetrics(null).actualCoveragePercentage, null);
  assert.equal(academicMetrics({actual_progress: 0}).differencePercentage, null);
  assert.equal(academicMetrics({actual_progress: '0', expected_progress: 0}).differencePercentage, 0);
  assert.equal(academicMetrics({actual_progress: 0, expected_progress: 50}).actualCoveragePercentage, 0);
});

test('isolated remediation migration, evaluation, persistence, audit and approval', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = createSql(db);
  const studentId = crypto.randomUUID(), teacherId = crypto.randomUUID();
  const target = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  await db.exec(`
    CREATE TABLE schools(id integer PRIMARY KEY);
    CREATE TABLE users(id uuid PRIMARY KEY);
    CREATE TABLE students(id uuid PRIMARY KEY,school_id int,deleted_at timestamptz);
    CREATE TABLE curriculum_v1_assessments(id uuid PRIMARY KEY);
    CREATE TABLE assessment_attempts(id uuid PRIMARY KEY);
    CREATE TABLE competencies(id uuid PRIMARY KEY, school_id int, code text, name text, category text, deleted_at timestamptz);
    CREATE TABLE student_competency_mastery(school_id int, student_id uuid, competency_uuid uuid,
      mastery_score numeric, confidence_score numeric, evidence_count int);
    INSERT INTO schools VALUES(1),(2);
    INSERT INTO students VALUES('${studentId}',1);
    INSERT INTO users VALUES('${teacherId}');
    INSERT INTO competencies VALUES ('${target}',1,'SUB','Subtraction','math',null),
      ('${first}',1,'PV','Place value','math',null), ('${second}',1,'TEN','Tens','math',null);
  `);
  for (const file of ['20260925_v461_deterministic_remediation_engine.sql','20261216_remediation_unknown_score.sql']) {
    await db.exec(fs.readFileSync(new URL('../migrations/'+file, import.meta.url),'utf8'));
  }
  const args = {schoolId:1,studentId,targetCompetencyId:target,db:sql};
  const evaluate = () => Engine.evaluateCompetency(args);
  const save = () => Recommendations.generateOrUpdateRecommendation(args);
  await t.test('refuses a student belonging to another tenant', async () => {
    await assert.rejects(Engine.evaluateCompetency({...args,schoolId:2}), {code:'STUDENT_NOT_FOUND'});
  });
  const missing = await save();
  assert.equal(missing.recommendation.mastery_score_at_creation,null);
  assert.equal(missing.recommendation.evidence_count_at_creation,0);
  const approve = () => Lifecycle.approveRecommendation({schoolId:1,teacherId,recommendationId:missing.recommendation.id,db:sql});
  await sql`INSERT INTO student_competency_mastery VALUES(1,${studentId},${target},90,90,10)`;
  await sql`INSERT INTO competency_prerequisites(school_id,competency_id,prerequisite_competency_id)
    VALUES(1,${target},${first})`;
  await t.test('no, low-confidence and insufficient prerequisite evidence require a diagnostic', async () => {
    assert.equal((await evaluate()).diagnostic_competency_id,first);
    await sql`INSERT INTO student_competency_mastery VALUES(1,${studentId},${first},0,0,8)`;
    assert.equal((await evaluate()).decision,'DIAGNOSTIC_REQUIRED');
    await sql`UPDATE student_competency_mastery SET confidence_score=1 WHERE competency_uuid=${first}`;
    assert.equal((await evaluate()).decision,'DIAGNOSTIC_REQUIRED');
    await sql`UPDATE student_competency_mastery SET confidence_score=60,evidence_count=2 WHERE competency_uuid=${first}`;
    assert.equal((await evaluate()).decision,'DIAGNOSTIC_REQUIRED');
  });
  await t.test('verified zero is a gap and 90% permits progression', async () => {
    await sql`UPDATE student_competency_mastery SET evidence_count=3 WHERE competency_uuid=${first}`;
    assert.equal((await evaluate()).root_gap.mastery_score,0);
    await sql`UPDATE student_competency_mastery SET mastery_score=90 WHERE competency_uuid=${first}`;
    assert.equal((await evaluate()).decision,'CONTINUE_PROGRESSION');
    const otherStudent=crypto.randomUUID();
    await sql`INSERT INTO students VALUES(${otherStudent},1)`;
    await sql`INSERT INTO student_competency_mastery SELECT school_id,${otherStudent},competency_uuid,
      mastery_score,confidence_score,evidence_count FROM student_competency_mastery WHERE student_id=${studentId}`;
    assert.equal((await Recommendations.generateOrUpdateRecommendation({...args,studentId:otherStudent})).action,'NO_INTERVENTION');
    assert.equal((await sql`SELECT * FROM remediation_recommendations WHERE student_id=${otherStudent}`).length,0);
  });
  await t.test('a verified 35% gap survives a missing sibling and counts come from evidence',async()=>{
    await sql`UPDATE student_competency_mastery SET mastery_score=35 WHERE competency_uuid=${first}`;
    await sql`INSERT INTO competency_prerequisites(school_id,competency_id,prerequisite_competency_id)
      VALUES(1,${target},${second})`;
    const {decision,recommendation}=await save();
    assert.equal(decision.decision,'PREREQUISITE_REMEDIATION');
    assert.equal(decision.unknown_prerequisites[0].competency_id,second);
    assert.equal(Number(recommendation.confidence_at_creation),0.9);
    assert.equal(recommendation.evidence_count_at_creation,10);
  });
  await t.test('legacy flags are read-only, paged and tenant scoped',async()=>{
    await sql`UPDATE remediation_recommendations SET algorithm_version='remediation-v1',
      confidence_at_creation=.8, evidence_count_at_creation=5`;
    const before=await sql`SELECT * FROM remediation_recommendations`;
    const report=await integrityReport({schoolId:1,db:sql,limit:1});
    assert.ok(report.items[0].reasons.includes('POSSIBLE_LEGACY_DEFAULTS'));
    assert.deepEqual((await integrityReport({schoolId:2,db:sql})).items,[]);
    assert.deepEqual(await sql`SELECT * FROM remediation_recommendations`,before);
    await assert.rejects(approve,{code:'STALE_RECOMMENDATION'});
  });
  await t.test('approval rechecks evidence and protects teacher decisions',async()=>{
    await save();
    await sql`UPDATE student_competency_mastery SET evidence_count=4 WHERE competency_uuid=${first}`;
    await assert.rejects(approve,{code:'STALE_RECOMMENDATION'});
    await save();
    await sql`UPDATE student_competency_mastery SET mastery_score=90 WHERE competency_uuid=${first}`;
    await assert.rejects(approve,{code:'STALE_RECOMMENDATION'});
    assert.equal((await sql`SELECT * FROM remediation_assignments`).length,0);
    await save();
    assert.equal((await approve()).assignment.competency_id,second);
    assert.equal((await save()).action,'KEPT_APPROVED');
    await assert.rejects(approve,{code:'INVALID_STATE_TRANSITION'});
  });
});
