import sql from '../db.js';
import {studentSnapshot,assertSelection} from './questionBank/serializers.js';
import {buildQuestionSnapshot,assertProjectionAssigned,assertStudentAssessmentAccess} from './questionBank/runtimeService.js';

/**
 * Assessment Snapshot Service (ASM-004, ASM-005)
 * Manages assessment publication, freezing question definitions, options,
 * rubrics, and competency weights into immutable historical snapshots.
 */
class AssessmentSnapshotService {
  /**
   * Publish assessment and freeze question snapshots atomically.
   */
  static async publishAssessment({ schoolId, assessmentId, questionIds = [], userId = null, selectionResolutions=[] }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;

    return sql.begin(async (tx) => {
      // 1. Lock assessment for update
      const [assessment] = await tx`
        SELECT * FROM public.curriculum_v1_assessments
        WHERE id = ${assessmentId}
          AND school_id = ${numericSchoolId}
          AND deleted_at IS NULL
        FOR UPDATE
      `;

      if (!assessment) {
        const err = new Error('Assessment not found');
        err.code = 'CURRICULUM_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      if (assessment.status === 'published') {
        const err = new Error('Assessment is already published. Published assessments cannot be re-published.');
        err.code = 'INVALID_STATE_TRANSITION';
        err.statusCode = 409;
        throw err;
      }

      // 2. Resolve questions to snapshot
      let questionsToSnapshot = [];

      if (Array.isArray(questionIds) && questionIds.length > 0) {
        // Fetch specified questions from question_bank_items
        const qRows = await tx`
          SELECT q.*,
            COALESCE(
              json_agg(DISTINCT jsonb_build_object(
                'competency_id', qcm.competency_id,
                'weight', qcm.weight
              )) FILTER (WHERE qcm.competency_id IS NOT NULL), '[]'::json
            ) AS comp_weights,
            COALESCE(
              json_agg(DISTINCT jsonb_build_object(
                'outcome_id', qom.outcome_id,
                'weight', qom.weight
              )) FILTER (WHERE qom.outcome_id IS NOT NULL), '[]'::json
            ) AS out_weights
          FROM public.question_bank_items q
          LEFT JOIN public.question_competency_mappings qcm ON qcm.question_id = q.id
          LEFT JOIN public.question_outcome_mappings qom ON qom.question_id = q.id
          WHERE q.id = ANY(${questionIds})
            AND (q.school_id = ${numericSchoolId} OR (q.school_id IS NULL AND q.status='active'))
            AND q.status='active'
            AND q.deleted_at IS NULL
          GROUP BY q.id
        `;
        questionsToSnapshot = qRows;
        if(qRows.length!==new Set(questionIds).size)throw Object.assign(new Error('Some selected questions are unavailable'),{statusCode:403,code:'QUESTION_SELECTION_UNAVAILABLE'});
        questionsToSnapshot.sort((a,b)=>questionIds.indexOf(a.id)-questionIds.indexOf(b.id));
        for(const q of questionsToSnapshot)await assertProjectionAssigned(tx,q,numericSchoolId);
      } else {
        // Check if assessment has questions in curriculum_assessment_questions
        const existingQs = await tx`
          SELECT * FROM public.curriculum_assessment_questions
          WHERE assessment_id = ${assessmentId}
          ORDER BY sequence ASC
        `;

        if (existingQs.length > 0) {
          // Promote/bridge curriculum_assessment_questions to question_bank_items so they are durable
          for (const eq of existingQs) {
            const [qItem] = await tx`
              INSERT INTO public.question_bank_items (
                school_id, question_text, question_type, default_marks,
                options, correct_answer, difficulty, created_by
              ) VALUES (
                ${numericSchoolId}, ${eq.question}, ${eq.type}, ${eq.marks},
                ${eq.options ? tx.json(eq.options) : null},
                ${eq.correct_answer ? tx.json(eq.correct_answer) : null},
                ${eq.difficulty || 'medium'}, ${userId || null}
              )
              RETURNING *
            `;

            // If question has outcomes attached, map them
            const outWeights = [];
            if (Array.isArray(eq.outcomes)) {
              for (const outcomeId of eq.outcomes) {
                await tx`
                  INSERT INTO public.question_outcome_mappings (
                    question_id, outcome_id, weight
                  ) VALUES (
                    ${qItem.id}, ${outcomeId}, 1.000
                  )
                  ON CONFLICT DO NOTHING
                `;
                outWeights.push({ outcome_id: outcomeId, weight: 1.000 });
              }
            }

            questionsToSnapshot.push({
              ...qItem,
              comp_weights: [],
              out_weights: outWeights
            });
          }
        }
      }

      if (questionsToSnapshot.length === 0) {
        const err = new Error('Cannot publish an assessment with zero questions');
        err.code = 'CURRICULUM_VALIDATION_ERROR';
        err.statusCode = 400;
        throw err;
      }

      const constraints=assertSelection(questionsToSnapshot.map(q=>({code:q.code,metadata:q.metadata})),selectionResolutions);
      if(constraints.length)await tx`INSERT INTO public.curriculum_audit_logs(actor_id,actor_type,school_id,action,entity_type,entity_id,after_state)
        VALUES(${userId},'SCHOOL_USER',${numericSchoolId},'ASSESSMENT_SELECTION_RESOLVED','ASSESSMENT',${assessmentId},${tx.json({constraints})})`;
      // 3. Clear any draft snapshots if any existed
      await tx`
        DELETE FROM public.assessment_question_snapshots
        WHERE assessment_id = ${assessmentId}
      `;

      // 4. Insert frozen question snapshots
      let totalCalculatedMarks = 0;
      let seq = 1;
      const createdSnapshots = [];

      for (const q of questionsToSnapshot) {
        const marks = Number(q.default_marks || 1.0);
        totalCalculatedMarks += marks;

        const snapshotData = buildQuestionSnapshot(q);

        const [snap] = await tx`
          INSERT INTO public.assessment_question_snapshots (
            assessment_id, question_id, question_version, sequence,
            marks, question_snapshot, competency_weights, outcome_weights
          ) VALUES (
            ${assessmentId}, ${q.id}, ${q.version || 1}, ${seq},
            ${marks}, ${tx.json(snapshotData)},
            ${tx.json(q.comp_weights || [])}, ${tx.json(q.out_weights || [])}
          )
          RETURNING *
        `;

        createdSnapshots.push(snap);
        seq++;
      }

      // 5. Update assessment to published
      const [updatedAssessment] = await tx`
        UPDATE public.curriculum_v1_assessments
        SET status = 'published',
            published_at = now(),
            published_by = ${userId || null},
            question_count = ${createdSnapshots.length},
            total_marks = ${totalCalculatedMarks},
            updated_at = now()
        WHERE id = ${assessmentId}
        RETURNING *
      `;

      return {
        assessment: updatedAssessment,
        snapshots: createdSnapshots
      };
    });
  }

  /**
   * Get frozen question snapshots for a published assessment.
   * If studentView is true, strips correct_answer and rubrics.
   */
  static async getAssessmentSnapshots({ schoolId, assessmentId, studentView = false, studentId=null }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    if(studentView)await assertStudentAssessmentAccess(sql,{schoolId:numericSchoolId,assessmentId,studentId});

    const snapshots = await sql`
      SELECT s.id AS snapshot_id, s.assessment_id, s.question_id, s.question_version,
             s.sequence, s.marks, s.question_snapshot, s.competency_weights,
             s.outcome_weights, s.created_at
      FROM public.assessment_question_snapshots s
      JOIN public.curriculum_v1_assessments a ON a.id = s.assessment_id
      WHERE s.assessment_id = ${assessmentId}
        AND a.school_id = ${numericSchoolId} AND a.status='published' AND a.deleted_at IS NULL
      ORDER BY s.sequence ASC
    `;

    if (studentView) {
      return snapshots.map(studentSnapshot);
    }

    return snapshots;
  }
}

export default AssessmentSnapshotService;
