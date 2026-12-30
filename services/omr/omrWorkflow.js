import { OmrUserError, OMR_USER_MESSAGES } from './omrErrors.js';
import { decodeOmrQrPayload, hashImageBuffer, validateQrAgainstExam } from './omrQr.js';
import { omrPaper, examRoster, matchSheet, publishedKey, validateMapping, checkPaper } from './omrPaper.js';
import { evaluateAnswers, saveEvaluatedScan } from './omrEvaluationEngine.js';
import { processOmrImage } from './omrVisionEngine.js';

async function audit(tx, schoolId, userId, action, entity, id, prior, current, reason) {
  await tx`INSERT INTO omr_audit_logs(school_id,user_id,action,entity,entity_id,old_values,new_values,reason)
    VALUES(${schoolId},${userId},${action},${entity},${id},${tx.json(prior)},${tx.json(current)},${reason})`;
}

function parseQuestions(body, exam) {
  let rows = body.questions;
  if (!Array.isArray(rows) && body.bulkText?.trim()) {
    rows = body.bulkText
      .trim()
      .split(/[\s,;]+/)
      .map((token) => {
        const m = token.match(/^(\d+)[-.:=]?([a-z])$/i);
        if (!m) throw new OmrUserError('Use numbered answers such as 1-A 2-B.');
        return { question_number: m[1], correct_option: m[2] };
      });
  }
  if (!Array.isArray(rows) || !rows.length) throw new OmrUserError('Enter at least one answer.');
  return rows.map((q) => ({
    question_number: Number(q?.question_number),
    correct_option: String(q?.correct_option || '')
      .trim()
      .toUpperCase(),
    weightage: Number(q?.weightage ?? q?.weight ?? exam.positive_marks_per_question),
    negative_weightage: Number(q?.negative_weightage ?? exam.negative_marks_per_question),
  }));
}

// Saves, publication, review and intake all serialize on the same exam row.
export async function writeKey(db, schoolId, actor, examId, body, publishOnly = false) {
  return db.begin(async (tx) => {
    const exam = await omrPaper(tx, schoolId, examId, true);
    const publish = publishOnly || body.publish_immediately === true;
    let [key] = await tx`SELECT * FROM omr_answer_keys WHERE school_id=${schoolId} AND omr_exam_id=${examId}
      ORDER BY version DESC LIMIT 1 FOR UPDATE`;
    const oldRows = key
      ? await tx`SELECT question_number,correct_option,weightage,negative_weightage
      FROM omr_answer_key_questions WHERE school_id=${schoolId} AND answer_key_id=${key.id} ORDER BY question_number`
      : [];
    const rows = publishOnly
      ? oldRows
      : parseQuestions(body, exam).sort((a, b) => a.question_number - b.question_number);
    const reason = String(body.change_reason || key?.change_reason || 'Answer key mapping').trim();
    validateMapping(exam, rows, publish);
    if (!publishOnly) {
      if (key?.status === 'draft') {
        await tx`DELETE FROM omr_answer_key_questions WHERE school_id=${schoolId} AND answer_key_id=${key.id}`;
        [key] = await tx`UPDATE omr_answer_keys SET change_reason=${reason},updated_at=now()
          WHERE id=${key.id} AND school_id=${schoolId} RETURNING *`;
      } else {
        [key] =
          await tx`INSERT INTO omr_answer_keys(school_id,omr_exam_id,version,status,change_reason,created_by)
          VALUES(${schoolId},${examId},${Number(key?.version || 0) + 1},'draft',${reason},${actor}) RETURNING *`;
      }
      for (const q of rows) {
        await tx`INSERT INTO omr_answer_key_questions(school_id,answer_key_id,question_number,correct_option,weightage,negative_weightage)
          VALUES(${schoolId},${key.id},${q.question_number},${q.correct_option},${q.weightage},${q.negative_weightage})`;
      }
      await audit(tx, schoolId, actor, 'CREATE_ANSWER_KEY', 'omr_answer_key', key.id, oldRows, rows, reason);
    }
    if (publish) {
      if (
        key?.status !== 'draft' ||
        (publishOnly && body.version != null && Number(body.version) !== key.version)
      )
        throw new OmrUserError('Only the latest draft can be published. Reload the answer key.', 409);
      const scans =
        await tx`SELECT * FROM omr_scans WHERE school_id=${schoolId} AND omr_exam_id=${examId} AND status<>'SUPERSEDED' FOR UPDATE`;
      if (scans.some((s) => s.status === 'FINALIZED'))
        throw new OmrUserError('Reopen finalized scans for review before changing the key.', 409);
      await tx`UPDATE omr_answer_keys SET status='superseded' WHERE omr_exam_id=${examId} AND school_id=${schoolId} AND status='published'`;
      [key] =
        await tx`UPDATE omr_answer_keys SET status='published',published_at=now(),published_by=${actor},updated_at=now()
        WHERE id=${key.id} AND school_id=${schoolId} RETURNING *`;
      await tx`UPDATE omr_exams SET status=${scans.length ? 'evaluating' : 'active'},updated_at=now()
        WHERE id=${examId} AND school_id=${schoolId}`;
      for (const scan of scans)
        await recompute(tx, exam, scan, actor, { key, questions: rows }, null, reason);
      await audit(
        tx,
        schoolId,
        actor,
        'PUBLISH_ANSWER_KEY',
        'omr_answer_key',
        key.id,
        null,
        { version: key.version, rescored: scans.length },
        reason,
      );
    }
    return { ...key, questions: rows, questionCount: rows.length };
  });
}

export async function intake(db, schoolId, actor, examId, item, file) {
  const clientId = item.client_scan_id || null;
  const buffer =
    file ||
    (typeof item.imageBase64 === 'string' &&
      Buffer.from(item.imageBase64.replace(/^data:image\/\w+;base64,/, ''), 'base64'));
  if (!buffer?.length)
    throw new OmrUserError('A sheet photo is required for grading.', 400, 'PHOTO_REQUIRED');
  const hash = hashImageBuffer(buffer);
  async function receipt(tx) {
    if (!clientId) return null;
    const [row] =
      await tx`SELECT * FROM omr_scans WHERE school_id=${schoolId} AND client_scan_id=${clientId} LIMIT 1`;
    if (!row) return null;
    if (row.omr_exam_id !== examId || (row.image_hash && row.image_hash !== hash))
      throw new OmrUserError('Capture reference already used for another sheet.', 409, 'ID_CONFLICT');
    return {
      clientScanId: clientId,
      scanId: row.id,
      sheetId: row.sheet_id,
      idempotent: true,
      status: row.status,
      detectedRollNumber: row.detected_roll_number,
      overallConfidence: row.overall_confidence,
      evaluation: {
        totalScore: Number(row.total_score),
        maxPossibleScore: Number(row.max_possible_score),
        percentage: Number(row.percentage),
      },
    };
  }
  const prior = await receipt(db);
  if (prior) return prior;
  const config = await omrPaper(db, schoolId, examId);
  checkPaper(config);
  // Never grade client-provided answers, overrides or marks. Re-read the queued photograph.
  let vision;
  try {
    vision = await processOmrImage(buffer, {
      templateCode: config.template_code,
      confidenceThreshold: Number(config.confidence_threshold),
    });
  } catch {
    throw new OmrUserError(
      'Unable to decode this photo. Use a clear image of a complete page.',
      422,
      'INVALID_PHOTO',
    );
  }
  if (vision.scanStatus === 'REJECTED') throw new OmrUserError(vision.quality.guidance, 422, 'SCAN_REJECTED');
  const qr = decodeOmrQrPayload(vision.qrPayload);
  const check = validateQrAgainstExam(qr, config);
  if (!check.ok)
    throw new OmrUserError(
      check.code === 'EXAM_MISMATCH' ? OMR_USER_MESSAGES.WRONG_EXAM : OMR_USER_MESSAGES.WRONG_TEMPLATE,
      409,
      check.code,
    );
  if (!qr || qr.templateId !== config.template_id || (item.sheet_id && item.sheet_id !== qr.sheetId))
    throw new OmrUserError(
      'Sheet QR missing or changed. Check the sheet and rescan.',
      422,
      'IDENTITY_CONFLICT',
    );
  return db.begin(async (tx) => {
    const exam = await omrPaper(tx, schoolId, examId, true);
    const replay = await receipt(tx);
    if (replay) return replay;
    if (exam.template_id !== config.template_id)
      throw new OmrUserError('Template changed. Reprint the sheet.', 409);
    const { key, questions } = await publishedKey(tx, schoolId, exam);
    if (item.answer_key_id && key.id !== item.answer_key_id)
      throw new OmrUserError(
        'Answer key changed. Review the pending photo before retrying.',
        409,
        'KEY_CHANGED',
      );
    const student = matchSheet(await examRoster(tx, schoolId, exam), qr, vision.detectedRollString);
    if (item.batch_id) {
      const [batch] =
        await tx`SELECT id FROM omr_batches WHERE school_id=${schoolId} AND id=${item.batch_id} AND omr_exam_id=${examId}`;
      if (!batch) throw new OmrUserError('Select a batch for this exam.', 422);
    }
    const evaluation = evaluateAnswers({
      detectedAnswers: vision.answers,
      answerKeyQuestions: questions,
      markingConfig: exam,
    });
    const [settings] = await tx`SELECT evidence_retention_days FROM omr_settings WHERE school_id=${schoolId}`;
    const saved = await saveEvaluatedScan({
      tx,
      schoolId,
      batchId: item.batch_id || null,
      omrExamId: exam.id,
      answerKeyId: key.id,
      sheetId: qr.sheetId,
      clientScanId: clientId,
      studentEnrollmentId: student.student_enrollment_id,
      detectedRollNumber: student.roll_number,
      imageHash: hash,
      qrPayload: qr,
      deviceId: item.device_id || null,
      evidenceExpiresAt: new Date(
        Date.now() +
          86400000 * Number(exam.evidence_retention_days || settings?.evidence_retention_days || 30),
      ).toISOString(),
      confidenceThreshold: Number(exam.confidence_threshold),
      qualityScore: vision.quality.status,
      qualityMetrics: vision.quality.metrics,
      overallConfidence: vision.overallConfidence,
      evaluation,
      scannedBy: actor,
      replaceExisting: item.replace_existing === true,
    });
    if (exam.status === 'finalized')
      await tx`UPDATE omr_exams SET status='evaluating' WHERE id=${exam.id} AND school_id=${schoolId}`;
    const { evaluatedAnswers, ...scores } = evaluation;
    return {
      clientScanId: clientId,
      scanId: saved.id,
      sheetId: saved.sheet_id,
      status: saved.status,
      student,
      detectedRollNumber: student.roll_number,
      overallConfidence: vision.overallConfidence,
      quality: vision.quality,
      evaluation: scores,
      answers: evaluatedAnswers,
      totalScore: scores.totalScore,
      percentage: scores.percentage,
    };
  });
}

async function recompute(tx, exam, scan, actor, { key, questions }, edit, reason) {
  const schoolId = exam.school_id;
  const answers =
    await tx`SELECT * FROM omr_scan_answers WHERE school_id=${schoolId} AND scan_id=${scan.id} ORDER BY question_number FOR UPDATE`;
  if (
    answers.length !== questions.length ||
    answers.some((a, i) => a.question_number !== Number(questions[i].question_number))
  )
    throw new OmrUserError(
      'Stored questions differ from the key. Reconcile the sheet before rescoring.',
      409,
    );
  const item = edit && answers.find((a) => a.question_number === edit.number);
  if (edit && !item) throw new OmrUserError('Question not found.', 404);
  const before = {
    key: scan.answer_key_id,
    score: Number(scan.total_score),
    status: scan.status,
    option: item?.manual_override_option || item?.detected_option,
    points: item && Number(item.marks_awarded),
    question: edit?.number,
  };
  if (edit) {
    item.manual_override_option = edit.option;
    await tx`UPDATE omr_scan_answers SET manual_override_option=${edit.option},override_by=${actor},override_reason=${reason}
      WHERE id=${item.id} AND school_id=${schoolId}`;
    await tx`UPDATE omr_review_items SET status='resolved',resolved_option=${edit.option},reviewer_id=${actor},
      reviewed_at=now(),review_notes=${reason} WHERE school_id=${schoolId} AND scan_id=${scan.id}
      AND question_number=${edit.number} AND status='pending'`;
  }
  const score = evaluateAnswers({
    detectedAnswers: answers,
    answerKeyQuestions: questions,
    markingConfig: exam,
  });
  for (const row of score.evaluatedAnswers) {
    await tx`UPDATE omr_scan_answers SET is_correct=${row.isCorrect},marks_awarded=${row.marksAwarded}
      WHERE school_id=${schoolId} AND scan_id=${scan.id} AND question_number=${row.questionNumber}`;
  }
  const [pending] =
    await tx`SELECT count(*)::int AS n FROM omr_review_items WHERE school_id=${schoolId} AND scan_id=${scan.id} AND status='pending'`;
  const resolved =
    !!scan.student_enrollment_id &&
    !pending.n &&
    !score.multipleCount &&
    !score.evaluatedAnswers.some((a) => a.isAmbiguous);
  const status = resolved ? 'VERIFIED' : 'REVIEW_REQUIRED';
  const [settings] =
    await tx`SELECT require_pass_change_approval FROM omr_settings WHERE school_id=${schoolId}`;
  const threshold = Number(exam.passing_marks ?? Math.ceil(Number(exam.max_marks) * 0.35));
  const crossed = before.score >= threshold !== score.totalScore >= threshold;
  const approval = !!(scan.approval_required || (settings?.require_pass_change_approval && crossed));
  await tx`UPDATE omr_scans SET total_score=${score.totalScore},max_possible_score=${score.maxPossibleScore},percentage=${score.percentage},
    correct_count=${score.correctCount},wrong_count=${score.wrongCount},blank_count=${score.blankCount},multiple_count=${score.multipleCount},
    status=${status},exception_resolved=${resolved},exception_type=${resolved ? null : scan.exception_type},
    verified_by=${resolved ? actor : null},verified_at=CASE WHEN ${resolved} THEN now() ELSE NULL END,updated_at=now(),
    approval_required=${approval},answer_key_id=${key.id} WHERE id=${scan.id} AND school_id=${schoolId}`;
  const after = {
    key: key.id,
    score: score.totalScore,
    status,
    option: edit?.option,
    question: edit?.number,
    points: edit && score.evaluatedAnswers[edit.number - 1].marksAwarded,
    enrollment: scan.student_enrollment_id,
    exam: exam.id,
    approval,
    crossed,
  };
  await audit(
    tx,
    schoolId,
    actor,
    edit ? 'OVERRIDE_ANSWER' : 'RESCORE_KEY',
    'omr_scan',
    scan.id,
    before,
    after,
    reason,
  );
  return { before, after };
}

export async function reviseScan(db, schoolId, actor, scanId, body) {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason) throw new OmrUserError('A reason is required for every correction.', 422, 'REASON_REQUIRED');
  return db.begin(async (tx) => {
    const [ref] = await tx`SELECT omr_exam_id FROM omr_scans WHERE id=${scanId} AND school_id=${schoolId}`;
    if (!ref) throw new OmrUserError('Scan not found.', 404);
    const exam = await omrPaper(tx, schoolId, ref.omr_exam_id, true);
    const [scan] = await tx`SELECT * FROM omr_scans WHERE id=${scanId} AND school_id=${schoolId} FOR UPDATE`;
    if (!['PROCESSED', 'VERIFIED', 'REVIEW_REQUIRED', 'FINALIZED'].includes(scan.status))
      throw new OmrUserError('This scan cannot be revised.', 409);
    const key = await publishedKey(tx, schoolId, exam);
    if (scan.answer_key_id !== key.key.id)
      throw new OmrUserError(
        'The scan is not linked to the published key. Reconcile it before editing.',
        409,
      );
    const option = String(body.override_option || '')
      .toUpperCase()
      .trim();
    if (![...checkPaper(exam).options, 'BLANK'].includes(option))
      throw new OmrUserError('Select a valid option or Blank.', 422);
    const result = await recompute(
      tx,
      exam,
      scan,
      actor,
      key,
      { option, number: Number(body.question_number) },
      reason,
    );
    if (scan.status === 'FINALIZED') {
      await tx`UPDATE omr_exams SET status='evaluating' WHERE id=${exam.id} AND school_id=${schoolId}`;
    }
    return result;
  });
}
