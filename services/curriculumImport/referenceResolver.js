import { formatError } from './validator.js';

/**
 * Deterministically normalizes academic year string.
 * e.g. "2026 - 27", "2026-27", "2026-2027"
 */
export function normalizeAcademicYearCode(raw) {
  if (!raw) return '';
  return String(raw).trim().replace(/\s+/g, '');
}

/**
 * Deterministically normalizes class/grade code.
 * e.g. "GRADE_1" -> "1", "Grade 6" -> "6", "Class 10" -> "10", "LKG" -> "lkg"
 */
export function normalizeGradeCode(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  const numMatch = str.match(/^(?:grade|class)?\s*([0-9]+)$/i);
  if (numMatch) return numMatch[1];
  return str.toLowerCase();
}

/**
 * Deterministically normalizes subject name / code.
 * e.g. "MATH" -> "math", "Mathematics" -> "mathematics"
 */
export function normalizeSubjectCode(raw) {
  if (!raw) return '';
  return String(raw).trim().toLowerCase();
}

/**
 * Resolves application references strictly for the authoritative school
 */
export class ReferenceResolver {
  /**
   * @param {import('postgres').Sql} db
   * @param {object} options
   */
  constructor(db, options = {}) {
    this.db = db;
    this.options = options;
  }

  /**
   * Resolves academic year, class, subject, and existing curriculum records.
   * Scoped strictly to the authoritative school.
   */
  async resolveAll(packageData) {
    const schoolId = this.options.schoolId;
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0 || packageData.school_id !== schoolId) throw new Error('Authoritative school scope is required for reference resolution');
    const errors = [];
    const resolved = {
      schoolId: schoolId,
      academicYear: null,
      class: null,
      subject: null,
      curriculum: null,
      releaseVersion: null
    };

    const header = packageData.curriculum;

    // 1. Verify the target school exists
    const [school] = await this.db`
      SELECT id, name, code FROM public.schools WHERE id = ${schoolId}
    `;
    if (!school) {
      errors.push(formatError({
        code: 'TENANT_NOT_FOUND',
        entityType: 'school',
        explanation: `Mandatory target tenant school_id ${schoolId} does not exist in the database.`,
        guidance: 'Ensure the target school is initialized before running the curriculum import pipeline.'
      }));
      return { resolved, errors };
    }

    // 2. Resolve Academic Year
    const rawAy = header.academic_year;
    const normAy = normalizeAcademicYearCode(rawAy);
    const academicYears = await this.db`
      SELECT id, code, name, status, start_date, end_date
      FROM public.academic_years
      WHERE school_id = ${schoolId}
        AND deleted_at IS NULL
    `;

    const matchedAy = academicYears.find((ay) => {
      const c = normalizeAcademicYearCode(ay.code);
      const n = normalizeAcademicYearCode(ay.name);
      return c === normAy || n === normAy || (c.includes(normAy) && normAy.length >= 4);
    }) || academicYears.find(ay => ay.status === 'ACTIVE');

    if (!matchedAy) {
      errors.push(formatError({
        code: 'ACADEMIC_YEAR_NOT_FOUND',
        entityType: 'academic_year',
        fieldPath: 'curriculum.academic_year',
        explanation: `Academic year '${rawAy}' could not be resolved for School ${schoolId}.`,
        guidance: `Configured academic years for the target school: ${academicYears.map(a => a.code).join(', ') || 'None'}.`
      }));
    } else {
      resolved.academicYear = matchedAy;
    }

    // 3. Resolve Class / Grade
    const rawGrade = header.grade;
    const normGrade = normalizeGradeCode(rawGrade);
    const classes = await this.db`
      SELECT id, name, code
      FROM public.classes
      WHERE school_id = ${schoolId}
        AND deleted_at IS NULL
    `;

    let matchedClass = classes.find((c) => {
      const cNameNorm = normalizeGradeCode(c.name);
      const cCodeNorm = normalizeGradeCode(c.code);
      return cNameNorm === normGrade || cCodeNorm === normGrade || c.name.trim() === String(rawGrade).trim();
    });

    // Auto-create missing class for school 1 if enabled (e.g. during seeding / dependency setup)
    if (!matchedClass && this.options.autoProvisionDependencies) {
      const classNameToCreate = normGrade.length <= 2 ? normGrade : rawGrade;
      const [newClass] = await this.db`
        INSERT INTO public.classes (school_id, name, sort_order)
        VALUES (${schoolId}, ${classNameToCreate}, ${parseInt(normGrade, 10) || 1})
        RETURNING id, name, code
      `;
      matchedClass = newClass;
    }

    if (!matchedClass) {
      errors.push(formatError({
        code: 'CLASS_NOT_FOUND',
        entityType: 'class',
        fieldPath: 'curriculum.grade',
        explanation: `Grade / Class '${rawGrade}' does not exist for School ${schoolId}.`,
        guidance: `Available classes in the target school: ${classes.map(c => c.name).join(', ') || 'None'}. Add class '${rawGrade}' to the target school or use auto-provisioning.`
      }));
    } else {
      resolved.class = matchedClass;
    }

    // 4. Resolve Subject
    const rawSub = header.subject;
    const normSub = normalizeSubjectCode(rawSub);
    const subjects = await this.db`
      SELECT id, name, code
      FROM public.subjects
      WHERE school_id = ${schoolId}
        AND deleted_at IS NULL
    `;

    let matchedSubject = subjects.find((s) => {
      const sNameNorm = normalizeSubjectCode(s.name);
      const sCodeNorm = normalizeSubjectCode(s.code);
      return (
        sNameNorm === normSub ||
        sCodeNorm === normSub ||
        (normSub === 'math' && sNameNorm.includes('math')) ||
        (normSub === 'mathematics' && sNameNorm.includes('math')) ||
        (normSub === 'science' && sNameNorm.includes('science')) ||
        (normSub === 'sci' && sNameNorm.includes('science'))
      );
    });

    // Auto-create missing subject for school 1 if enabled
    if (!matchedSubject && this.options.autoProvisionDependencies) {
      const subjectNameToCreate = rawSub;
      const [newSub] = await this.db`
        INSERT INTO public.subjects (school_id, name, code)
        VALUES (${schoolId}, ${subjectNameToCreate}, ${rawSub.substring(0, 10).toUpperCase()})
        RETURNING id, name, code
      `;
      matchedSubject = newSub;
    }

    if (!matchedSubject) {
      errors.push(formatError({
        code: 'SUBJECT_NOT_FOUND',
        entityType: 'subject',
        fieldPath: 'curriculum.subject',
        explanation: `Subject '${rawSub}' does not exist for School ${schoolId}.`,
        guidance: `Available subjects in the target school: ${subjects.map(s => s.name.trim()).join(', ') || 'None'}. Add subject '${rawSub}' to the target school or use auto-provisioning.`
      }));
    } else {
      resolved.subject = matchedSubject;
    }

    // 5. Check Existing Curriculum & Release Version by Code under the authoritative school
    const [existingCurriculum] = await this.db`
      SELECT id, name, code, status, version, current_version_id
      FROM public.curricula
      WHERE school_id = ${schoolId}
        AND code = ${header.code}
        AND deleted_at IS NULL
    `;

    if (existingCurriculum) {
      resolved.curriculum = existingCurriculum;
      const targetVersion = header.intended_release_version || '1.0.0';
      const [existingVersion] = await this.db`
        SELECT id, version_number, status, checksum, published_at
        FROM public.curriculum_release_versions
        WHERE curriculum_id = ${existingCurriculum.id}
          AND version_number = ${targetVersion}
          AND deleted_at IS NULL
      `;
      if (existingVersion) {
        resolved.releaseVersion = existingVersion;
      }
    }

    return {
      resolved,
      errors
    };
  }
}
