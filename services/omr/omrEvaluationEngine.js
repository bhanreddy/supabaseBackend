import { publishedKey } from './omrPaper.js';
/**
 * SchoolIMS — OMR Evaluation Engine (Engine C)
 * Converts detected answers + answer key + marking scheme into official academic marks.
 * Integrates directly with SchoolIMS `marks` table without duplicate schemas.
 */

import sql from '../../db.js';
import { OmrUserError, OMR_USER_MESSAGES } from './omrErrors.js';
import { authorizeExamOnlyMarkRow, loadMarksActor } from '../examOnlySubjectService.js';

export { evaluateAnswers, normalizeDetectedAnswers, MULTIPLE_ANSWER_BEHAVIOR } from './omrScoring.js';

/**
 * Persists evaluated scan and per-question answers into the database.
 */
export async function saveEvaluatedScan({
  schoolId,
  batchId = null,
  omrExamId,
  sheetId,
  clientScanId = null,
  studentEnrollmentId = null,
  detectedRollNumber = null,
  imageUrl = null,
  imageHash = null,
  qrPayload = null,
  deviceId = null,
  evidenceExpiresAt = null,
  qualityScore = 'GOOD',
  qualityMetrics = {},
  overallConfidence = 0,
  confidenceThreshold = 70,
  evaluation,
  scannedBy = null,
  replaceExisting = false,
  answerKeyId,
  tx,
}) {
  // The caller holds the exam row lock through the save and audit.
  const [existing] = await tx`
      SELECT id, status, student_enrollment_id, sheet_id, total_score
        FROM omr_scans WHERE school_id = ${schoolId} AND omr_exam_id = ${omrExamId}
          AND status <> 'SUPERSEDED' AND (sheet_id = ${sheetId}
            OR student_enrollment_id = ${studentEnrollmentId}) FOR UPDATE
    `;
  if (existing) {
    if (
      !replaceExisting ||
      existing.status === 'FINALIZED' ||
      existing.student_enrollment_id !== studentEnrollmentId ||
      existing.sheet_id !== sheetId
    ) {
      throw new OmrUserError(OMR_USER_MESSAGES.DUPLICATE_SHEET, 409, 'DUPLICATE_SHEET');
    }
    // Keep the original capture, its decisions, and the original client receipt.
    await tx`UPDATE omr_scans SET status='SUPERSEDED',sheet_id='OLD-'||id::text,
        exception_resolved=true,updated_at=now() WHERE id=${existing.id} AND school_id=${schoolId}`;
    await tx`UPDATE omr_review_items SET status='dismissed' WHERE scan_id=${existing.id}
        AND school_id=${schoolId} AND status='pending'`;
  }
  let status = 'PROCESSED';
  let exceptionType = null;
  let exceptionResolved = true;

  if (qualityScore === 'REJECT') {
    status = 'REJECTED';
    exceptionType = 'POOR_SCAN_QUALITY';
    exceptionResolved = false;
  } else if (!studentEnrollmentId) {
    status = 'REVIEW_REQUIRED';
    exceptionType = 'UNIDENTIFIED_STUDENT';
    exceptionResolved = false;
  } else if (
    evaluation.multipleCount > 0 ||
    evaluation.evaluatedAnswers.some((a) => a.isAmbiguous || a.confidence < confidenceThreshold)
  ) {
    status = 'REVIEW_REQUIRED';
    exceptionType = evaluation.multipleCount > 0 ? 'MULTIPLE_ANSWERS' : 'AMBIGUOUS_BUBBLE';
    exceptionResolved = false;
  } else if (overallConfidence < confidenceThreshold) {
    status = 'REVIEW_REQUIRED';
    exceptionType = 'LOW_CONFIDENCE';
    exceptionResolved = false;
  }

  const [scan] = await tx`
      INSERT INTO omr_scans (
        school_id, batch_id, omr_exam_id, sheet_id, client_scan_id,
        student_enrollment_id, detected_roll_number, status, image_url,
        quality_score, quality_metrics, overall_confidence,
        correct_count, wrong_count, blank_count, multiple_count,
        total_score, max_possible_score, percentage,
        exception_type, exception_resolved, scanned_by, answer_key_id, raw_capture,
        qr_payload, image_hash, device_id, evidence_expires_at, replaced_scan_id
      ) VALUES (
        ${schoolId}, ${batchId}, ${omrExamId}, ${sheetId}, ${clientScanId},
        ${studentEnrollmentId}, ${detectedRollNumber}, ${status}, ${imageUrl},
        ${qualityScore}, ${tx.json(qualityMetrics)}, ${overallConfidence},
        ${evaluation.correctCount}, ${evaluation.wrongCount}, ${evaluation.blankCount}, ${evaluation.multipleCount},
        ${evaluation.totalScore}, ${evaluation.maxPossibleScore}, ${evaluation.percentage},
        ${exceptionType}, ${exceptionResolved}, ${scannedBy}, ${answerKeyId},
        ${tx.json({
          sheetId,
          answerKeyId,
          score: evaluation.totalScore,
          maximum: evaluation.maxPossibleScore,
          answers: evaluation.evaluatedAnswers.map(({ crop, ...answer }) => answer),
        })},
        ${qrPayload ? tx.json(qrPayload) : null}, ${imageHash}, ${deviceId}, ${evidenceExpiresAt}, ${existing?.id ?? null}
      )
      RETURNING id, sheet_id, status, total_score, percentage
    `;

  const inserted = !existing;

  for (const ans of evaluation.evaluatedAnswers) {
    await tx`
        INSERT INTO omr_scan_answers (
          school_id, scan_id, question_number, detected_option,
          confidence, fill_ratio, is_multiple, is_blank, is_ambiguous,
          is_correct, marks_awarded, manual_override_option, all_options_darkness, evidence_crop
        ) VALUES (
          ${schoolId}, ${scan.id}, ${ans.questionNumber}, ${ans.detectedOption},
          ${ans.confidence}, ${ans.fillRatio || 0}, ${ans.isMultiple}, ${ans.isBlank}, ${ans.isAmbiguous},
          ${ans.isCorrect}, ${ans.marksAwarded}, ${ans.manualOverrideOption}, ${tx.json(ans.allOptions)}, ${ans.crop}
        )
      `;

    if (ans.isAmbiguous || ans.isMultiple || ans.confidence < confidenceThreshold) {
      await tx`
          INSERT INTO omr_review_items (
            school_id, scan_id, question_number, issue_type,
            detected_option, confidence, status
          ) VALUES (
            ${schoolId}, ${scan.id}, ${ans.questionNumber},
            ${ans.isMultiple ? 'MULTIPLE_FILLED' : ans.isAmbiguous ? 'AMBIGUOUS_MARK' : 'LOW_CONFIDENCE'},
            ${ans.detectedOption}, ${ans.confidence}, 'pending'
          )
          ON CONFLICT DO NOTHING
        `;
    }
  }

  if (batchId && inserted) {
    await tx`
        UPDATE omr_batches
        SET
          total_scanned = total_scanned + 1,
          processed_count = processed_count + CASE WHEN ${status} = 'PROCESSED' THEN 1 ELSE 0 END,
          review_count = review_count + CASE WHEN ${status} = 'REVIEW_REQUIRED' THEN 1 ELSE 0 END,
          error_count = error_count + CASE WHEN ${status} = 'REJECTED' THEN 1 ELSE 0 END,
          updated_at = now()
        WHERE id = ${batchId} AND school_id = ${schoolId}
      `;
  }

  await tx`INSERT INTO omr_audit_logs (school_id,user_id,action,entity,entity_id,old_values,new_values,reason)
      VALUES (${schoolId},${scannedBy},${existing ? 'REPLACE_SCAN' : 'SCAN_SHEET'},'omr_scan',${scan.id},
      ${existing ? tx.json({ id: existing.id, sheetId: existing.sheet_id, total: existing.total_score }) : null},
      ${tx.json({ sheetId, studentEnrollmentId, answerKeyId, total: evaluation.totalScore, status })},
      ${existing ? 'Replaced sheet with a new capture' : 'Sheet evaluated'})`;
  return { ...scan, duplicate: Boolean(existing), inserted };
}

/**
 * Finalizes evaluated OMR scans for an exam and pushes the results into SchoolIMS `marks` table.
 */
export async function finalizeExamResults({
  schoolId,
  omrExamId,
  userId,
  allowUnverifiedOverride = false,
  overrideReason = null,
}) {
  return await sql.begin(async (tx) => {
    const [omrExam] = await tx`
      SELECT oe.id, oe.exam_subject_id, oe.status, es.exam_id, es.max_marks, es.class_id,
        es.class_section_id, es.is_exam_only, es.marks_responsibility, e.results_published,
        oe.positive_marks_per_question, es.assessment_schema, e.academic_year_id, e.exam_type, t.options_per_question, t.total_questions, t.code AS template_code
      FROM omr_exams oe
      JOIN exam_subjects es ON es.id = oe.exam_subject_id AND es.school_id = ${schoolId}
      JOIN exams e ON e.id = es.exam_id AND e.school_id = ${schoolId}
      JOIN omr_templates t ON t.id=oe.template_id AND t.school_id=${schoolId}
      WHERE oe.id = ${omrExamId} AND oe.school_id = ${schoolId} AND oe.deleted_at IS NULL
        AND es.deleted_at IS NULL AND e.deleted_at IS NULL AND e.status <> 'cancelled'
      LIMIT 1 FOR UPDATE OF oe, e, es
    `;

    if (!omrExam) {
      throw new OmrUserError('OMR exam configuration was not found.', 404, 'EXAM_NOT_FOUND');
    }

    if (omrExam.results_published) {
      throw new OmrUserError(
        'Official results are already published for this exam. Unpublish before modifying.',
        409,
        'RESULTS_PUBLISHED',
      );
    }

    const { key } = await publishedKey(tx, schoolId, omrExam);
    const [counts] = await tx`
      SELECT
        COUNT(*)::int AS total_sheets,
        COUNT(*) FILTER (WHERE status IN ('PROCESSED', 'VERIFIED'))::int AS ready_sheets,
        COUNT(*) FILTER (WHERE status NOT IN ('PROCESSED','VERIFIED','FINALIZED') OR student_enrollment_id IS NULL
          OR answer_key_id IS DISTINCT FROM ${key.id} OR max_possible_score IS DISTINCT FROM ${omrExam.max_marks}
          OR exception_resolved IS NOT TRUE OR NOT EXISTS (
            SELECT 1 FROM student_enrollments se JOIN class_sections cs ON cs.id=se.class_section_id
             WHERE se.id=omr_scans.student_enrollment_id AND se.school_id=${schoolId} AND cs.school_id=${schoolId}
             AND cs.class_id=${omrExam.class_id} AND se.academic_year_id=${omrExam.academic_year_id}
             AND (se.class_section_id=${omrExam.class_section_id} OR ${omrExam.class_section_id}::uuid IS NULL)
             AND se.deleted_at IS NULL AND se.status='active' AND cs.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM omr_review_items ri WHERE ri.scan_id=omr_scans.id AND ri.status='pending'))::int AS pending_sheets,
        COUNT(*)-COUNT(DISTINCT student_enrollment_id) AS duplicates,
        COUNT(*) FILTER (WHERE student_enrollment_id IS NULL)::int AS unidentified_sheets,
        COUNT(*) FILTER (WHERE exception_type = 'DUPLICATE_SHEET')::int AS duplicate_sheets
      FROM omr_scans
      WHERE omr_exam_id = ${omrExamId} AND school_id = ${schoolId} AND status <> 'SUPERSEDED'
    `;

    if (counts.pending_sheets > 0 || Number(counts.duplicates) > 0) {
      throw new OmrUserError(
        `Resolve pending, duplicate or stale sheets before finalizing.`,
        409,
        'FINALIZE_BLOCKED',
        counts,
      );
    }

    const scans = await tx`
      SELECT s.id, s.sheet_id, s.student_enrollment_id, s.total_score, s.max_possible_score, s.percentage, s.approval_required
      FROM omr_scans s
      WHERE s.omr_exam_id = ${omrExamId}
        AND s.school_id = ${schoolId}
        AND s.student_enrollment_id IS NOT NULL
        AND s.status IN ('PROCESSED', 'VERIFIED')
    `;

    if (scans.length === 0) {
      throw new OmrUserError(
        'No evaluated sheets are ready for finalization.',
        400,
        'NOTHING_TO_FINALIZE',
        counts,
      );
    }

    let writableScans = scans;
    if (omrExam.is_exam_only && omrExam.marks_responsibility === 'class_teacher') {
      const actor = await loadMarksActor(tx, { schoolId, userId });
      writableScans = [];
      for (const scan of scans) {
        const allowed = await authorizeExamOnlyMarkRow(tx, {
          schoolId,
          paper: {
            id: omrExam.exam_subject_id,
            is_exam_only: true,
            marks_responsibility: 'class_teacher',
            class_id: omrExam.class_id,
            class_section_id: omrExam.class_section_id,
          },
          enrollmentId: scan.student_enrollment_id,
          user: actor || { roles: [] },
        });
        if (allowed.ok) writableScans.push(scan);
      }
      if (writableScans.length !== scans.length) {
        throw new OmrUserError(
          'Only the assigned class teacher can enter marks for this subject.',
          403,
          'FORBIDDEN',
        );
      }
    }

    let pushedCount = 0;
    for (const scan of writableScans) {
      const finalMark = Math.max(0, Number(scan.total_score));
      if (scan.total_score == null || !Number.isFinite(finalMark) || finalMark > Number(omrExam.max_marks))
        throw new OmrUserError('Invalid score. Review the sheet before posting.', 409);
      const [prior] = await tx`SELECT marks_obtained,consolidated_marks_obtained,is_absent FROM marks
        WHERE school_id=${schoolId} AND exam_subject_id=${omrExam.exam_subject_id}
        AND student_enrollment_id=${scan.student_enrollment_id} FOR UPDATE`;
      if (scan.approval_required && !overrideReason?.trim())
        throw new OmrUserError('A pass change requires an approval reason.', 409, 'APPROVAL_REQUIRED');
      await tx`
        INSERT INTO marks (
          school_id, exam_subject_id, student_enrollment_id,
          marks_obtained, consolidated_marks_obtained, is_absent, remarks, entered_by
        ) VALUES (
          ${schoolId}, ${omrExam.exam_subject_id}, ${scan.student_enrollment_id},
          ${finalMark}, ${finalMark}, FALSE, ${'OMR Evaluated (Sheet: ' + scan.sheet_id + ')'}, ${userId}
        )
        ON CONFLICT (school_id, exam_subject_id, student_enrollment_id)
        DO UPDATE SET
          marks_obtained = EXCLUDED.marks_obtained,
          consolidated_marks_obtained = EXCLUDED.consolidated_marks_obtained,
          is_absent = FALSE,
          remarks = EXCLUDED.remarks,
          entered_by = EXCLUDED.entered_by,
          updated_at = now()
      `;

      await tx`
        UPDATE omr_scans
        SET status = 'FINALIZED', approval_required=false, verified_by = ${userId}, verified_at = now(), updated_at = now()
        WHERE id = ${scan.id} AND school_id=${schoolId}
      `;

      await tx`INSERT INTO omr_audit_logs (school_id,user_id,action,entity,entity_id,old_values,new_values,reason)
        VALUES (${schoolId},${userId},'POST_MARK','omr_scan',${scan.id},${tx.json(prior ?? null)},
          ${tx.json({ enrollment: scan.student_enrollment_id, score: finalMark, maximum: omrExam.max_marks, key: key.id })},
          ${overrideReason?.trim() || 'Finalized OMR mark'})`;
      pushedCount++;
    }

    if (writableScans.length === scans.length) {
      await tx`
        UPDATE omr_exams
        SET status = 'finalized', updated_at = now()
        WHERE id = ${omrExamId}
      `;
    }

    await tx`
      INSERT INTO omr_audit_logs (
        school_id, user_id, action, entity, entity_id,
        new_values, reason
      ) VALUES (
        ${schoolId}, ${userId}, 'FINALIZE_RESULTS', 'omr_exam', ${omrExamId},
        ${tx.json({ pushedCount, exam_subject_id: omrExam.exam_subject_id, counts, allowUnverifiedOverride })},
        ${overrideReason || 'Finalized OMR results pushed to official examination marks ledger'}
      )
    `;

    return {
      success: true,
      pushedCount,
      scans_finalized: pushedCount,
      marks_posted: pushedCount,
      omrExamId,
      exam_id: omrExamId,
      examSubjectId: omrExam.exam_subject_id,
      counts,
    };
  });
}
