export const scheduledLeaveNotificationsEnabled = (env = process.env) =>
  env.LEAVE_SUBMISSION_SCHEDULED_ENABLED === 'true';

// Mixed-day records are displayed incorrectly by Android versions still in use.
export const mixedDayLeaveEnabled = (env = process.env) =>
  env.NODE_ENV !== 'production' && env.LEAVE_MIXED_DAY_ENABLED === 'true';

export const RELEASE_MODULES = [
  'curriculum_v2', 'attendance_self_service', 'paperforge_banks',
  'secure_media', 'fluency_improver', 'school_copilot',
];

export function enabledReleaseModules(env = process.env) {
  const modules = new Set((env.SCHOOLIMS_ENABLED_MODULES || '').split(',').map(key => key.trim()).filter(Boolean));
  for (const key of modules) {
    if (!RELEASE_MODULES.includes(key)) throw new Error(`Unknown SchoolIMS release module: ${key}`);
  }
  return modules;
}

// Relative to /api/v1. Keep unrelated legacy endpoints outside this router.
export function isCurriculumV1Path(path) {
  return /^\/(curricula|curriculum-versions|curriculum-imports|lessons|lesson-plans|lesson-deliveries|competencies|assessments|assessment-assignments|assessment-attempts|mastery|resources)(\/|$)/i.test(path)
    || /^\/(classes\/[^/]+\/curriculum-progress|students\/[^/]+\/(outcomes|remediation-plans)|ai\/(curriculum|proposals))(\/|$)/i.test(path)
    || /^\/curriculum\/(search|bulk|assessments|assessment-assignments|assessment-attempts)(\/|$)/i.test(path);
}
