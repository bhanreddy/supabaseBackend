export const PLATFORM_JWT_ISSUER = 'nexsyrus-superadmin';
export const PLATFORM_JWT_AUDIENCE = 'nexsyrus-superadmin-app';

export const CURRICULUM_PERMISSIONS = {
  smartqr: 'smartqr.agent',
  read: 'curriculum.read',
  author: 'curriculum.author',
  review: 'curriculum.review',
  publish: 'curriculum.publish',
  deploy: 'curriculum.deploy',
  questionRead: 'curriculum.questions.read',
  questionAuthor: 'curriculum.questions.author',
  questionImport: 'curriculum.questions.import',
  questionReview: 'curriculum.questions.review',
  questionApprove: 'curriculum.questions.approve',
};

const CURRICULUM_PERMISSION_VALUES = new Set(Object.values(CURRICULUM_PERMISSIONS));

export function curriculumPermissionsFor(role, overrides = []) {
  const granted = new Set();
  if (role === 'FOUNDER' || role === 'SUPER_ADMIN') {
    for (const permission of CURRICULUM_PERMISSION_VALUES) granted.add(permission);
  }
  for (const row of overrides) {
    if (!CURRICULUM_PERMISSION_VALUES.has(row.permission)) continue;
    if (row.effect === 'GRANT') granted.add(row.permission);
    if (row.effect === 'DENY') granted.delete(row.permission);
  }
  return granted;
}

export function peekJwtIssuer(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    const json = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof json.iss === 'string' ? json.iss : null;
  } catch {
    return null;
  }
}
