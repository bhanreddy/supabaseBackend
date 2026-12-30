/**
 * SchoolIMS — OMR Engine Routes
 * Full-stack examination evaluation subsystem API mounted at /api/v1/omr.
 * Strict multi-tenant isolation via req.schoolId (derived solely from verified JWT).
 */

import express from 'express';
import multer from 'multer';
import sql from '../db.js';
import { requireAuth, requirePermission, requireAnyPermission } from '../middleware/auth.js';
import {
  resolveTemplatePreset,
  calculateTemplateGeometry,
  generateSheetSvg,
  wrapOmrSheetsForPrint,
} from '../services/omr/omrTemplateEngine.js';
import { processOmrImage } from '../services/omr/omrVisionEngine.js';
import { finalizeExamResults } from '../services/omr/omrEvaluationEngine.js';
import { getOmrExamAnalytics } from '../services/omr/omrAnalyticsService.js';
import { OmrUserError } from '../services/omr/omrErrors.js';
import { encodeOmrQrPayload, decodeOmrQrPayload, validateQrAgainstExam } from '../services/omr/omrQr.js';
import { randomUUID } from 'node:crypto';
import { examRoster, omrPaper, checkPaper, publishedKey } from '../services/omr/omrPaper.js';
import { intake, writeKey, reviseScan } from '../services/omr/omrWorkflow.js';

const router = express.Router();
const upload = multer({
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB max
  storage: multer.memoryStorage(),
});

// All routes require authentication
router.use(requireAuth);

// Helper for error handling
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch((err) => {
    if (err instanceof OmrUserError)
      return res.status(err.status).json({ success: false, error: err.message, code: err.code });
    next(err);
  });
};

function isPlaceholderSchoolName(value) {
  const t = String(value ?? '').trim();
  if (!t) return true;
  return /^(n\/?a|na|nil|null|none|undefined|-|—|\.{2,}|_{2,}|schoolims academy|school ims)$/i.test(t);
}

async function resolveOmrSchoolName(schoolId) {
  const [school] = await sql`SELECT name FROM schools WHERE id = ${schoolId} LIMIT 1`;
  let settingName = '';
  try {
    const [setting] = await sql`
      SELECT value FROM school_settings
      WHERE school_id = ${schoolId} AND key = 'school_name'
      LIMIT 1
    `;
    settingName = String(setting?.value || '').trim();
  } catch {
    settingName = '';
  }
  if (!isPlaceholderSchoolName(settingName)) return settingName;
  if (!isPlaceholderSchoolName(school?.name)) return school.name;
  return school?.name || 'School';
}

function clampCopyCount(raw, fallback = 1, max = 50) {
  const n = Number.parseInt(String(raw ?? fallback), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. OMR TEMPLATES
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/omr/templates
 * List available templates for the authenticated school
 */
router.get(
  '/templates',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const templates = await sql`
    SELECT id, name, code, layout_type, page_size, total_questions,
           options_per_question, has_roll_number_grid, roll_number_digits,
           has_qr_header, is_system, created_at
    FROM omr_templates
    WHERE school_id = ${req.schoolId} AND deleted_at IS NULL
    ORDER BY is_system DESC, name ASC
  `;
    res.json({ success: true, data: templates });
  }),
);

/**
 * GET /api/v1/omr/templates/:id
 */
router.get(
  '/templates/:id',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const [template] = await sql`
    SELECT * FROM omr_templates
    WHERE id = ${req.params.id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    LIMIT 1
  `;
    if (!template) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const geometry = calculateTemplateGeometry(template);
    res.json({ success: true, data: { ...template, calculatedGeometry: geometry } });
  }),
);

/**
 * GET /api/v1/omr/papers
 * Existing SchoolIMS exam papers that can be bound to an OMR exam.
 */
router.get(
  '/papers',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const papers = await sql`
    SELECT es.id, e.id as exam_id, e.name as exam_name, e.exam_type,
           s.name as subject_name, c.name as class_name, es.max_marks,
           es.exam_date::text as exam_date, ay.code as academic_year,
           (SELECT sec.name FROM class_sections cs JOIN sections sec ON sec.id=cs.section_id
              WHERE cs.id=es.class_section_id AND cs.school_id=es.school_id) AS section_name,
           EXISTS(
             SELECT 1 FROM omr_exams oe
             WHERE oe.exam_subject_id = es.id AND oe.school_id = ${req.schoolId} AND oe.deleted_at IS NULL
           ) as has_omr
    FROM exam_subjects es
    JOIN exams e ON e.id = es.exam_id AND e.school_id = ${req.schoolId} AND e.deleted_at IS NULL
    JOIN subjects s ON s.id = es.subject_id AND s.school_id = ${req.schoolId}
    JOIN classes c ON c.id = es.class_id AND c.school_id = ${req.schoolId}
    JOIN academic_years ay ON ay.id = e.academic_year_id AND ay.school_id = ${req.schoolId}
    WHERE es.school_id = ${req.schoolId} AND es.deleted_at IS NULL AND es.assessment_schema='consolidated'
      AND e.status<>'cancelled' AND e.results_published IS NOT TRUE
    ORDER BY e.start_date DESC NULLS LAST, e.name ASC, s.name ASC
  `;
    res.json({ success: true, data: papers });
  }),
);

/**
 * GET /api/v1/omr/settings
 */
router.get(
  '/settings',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const fallback = {
      school_id: req.schoolId,
      evidence_retention_days: 30,
      high_confidence_min: 90,
      review_recommended_min: 70,
      auto_capture_enabled: true,
    };
    try {
      const [settings] = await sql`
      SELECT * FROM omr_settings WHERE school_id = ${req.schoolId} LIMIT 1
    `;
      res.json({ success: true, data: settings || fallback });
    } catch {
      res.json({ success: true, data: fallback });
    }
  }),
);

router.put(
  '/settings',
  requirePermission('omr.manage_template'),
  asyncHandler(async (req, res) => {
    const {
      evidence_retention_days = 30,
      high_confidence_min = 90,
      review_recommended_min = 70,
      auto_capture_enabled = true,
      require_pass_change_approval,
    } = req.body;
    const saved = await sql.begin(async (tx) => {
      const [updated] = await tx`
    INSERT INTO omr_settings (
      school_id, evidence_retention_days, high_confidence_min, review_recommended_min, auto_capture_enabled, require_pass_change_approval, updated_at
    ) VALUES (
      ${req.schoolId}, ${evidence_retention_days}, ${high_confidence_min}, ${review_recommended_min}, ${auto_capture_enabled}, ${require_pass_change_approval === true}, now()
    )
    ON CONFLICT (school_id) DO UPDATE SET
      evidence_retention_days = CASE WHEN ${req.body.evidence_retention_days !== undefined} THEN EXCLUDED.evidence_retention_days ELSE omr_settings.evidence_retention_days END,
      high_confidence_min = CASE WHEN ${req.body.high_confidence_min !== undefined} THEN EXCLUDED.high_confidence_min ELSE omr_settings.high_confidence_min END,
      review_recommended_min = CASE WHEN ${req.body.review_recommended_min !== undefined} THEN EXCLUDED.review_recommended_min ELSE omr_settings.review_recommended_min END,
      auto_capture_enabled = CASE WHEN ${req.body.auto_capture_enabled !== undefined} THEN EXCLUDED.auto_capture_enabled ELSE omr_settings.auto_capture_enabled END,
      require_pass_change_approval=COALESCE(${require_pass_change_approval ?? null}::boolean,omr_settings.require_pass_change_approval),
      updated_at = now()
    RETURNING *
  `;
      await tx`
    INSERT INTO omr_audit_logs (school_id, user_id, action, entity, entity_id, new_values, reason)
    VALUES (
      ${req.schoolId}, ${req.user.internal_id}, 'UPDATE_SETTINGS', 'omr_settings', ${String(req.schoolId)},
      ${tx.json(updated)}, 'Updated OMR engine settings'
    )
  `;
      return updated;
    });
    res.json({ success: true, data: saved });
  }),
);

/**
 * GET /api/v1/omr/templates/:id/sheet-svg
 * Generates an ultra-crisp printable SVG representation of the template
 */
router.get(
  '/templates/:id/sheet-svg',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const [template] = await sql`
    SELECT * FROM omr_templates
    WHERE id = ${req.params.id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    LIMIT 1
  `;
    if (!template) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const schoolName = await resolveOmrSchoolName(req.schoolId);

    const svg = generateSheetSvg({
      schoolName,
      examTitle: req.query.title || 'OMR ASSESSMENT SHEET',
      sheetId: req.query.sheetId || `SHT-${Date.now().toString(36).toUpperCase()}`,
      examId: req.query.examId || 'EXAM-OMR',
      templateCode: template.code,
      studentName: req.query.studentName || '',
      rollNumber: req.query.rollNumber || req.query.admissionNumber || '',
    });

    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(svg);
  }),
);

/**
 * GET /api/v1/omr/templates/:id/print-html
 * Print-ready A4 HTML of blank scanner-aligned OMR sheets.
 */
router.get(
  '/templates/:id/print-html',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const [template] = await sql`
    SELECT * FROM omr_templates
    WHERE id = ${req.params.id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
    LIMIT 1
  `;
    if (!template) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const schoolName = await resolveOmrSchoolName(req.schoolId);
    const copies = clampCopyCount(req.query.copies, 1, 50);
    const examTitle = req.query.title || template.name || 'OMR ASSESSMENT SHEET';
    const sheets = [];
    for (let i = 0; i < copies; i += 1) {
      sheets.push(
        generateSheetSvg({
          schoolName,
          examTitle,
          sheetId: `SHT-BLANK-${String(i + 1).padStart(3, '0')}`,
          examId: req.query.examId || template.code,
          templateCode: template.code,
        }),
      );
    }

    const html = wrapOmrSheetsForPrint({ schoolName, examTitle, sheets });
    res.json({
      success: true,
      data: {
        html,
        school_name: schoolName,
        page_count: sheets.length,
        template_code: template.code,
        mode: 'blank',
      },
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// 2. OMR EXAM CONFIGURATIONS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/omr/exams
 * List configured OMR exams
 */
router.get(
  '/exams',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const exams = await sql`
    SELECT oe.id, oe.title, oe.status, oe.positive_marks_per_question,
           oe.negative_marks_per_question, oe.confidence_threshold,
           oe.created_at, es.id as exam_subject_id, es.max_marks, es.exam_date,
           s.name as subject_name, c.name as class_name, e.name as exam_name,
           t.code as template_code, t.name as template_name, t.total_questions, t.total_questions as question_count, t.options_per_question,
           EXISTS(SELECT 1 FROM omr_answer_keys ak WHERE ak.omr_exam_id=oe.id AND ak.school_id=oe.school_id AND ak.status='published') AS key_published,
           (SELECT COUNT(*)::int FROM omr_scans sc WHERE sc.omr_exam_id=oe.id AND sc.approval_required AND sc.status<>'SUPERSEDED') AS approvals_pending,
           (SELECT COUNT(*)::int FROM omr_scans sc WHERE sc.omr_exam_id = oe.id AND sc.status <> 'SUPERSEDED') as total_scans,
           (SELECT COUNT(*)::int FROM omr_scans sc WHERE sc.omr_exam_id = oe.id AND sc.status = 'FINALIZED') as finalized_scans,
           (SELECT COUNT(*)::int FROM omr_scans sc WHERE sc.omr_exam_id = oe.id AND sc.status = 'REVIEW_REQUIRED') as pending_reviews
    FROM omr_exams oe
    JOIN exam_subjects es ON es.id = oe.exam_subject_id AND es.school_id = ${req.schoolId}
    JOIN subjects s ON s.id = es.subject_id
    JOIN classes c ON c.id = es.class_id
    JOIN exams e ON e.id = es.exam_id AND e.school_id = ${req.schoolId}
    JOIN omr_templates t ON t.id = oe.template_id AND t.school_id = ${req.schoolId}
    WHERE oe.school_id = ${req.schoolId} AND oe.deleted_at IS NULL AND es.deleted_at IS NULL
      AND e.deleted_at IS NULL AND e.status<>'cancelled' AND t.deleted_at IS NULL
    ORDER BY oe.created_at DESC
  `;
    res.json({ success: true, data: exams });
  }),
);

/**
 * POST /api/v1/omr/exams
 * Creates a new OMR Exam bound to an existing exam_subject
 */
router.post(
  '/exams',
  requirePermission('omr.create_exam'),
  asyncHandler(async (req, res) => {
    const {
      exam_subject_id,
      template_id,
      title,
      instructions = null,
      question_count,
      positive_marks = 1.0,
      negative_marks = 0.0,
      blank_marks = 0.0,
      multiple_answer_behavior = 'invalid',
      confidence_threshold = 70.0,
    } = req.body;

    if (!exam_subject_id || !template_id) {
      return res.status(400).json({ error: 'exam_subject_id and template_id are required' });
    }

    // Verify ownership of exam_subject
    const [examSubject] = await sql`
    SELECT es.id, es.exam_id, e.name as exam_name, e.exam_type,es.max_marks,es.assessment_schema,s.name as subject_name
    FROM exam_subjects es
    JOIN exams e ON e.id = es.exam_id AND e.school_id = ${req.schoolId}
    JOIN subjects s ON s.id = es.subject_id
    WHERE es.id = ${exam_subject_id} AND es.school_id = ${req.schoolId}
      AND s.school_id=es.school_id AND e.deleted_at IS NULL AND es.deleted_at IS NULL
      AND e.status<>'cancelled' AND e.results_published IS NOT TRUE
    LIMIT 1
  `;
    if (!examSubject) {
      return res.status(404).json({ error: 'Exam subject not found in this school' });
    }

    const [template] =
      await sql`SELECT code AS template_code,total_questions,options_per_question FROM omr_templates
    WHERE school_id=${req.schoolId} AND id=${template_id} AND deleted_at IS NULL`;
    if (!template) throw new OmrUserError('Template unavailable.', 404);
    checkPaper({ ...examSubject, ...template, positive_marks_per_question: positive_marks });
    if (
      (question_count != null && Number(question_count) !== template.total_questions) ||
      !(Number(confidence_threshold) > 0 && Number(confidence_threshold) <= 100) ||
      ![positive_marks, negative_marks].every(
        (n) => Number.isFinite(Number(n)) && Number(n) < 1000 && Number(Number(n).toFixed(2)) === Number(n),
      ) ||
      !Number.isFinite(Number(positive_marks)) ||
      !(Number(positive_marks) > 0) ||
      !Number.isFinite(Number(negative_marks)) ||
      Number(negative_marks) < 0 ||
      Number(blank_marks) !== 0 ||
      Math.round(Number(positive_marks) * 100) * template.total_questions !==
        Math.round(Number(examSubject.max_marks) * 100)
    )
      throw new OmrUserError(
        'The question count and points must match the template and paper maximum.',
        422,
        'PAPER_MISMATCH',
      );
    const defaultTitle = title || `${examSubject.exam_name} - ${examSubject.subject_name} OMR`;

    const [omrExam] = await sql`
    INSERT INTO omr_exams (
      school_id, exam_subject_id, template_id, title, instructions,
      positive_marks_per_question, negative_marks_per_question, blank_marks_per_question,
      multiple_answer_behavior, confidence_threshold, status, created_by
    ) VALUES (
      ${req.schoolId}, ${exam_subject_id}, ${template_id}, ${defaultTitle}, ${instructions},
      ${positive_marks}, ${negative_marks}, ${blank_marks},
      ${multiple_answer_behavior}, ${confidence_threshold}, 'draft', ${req.user.internal_id}
    )
    RETURNING *
  `;

    // Audit
    await sql`
    INSERT INTO omr_audit_logs (
      school_id, user_id, action, entity, entity_id, new_values, reason
    ) VALUES (
      ${req.schoolId}, ${req.user.internal_id}, 'CREATE_EXAM', 'omr_exam', ${omrExam.id},
      ${JSON.stringify({ exam_subject_id, template_id, defaultTitle })}, 'Created OMR exam configuration'
    )
  `;

    res.status(201).json({ success: true, data: omrExam });
  }),
);

/**
 * GET /api/v1/omr/exams/:id
 */
router.get(
  '/exams/:id',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const [exam] = await sql`
    SELECT oe.*, es.max_marks, es.passing_marks, es.class_id, es.exam_id,
           s.name as subject_name, c.name as class_name, e.name as exam_name,
           t.name as template_name, t.code as template_code, t.total_questions,
           t.options_per_question, t.has_roll_number_grid
    FROM omr_exams oe
    JOIN exam_subjects es ON es.id = oe.exam_subject_id AND es.school_id = ${req.schoolId}
    JOIN subjects s ON s.id = es.subject_id
    JOIN classes c ON c.id = es.class_id
    JOIN exams e ON e.id = es.exam_id AND e.school_id = ${req.schoolId}
    JOIN omr_templates t ON t.id = oe.template_id AND t.school_id = ${req.schoolId}
    WHERE oe.id = ${req.params.id} AND oe.school_id = ${req.schoolId} AND oe.deleted_at IS NULL
    LIMIT 1
  `;
    if (!exam) {
      return res.status(404).json({ error: 'OMR Exam not found' });
    }

    // Active answer key
    const [answerKey] = await sql`
    SELECT ak.id, ak.version, ak.status, ak.published_at, ak.published_by
    FROM omr_answer_keys ak
    WHERE ak.omr_exam_id = ${exam.id} AND ak.school_id = ${req.schoolId}
    ORDER BY ak.version DESC
    LIMIT 1
  `;

    let questions = [];
    if (answerKey) {
      questions = await sql`
      SELECT question_number, correct_option, weightage, negative_weightage
      FROM omr_answer_key_questions
      WHERE answer_key_id = ${answerKey.id} AND school_id = ${req.schoolId}
      ORDER BY question_number ASC
    `;
    }

    res.json({
      success: true,
      data: {
        ...exam,
        activeAnswerKey: answerKey ? { ...answerKey, questions } : null,
      },
    });
  }),
);

/**
 * GET /api/v1/omr/exams/:id/answer-key
 */
router.get(
  '/exams/:id/answer-key',
  requireAnyPermission(['omr.view', 'omr.create_answer_key']),
  asyncHandler(async (req, res) => {
    const [key] = await sql`
      SELECT ak.id, ak.version, ak.status, ak.published_at, ak.published_by, ak.change_reason, ak.created_at
      FROM omr_answer_keys ak
      WHERE ak.omr_exam_id = ${req.params.id} AND ak.school_id = ${req.schoolId}
      ORDER BY ak.version DESC
      LIMIT 1
    `;
    if (!key) {
      return res.json({ success: true, data: null });
    }
    const questions = await sql`
      SELECT question_number, correct_option, weightage, negative_weightage
      FROM omr_answer_key_questions
      WHERE answer_key_id = ${key.id} AND school_id = ${req.schoolId}
      ORDER BY question_number ASC
    `;
    res.json({ success: true, data: { ...key, questions } });
  }),
);

/**
 * GET /api/v1/omr/exams/:id/sheets
 * Prepares printable sheet identities (QR payload + sheet_id) for enrolled students.
 */
router.get(
  '/exams/:id/sheets',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const exam = await omrPaper(sql, req.schoolId, req.params.id);
    res.json({ success: true, data: { exam, sheets: await examRoster(sql, req.schoolId, exam) } });
  }),
);

router.get(
  '/exams/:id/offline',
  requirePermission('omr.scan'),
  asyncHandler(async (req, res) => {
    const exam = await omrPaper(sql, req.schoolId, req.params.id);
    const { key, questions } = await publishedKey(sql, req.schoolId, exam);
    const roster = await examRoster(sql, req.schoolId, exam);
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      data: {
        exam,
        key,
        questions,
        geometry: calculateTemplateGeometry({ code: exam.template_code }),
        roster: roster.map(({ sheet_id, roll_number, section_name }) => ({
          sheet_id,
          roll_number,
          section_name,
        })),
      },
    });
  }),
);

router.get(
  '/exams/:id/print-html',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const exam = await omrPaper(sql, req.schoolId, req.params.id);
    checkPaper(exam);
    const schoolName = await resolveOmrSchoolName(req.schoolId);
    const examTitle = exam.title || exam.subject_name;
    const mode = req.query.mode === 'blank' ? 'blank' : 'students';
    const roster =
      mode === 'students'
        ? await examRoster(sql, req.schoolId, exam)
        : Array.from({ length: clampCopyCount(req.query.copies, 1, 50) }, () => ({
            sheet_id: 'BLANK-' + randomUUID(),
          }));
    if (!roster.length) throw new OmrUserError('No active students for this exam and section.');
    const sheets = roster.map((st) =>
      generateSheetSvg({
        schoolName,
        examTitle,
        examId: exam.id,
        templateCode: exam.template_code,
        sheetId: st.sheet_id,
        qrPayload:
          st.qr_payload ||
          encodeOmrQrPayload({ examId: exam.id, sheetId: st.sheet_id, templateId: exam.template_id }),
        studentName: [st.first_name, st.last_name].filter(Boolean).join(' '),
        admissionNumber: st.admission_no || '',
        rollNumber: st.roll_number ?? '',
        classLabel: [exam.class_name, st.section_name || exam.section_name].filter(Boolean).join(' '),
        assessmentDate: exam.assessment_date || '',
      }),
    );
    res.json({
      success: true,
      data: {
        html: wrapOmrSheetsForPrint({ schoolName, examTitle, sheets }),
        school_name: schoolName,
        page_count: sheets.length,
        template_code: exam.template_code,
        exam_title: examTitle,
        mode,
      },
    });
  }),
);

router.get(
  '/templates/:id/svg',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    req.url = `/templates/${req.params.id}/sheet-svg`;
    return res.redirect(req.originalUrl.replace(/\/svg(\?|$)/, '/sheet-svg$1'));
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// 3. ANSWER KEY MAPPING (Admin, Staff, Accountant)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/omr/exams/:id/answer-key
 * Create or update an answer key version.
 * Supports manual array: [{ question_number: 1, correct_option: 'B' }]
 * or bulk text format: "1-B 2-C 3-A 4-D"
 */
router.post(
  '/exams/:id/answer-key',
  requireAnyPermission(['omr.create_answer_key', 'omr.edit_answer_key']),
  (req, res, next) =>
    req.body.publish_immediately === true
      ? requirePermission('omr.publish_answer_key')(req, res, next)
      : next(),
  asyncHandler(async (req, res) => {
    const data = await writeKey(sql, req.schoolId, req.user.internal_id, req.params.id, req.body);
    res.status(201).json({ success: true, data });
  }),
);

router.post(
  '/exams/:id/answer-key/publish',
  requirePermission('omr.publish_answer_key'),
  asyncHandler(async (req, res) => {
    const data = await writeKey(sql, req.schoolId, req.user.internal_id, req.params.id, req.body, true);
    res.json({ success: true, message: `Version ${data.version} published.`, data });
  }),
);

router.post(
  ['/exams/:id/answer-key/scan', '/answer-keys/scan-master'],
  requireAnyPermission(['omr.create_answer_key', 'omr.edit_answer_key']),
  upload.single('sheetImage'),
  asyncHandler(async (req, res) => {
    const exam = await omrPaper(sql, req.schoolId, req.params.id || req.body.exam_id);
    checkPaper(exam);
    const bytes =
      req.file?.buffer ||
      Buffer.from(
        String(req.body.imageBase64 || req.body.image_base64 || '')
          .split(',')
          .pop(),
        'base64',
      );
    if (!bytes.length) throw new OmrUserError('Attach a master sheet.');
    let vision;
    try {
      vision = await processOmrImage(bytes, { templateCode: exam.template_code });
    } catch {
      throw new OmrUserError('Unable to read the image. Retake the master photo.', 422);
    }
    if (vision.scanStatus === 'REJECTED') throw new OmrUserError(vision.quality.guidance, 422);
    const qr = decodeOmrQrPayload(vision.qrPayload);
    if (qr && !validateQrAgainstExam(qr, exam).ok)
      throw new OmrUserError('This master belongs to another exam or template.', 409);
    const mapped = vision.answers.filter((a) => !(a.isBlank || a.isMultiple || a.isAmbiguous));
    const detected_key = Object.fromEntries(mapped.map((a) => [a.questionNumber, a.detectedOption]));
    res.json({ success: true, data: { detected_key }, quality: vision.quality });
  }),
);

router.post(
  '/scan',
  requirePermission('omr.scan'),
  upload.single('sheetImage'),
  asyncHandler(async (req, res) => {
    if (!req.body.omr_exam_id) throw new OmrUserError('Select an OMR exam.');
    const data = await intake(
      sql,
      req.schoolId,
      req.user.internal_id,
      req.body.omr_exam_id,
      req.body,
      req.file?.buffer,
    );
    res.json({ success: true, data });
  }),
);

router.post(
  '/batch-scan',
  requirePermission('omr.scan'),
  asyncHandler(async (req, res) => {
    const { omr_exam_id, batch_id, scans } = req.body;
    if (!omr_exam_id || !Array.isArray(scans) || !scans.length)
      throw new OmrUserError('Select an exam and scans.');
    const data = [];
    for (const item of scans) {
      try {
        if (!item?.client_scan_id) throw new OmrUserError('Missing capture ID.', 422);
        const row = await intake(sql, req.schoolId, req.user.internal_id, omr_exam_id, {
          ...item,
          batch_id: item.batch_id || batch_id,
          replace_existing: false,
        });
        data.push({
          clientScanId: row.clientScanId,
          scanId: row.scanId,
          sheetId: row.sheetId,
          status: row.status,
          totalScore: row.evaluation.totalScore,
          percentage: row.evaluation.percentage,
          idempotent: !!row.idempotent,
        });
      } catch (err) {
        if (!(err instanceof OmrUserError)) throw err;
        data.push({ clientScanId: item?.client_scan_id, code: err.code, error: err.message });
      }
    }
    res.json({ success: true, data, processed: data.filter((r) => r.scanId).length });
  }),
);

router.get(
  '/exceptions',
  requirePermission('omr.review'),
  asyncHandler(async (req, res) => {
    const { omr_exam_id } = req.query;

    const items = await sql`
    SELECT s.id as scan_id, s.sheet_id, s.omr_exam_id, s.detected_roll_number,
           s.student_enrollment_id, s.overall_confidence, s.exception_type,
           s.created_at, oe.title as exam_title,
           p.first_name, p.last_name, st.admission_no,
           (SELECT COUNT(*)::int FROM omr_review_items ri WHERE ri.scan_id = s.id AND ri.status = 'pending') as review_items_count
    FROM omr_scans s
    JOIN omr_exams oe ON oe.id = s.omr_exam_id AND oe.school_id = ${req.schoolId}
    LEFT JOIN student_enrollments se ON se.id = s.student_enrollment_id AND se.school_id = ${req.schoolId}
    LEFT JOIN students st ON st.id = se.student_id AND st.school_id = ${req.schoolId}
    LEFT JOIN persons p ON p.id = st.person_id
    WHERE s.school_id = ${req.schoolId}
      AND s.status = 'REVIEW_REQUIRED'
      ${omr_exam_id ? sql`AND s.omr_exam_id = ${omr_exam_id}` : sql``}
    ORDER BY s.created_at DESC
  `;

    res.json({ success: true, data: items });
  }),
);

router.get(
  '/batches',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const { omr_exam_id } = req.query;
    const batches = await sql`
    SELECT * FROM omr_batches
    WHERE school_id = ${req.schoolId}
      ${omr_exam_id ? sql`AND omr_exam_id = ${omr_exam_id}` : sql``}
    ORDER BY created_at DESC
    LIMIT 100
  `;
    res.json({ success: true, data: batches });
  }),
);

router.post(
  '/batches',
  requirePermission('omr.scan'),
  asyncHandler(async (req, res) => {
    const { omr_exam_id, name, device_id } = req.body;
    if (!omr_exam_id) return res.status(400).json({ error: 'omr_exam_id is required' });
    const [exam] = await sql`
    SELECT id FROM omr_exams WHERE id = ${omr_exam_id} AND school_id = ${req.schoolId} AND deleted_at IS NULL
  `;
    if (!exam) return res.status(404).json({ error: 'OMR Exam not found' });
    const [batch] = await sql`
    INSERT INTO omr_batches (school_id, omr_exam_id, name, status, device_id, created_by)
    VALUES (
      ${req.schoolId}, ${omr_exam_id}, ${name || 'Scan batch'}, 'open', ${device_id || null}, ${req.user.internal_id}
    )
    RETURNING *
  `;
    res.status(201).json({ success: true, data: batch });
  }),
);

router.get(
  '/scans',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const { exam_id, omr_exam_id, batch_id, status } = req.query;
    const examId = omr_exam_id || exam_id;
    const scans = await sql`
    SELECT s.id, s.sheet_id, s.omr_exam_id, s.batch_id, s.student_enrollment_id,s.approval_required,
           s.multiple_count,
           s.detected_roll_number, s.status, s.overall_confidence, s.exception_type,
           s.correct_count, s.wrong_count, s.blank_count, s.total_score, s.percentage, s.created_at,
           p.first_name, p.last_name, st.admission_no
    FROM omr_scans s
    LEFT JOIN student_enrollments se ON se.id = s.student_enrollment_id AND se.school_id = ${req.schoolId}
    LEFT JOIN students st ON st.id = se.student_id AND st.school_id = ${req.schoolId}
    LEFT JOIN persons p ON p.id = st.person_id
    WHERE s.school_id = ${req.schoolId} AND s.status <> 'SUPERSEDED'
      ${examId ? sql`AND s.omr_exam_id = ${examId}` : sql``}
      ${batch_id ? sql`AND s.batch_id = ${batch_id}` : sql``}
      ${status ? sql`AND s.status = ${status}` : sql``}
    ORDER BY s.created_at DESC
  `;
    res.json({
      success: true,
      data: scans.map((s) => ({
        ...s,
        student_id: s.student_enrollment_id,
        roll_number_detected: s.detected_roll_number,
        confidence_score: Number(s.overall_confidence || 0),
        is_flagged: s.status === 'REVIEW_REQUIRED',
        final_score: s.total_score,
      })),
    });
  }),
);

/**
 * GET /api/v1/omr/scans/:id
 * Retrieve detailed inspection record for manual verification
 */
router.get(
  '/scans/:id',
  requirePermission('omr.view'),
  asyncHandler(async (req, res) => {
    const [scan] = await sql`
    SELECT s.*, oe.title as exam_title, oe.positive_marks_per_question,
           oe.negative_marks_per_question, oe.blank_marks_per_question,
           p.first_name, p.last_name, st.admission_no
    FROM omr_scans s
    JOIN omr_exams oe ON oe.id = s.omr_exam_id AND oe.school_id = ${req.schoolId}
    LEFT JOIN student_enrollments se ON se.id = s.student_enrollment_id AND se.school_id = ${req.schoolId}
    LEFT JOIN students st ON st.id = se.student_id AND st.school_id = ${req.schoolId}
    LEFT JOIN persons p ON p.id = st.person_id
    WHERE s.id = ${req.params.id} AND s.school_id = ${req.schoolId}
    LIMIT 1
  `;
    if (!scan) {
      return res.status(404).json({ error: 'Scan record not found' });
    }

    const answers = await sql`
    SELECT sa.*, q.correct_option
    FROM omr_scan_answers sa
    LEFT JOIN omr_answer_keys ak ON ak.omr_exam_id = ${scan.omr_exam_id} AND ak.id = ${scan.answer_key_id} AND ak.school_id = ${req.schoolId}
    LEFT JOIN omr_answer_key_questions q ON q.answer_key_id = ak.id AND q.question_number = sa.question_number AND q.school_id = ${req.schoolId}
    WHERE sa.scan_id = ${scan.id} AND sa.school_id = ${req.schoolId}
    ORDER BY sa.question_number ASC
  `;

    const reviewItems = await sql`
    SELECT * FROM omr_review_items
    WHERE scan_id = ${scan.id} AND school_id = ${req.schoolId}
    ORDER BY question_number ASC
  `;

    res.json({
      success: true,
      data: {
        ...scan,
        options: resolveTemplatePreset({
          code: (await omrPaper(sql, req.schoolId, scan.omr_exam_id)).template_code,
        }).options,
        answers: answers.map((a) => ({
          ...a,
          evidence_crop: new Date(scan.evidence_expires_at).getTime() > Date.now() ? a.evidence_crop : null,
        })),
        reviewItems,
      },
    });
  }),
);

/**
 * POST /api/v1/omr/scans/:id/override
 * Override a detected answer during verification
 */
router.post(
  '/scans/:id/override',
  requirePermission('omr.review'),
  asyncHandler(async (req, res) => {
    const data = await reviseScan(sql, req.schoolId, req.user.internal_id, req.params.id, req.body);
    res.json({
      success: true,
      data,
      message: 'Answer and scan scores recalculated. Finalize to post official marks.',
    });
  }),
);

router.post(
  '/exams/:id/finalize',
  requirePermission('omr.finalize'),
  asyncHandler(async (req, res) => {
    const result = await finalizeExamResults({
      schoolId: req.schoolId,
      omrExamId: req.params.id,
      userId: req.user.internal_id,
      allowUnverifiedOverride: Boolean(req.body?.allow_unverified_override),
      overrideReason: req.body?.reason || null,
    });

    res.json({
      success: true,
      message: `Finalized and pushed ${result.pushedCount} marks to official examination records`,
      data: result,
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// 7. OMR ANALYTICS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/omr/exams/:id/analytics
 */
router.get(
  '/exams/:id/analytics',
  requirePermission('omr.analytics'),
  asyncHandler(async (req, res) => {
    const analytics = await getOmrExamAnalytics(req.schoolId, req.params.id);
    const mapped = {
      ...analytics,
      summary: analytics.summary
        ? {
            ...analytics.summary,
            total_sheets: analytics.totalSheets,
            average_score: analytics.summary.meanPercentage,
            highest_score: analytics.summary.maxScore,
            lowest_score: analytics.summary.minScore,
          }
        : { total_sheets: 0, average_score: 0, highest_score: 0, lowest_score: 0 },
      question_statistics: (analytics.questionAnalytics || []).map((q) => ({
        question_number: q.questionNumber,
        correct_percentage: q.correctPercentage,
        difficulty_level: q.difficulty,
        option_distribution: Object.fromEntries(
          Object.entries(q.optionDistribution || {}).map(([k, v]) => [k, v.percentage]),
        ),
      })),
    };
    res.json({ success: true, data: mapped });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// 8. AUDIT LOGS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/omr/audit
 */
router.get(
  '/audit',
  requirePermission('omr.audit'),
  asyncHandler(async (req, res) => {
    const logs = await sql`
    SELECT al.*, p.first_name, p.last_name
    FROM omr_audit_logs al
    LEFT JOIN users u ON u.id = al.user_id
    LEFT JOIN persons p ON p.id = u.person_id
    WHERE al.school_id = ${req.schoolId}
    ORDER BY al.created_at DESC
    LIMIT 100
  `;
    res.json({ success: true, data: logs });
  }),
);

export default router;
