import test, {mock} from 'node:test';
import assert from 'node:assert/strict';

test('resume returns only own saved responses for this paper; submitted attempts cannot reopen', async () => {
  let status = 'in_progress';
  let evaluations = 0;
  const sql = async (parts, ...values) => {
    const query = parts.join('?');
    if (query.includes('FROM public.assessment_assignments')) {
      assert.deepEqual(values, ['assignment', 7]);
      return [{id:'assignment', assessment_id:'paper', assessment_status:'published'}];
    }
    if (query.includes('FROM public.assessment_attempts')) {
      if (query.includes('WHERE id =')) return [{ id: 'attempt', status, student_id: 'student' }];
      assert.deepEqual(values, ['assignment', 'student', 7]);
      return [{id:'attempt',status,answers:[
        {snapshot_question_id:'snapshot',answer:'B',private_field:'omit'},
        {snapshot_question_id:'other-paper',answer:'omit'},
      ]}];
    }
    if (query.includes('UPDATE public.assessment_attempts')) {
      assert.match(query, /AND status = 'in_progress'/);
      assert.equal(values[2], 7);
      if (status !== 'in_progress') return [];
      status = 'submitted';
      return [{ id: 'attempt', status }];
    }
    throw new Error('Unexpected query');
  };
  mock.module('../../db.js', {defaultExport:sql});
  mock.module('../../services/assessmentSnapshotService.js', {defaultExport:{getAssessmentSnapshots:async()=>[{snapshot_id:'snapshot',question_snapshot:{question_text:'safe'}}]}});
  mock.module('../../services/assessmentEvaluationEngine.js', {
    defaultExport: { evaluateAttempt: async () => { evaluations++; } },
  });
  mock.module('../../services/questionBank/runtimeService.js', {namedExports:{assertStudentAssessmentAccess:async(_sql,scope)=>assert.equal(scope.studentId,'student')}});
  const {default:service}=await import('../../services/assessmentAttemptService.js');
  const result=await service.startAttempt({schoolId:7,assignmentId:'assignment',studentId:'student'});
  assert.equal(result.resumed,true);
  assert.deepEqual(result.answers,[{snapshot_question_id:'snapshot',answer:'B'}]);
  status='submitted';
  const submitted=await service.startAttempt({schoolId:7,assignmentId:'assignment',studentId:'student'});
  assert.equal(submitted.resumed,false);
  assert.equal(submitted.answers,undefined);
  assert.equal(submitted.questions,undefined);
  status = 'in_progress';
  const request = { schoolId: 7, attemptId: 'attempt', studentId: 'student', idempotencyKey: 'fixture-key' };
  const results = await Promise.all([service.submitAttempt(request), service.submitAttempt(request)]);
  assert.deepEqual(results.map(({status}) => status), ['submitted', 'submitted']);
  assert.equal(evaluations, 1);
});
