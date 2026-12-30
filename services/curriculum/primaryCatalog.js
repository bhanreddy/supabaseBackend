// SchoolIMS primary reference subjects (v453). v454 replaced the old master
// tables with versioned offerings. Books need identities before authoring starts.
const reference = [
  ['math', 'Maths', 'Mathematics'],
  ['eng', 'English', 'English Language & Literature'],
  ['evs', 'Environmental Studies'],
  ['sci', 'Science', 'General Science'],
  ['soc', 'Social Studies', 'Social Science', 'SST'],
  ['comp', 'Computer Science', 'Computer Science & Coding', 'Computers'],
  ['tel', 'Telugu', 'Telugu Language'],
  ['hin', 'Hindi', 'Hindi Language'],
  ['art', 'Visual & Performing Arts', 'Arts'],
  ['pe', 'Physical & Health Education', 'Physical Education'],
];
const grades = ['NURSERY', 'LKG', 'UKG', '1', '2', '3', '4', '5'].map((code) => ({
  code,
  label: code === 'NURSERY' ? 'Nursery' : /^\d+$/.test(code) ? 'Class ' + code : code,
}));
const levels = grades.map(({ code }) => (/^\d+$/.test(code) ? 'GRADE_' + code : code));
const key = (value) => value.toLowerCase().replace(/[\s_-]+/g, '');
const aliases = new Map(reference.flatMap((names) => names.map((name) => [key(name), names[0]])));

export function gradeCode(value) {
  const code = String(value ?? '')
    .trim()
    .toUpperCase();
  return code.match(/^(?:CLASS|GRADE|STD|C)?[ _-]*0?([1-9]|1[0-2])$/)?.[1] ?? code.replace(/^GRADE_/, '');
}
export function subjectCode(value) {
  const code = String(value ?? '')
    .trim()
    .toLowerCase();
  return aliases.get(key(code)) ?? code;
}
export function subjectLabel(code) {
  const canonical = subjectCode(code);
  return reference.find((row) => row[0] === canonical)?.[1] ?? canonical;
}
export function poolKey({ grade, subject }) {
  return JSON.stringify([gradeCode(grade), subjectCode(subject)]);
}
export function describePool(pool, catalog) {
  const grade = gradeCode(pool.grade),
    subject = subjectCode(pool.subject);
  return {
    ...pool,
    gradeCode: grade,
    subjectCode: subject,
    gradeLabel: grades.find((g) => g.code === grade)?.label ?? 'Class ' + pool.grade,
    subjectLabel: catalog.subjects.find((s) => s.code === subject)?.label ?? pool.subject,
  };
}

export async function primaryCatalog(tx) {
  // Cross the distinct primary subject set with all primary grades. A tenant's
  // timetable and the number of books/versions never determine print quotas.
  const rows = await tx`SELECT o.canonical_subject_code AS code, o.canonical_subject_name AS label
    FROM curriculum_offerings o JOIN curriculum_versions v ON v.id=o.curriculum_version_id
    JOIN curriculum_products p ON p.id=v.curriculum_product_id
    WHERE p.status='ACTIVE' AND p.archived_at IS NULL
      AND v.status IN ('DRAFT','IN_REVIEW','CHANGES_REQUESTED','APPROVED','SCHEDULED','PUBLISHED')
      AND o.standard_grade_level = ANY(${levels}::text[])
    ORDER BY (v.status='PUBLISHED') DESC, v.created_at DESC, o.id`;
  const names = new Map(reference.map(([code, label]) => [code, label]));
  const extra = new Map();
  for (const row of rows) {
    const code = subjectCode(row.code);
    if (!names.has(code) && !extra.has(code)) extra.set(code, row.label?.trim() || code);
  }
  const subjects = [...names, ...[...extra].sort(([a], [b]) => a.localeCompare(b))].map(([code, label]) => ({
    code,
    label,
  }));
  return { grades, subjects, target: 100 };
}
