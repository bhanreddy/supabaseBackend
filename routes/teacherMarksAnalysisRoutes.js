import express from 'express';
import { z } from 'zod';
import sql from '../db.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  listTeacherMarksAssignments,
  getTeacherMarksScope,
  getTeacherExamMarks,
  getTeacherStudentMarks,
} from '../services/teacherMarksAnalysisService.js';

const router = express.Router();
const scope = z.object({ class_section_id: z.string().uuid(), subject_id: z.string().uuid() });
router.use(requireAuth, requirePermission('marks.view'));

function read(path, schema, load) {
  router.get(path, asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const schoolId = req.activeContext?.school_id || req.user.schoolId;
    const personId = req.user.person_id;
    if (!schoolId || !personId || String(req.schoolId) !== String(schoolId)) {
      return res.status(403).json({ error: 'A staff profile in this school is required.' });
    }
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid marks analysis filters.' });
    const filters = parsed.data;
    const actor = { schoolId, personId, sectionId: filters.class_section_id, subjectId: filters.subject_id };
    return sendSuccess(res, schoolId, await load(sql, actor, filters));
  }));
}

read('/context', z.object({}), listTeacherMarksAssignments);
read('/scope', scope, getTeacherMarksScope);
read('/exam', scope.extend({ exam_id: z.string().uuid() }), (db, actor, filters) => getTeacherExamMarks(db, actor, filters.exam_id.toLowerCase()));
read('/student', scope.extend({
  student_id: z.string().uuid(),
  exam_type: z.string().min(1).max(50).optional(),
}), (db, actor, filters) => getTeacherStudentMarks(db, actor, filters.student_id, filters.exam_type));

export default router;
