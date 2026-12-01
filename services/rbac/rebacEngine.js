import sql from '../../db.js';

/**
 * ReBAC (Relationship-Based Access Control) Engine for SchoolIMS
 * Evaluates live graph relationships between users and target domain resources:
 * - Parent -> Child
 * - Teacher -> Class Section & Subject
 * - Student -> Self
 * - Staff -> Self
 */
class RebacEngine {

  /**
   * Evaluates if a user (or parent profile) is the parent/guardian of a given student.
   * @param {Object} params
   * @param {string} params.userId - Authenticated user UUID
   * @param {string} params.studentId - Target student UUID
   * @param {number|string} params.schoolId - Tenant school ID
   * @returns {Promise<boolean>}
   */
  static async isParentOfStudent({ userId, studentId, schoolId, parentId = null }) {
    if ((!userId && !parentId) || !studentId) return false;
    const numericSchoolId = Number(schoolId);

    if (parentId) {
      const [directMatch] = await sql`
        SELECT 1 FROM public.student_parents sp
        WHERE sp.parent_id = ${parentId}
          AND sp.student_id = ${studentId}
          AND sp.school_id = ${numericSchoolId}
          AND sp.deleted_at IS NULL
        LIMIT 1;
      `;
      if (directMatch) return true;
    }

    if (userId) {
      const [userMatch] = await sql`
        SELECT 1 FROM public.student_parents sp
        JOIN public.parents p ON p.id = sp.parent_id
        JOIN public.users u ON u.person_id = p.person_id
        WHERE u.id = ${userId}
          AND sp.student_id = ${studentId}
          AND sp.school_id = ${numericSchoolId}
          AND sp.deleted_at IS NULL
          AND u.deleted_at IS NULL
        LIMIT 1;
      `;
      return Boolean(userMatch);
    }

    return false;
  }

  /**
   * Evaluates if a teacher is assigned to a class section (either as Class Teacher or Subject Teacher).
   * @param {Object} params
   * @param {string} params.userId - Authenticated user UUID
   * @param {string} params.classSectionId - Class Section UUID
   * @param {number|string} params.schoolId - Tenant school ID
   * @returns {Promise<boolean>}
   */
  static async isAssignedTeacherOfSection({ userId, classSectionId, schoolId }) {
    if (!userId || !classSectionId) return false;
    const numericSchoolId = Number(schoolId);

    // 1. Check Class Teacher
    const [isClassTeacher] = await sql`
      SELECT 1 FROM public.class_sections cs
      JOIN public.staff st ON st.id = cs.class_teacher_id
      JOIN public.users u ON u.person_id = st.person_id
      WHERE u.id = ${userId}
        AND cs.id = ${classSectionId}
        AND cs.school_id = ${numericSchoolId}
        AND cs.deleted_at IS NULL
      LIMIT 1;
    `;
    if (isClassTeacher) return true;

    // 2. Check Subject Teacher in section
    const [isSubjectTeacher] = await sql`
      SELECT 1 FROM public.class_subjects csub
      JOIN public.staff st ON st.id = csub.teacher_id
      JOIN public.users u ON u.person_id = st.person_id
      WHERE u.id = ${userId}
        AND csub.class_section_id = ${classSectionId}
        AND csub.school_id = ${numericSchoolId}
        AND csub.deleted_at IS NULL
      LIMIT 1;
    `;
    return Boolean(isSubjectTeacher);
  }

  /**
   * Evaluates if a teacher teaches a specific subject in a class section.
   * @param {Object} params
   * @param {string} params.userId - Authenticated user UUID
   * @param {string} params.classSectionId - Class Section UUID
   * @param {string} params.subjectId - Subject UUID
   * @param {number|string} params.schoolId - Tenant school ID
   * @returns {Promise<boolean>}
   */
  static async isSubjectTeacherOfSection({ userId, classSectionId, subjectId, schoolId }) {
    if (!userId || !classSectionId || !subjectId) return false;
    const numericSchoolId = Number(schoolId);

    const [match] = await sql`
      SELECT 1 FROM public.class_subjects csub
      JOIN public.staff st ON st.id = csub.teacher_id
      JOIN public.users u ON u.person_id = st.person_id
      WHERE u.id = ${userId}
        AND csub.class_section_id = ${classSectionId}
        AND csub.subject_id = ${subjectId}
        AND csub.school_id = ${numericSchoolId}
        AND csub.deleted_at IS NULL
      LIMIT 1;
    `;
    return Boolean(match);
  }

  /**
   * Evaluates if a user is the student themselves.
   * @param {Object} params
   * @param {string} params.userId - Authenticated user UUID
   * @param {string} params.studentId - Target student UUID
   * @returns {Promise<boolean>}
   */
  static async isSelfStudent({ userId, studentId }) {
    if (!userId || !studentId) return false;

    const [match] = await sql`
      SELECT 1 FROM public.students s
      WHERE s.id = ${studentId}
        AND (
          s.auth_user_id = ${userId}
          OR EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = ${userId}
              AND u.person_id = s.person_id
              AND u.deleted_at IS NULL
          )
        )
        AND s.deleted_at IS NULL
      LIMIT 1;
    `;
    return Boolean(match);
  }

  /**
   * Evaluates if a user is the staff member themselves.
   * @param {Object} params
   * @param {string} params.userId - Authenticated user UUID
   * @param {string} params.staffId - Target staff UUID
   * @returns {Promise<boolean>}
   */
  static async isSelfStaff({ userId, staffId }) {
    if (!userId || !staffId) return false;

    const [match] = await sql`
      SELECT 1 FROM public.staff st
      JOIN public.users u ON u.person_id = st.person_id
      WHERE u.id = ${userId}
        AND st.id = ${staffId}
        AND st.deleted_at IS NULL
      LIMIT 1;
    `;
    return Boolean(match);
  }
}

export default RebacEngine;
