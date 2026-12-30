import { fail } from './contracts.js';
const deny = () => fail(403, 'SCAN_DENIED', 'Open Scan in SchoolIMS with an eligible account.');
export async function entitlement(tx, u, p) {
  if (
    !u.roles?.includes('student') ||
    !u.learnerId ||
    !u.classId ||
    !u.person_id ||
    (p.school_id && p.school_id !== Number(u.schoolId))
  )
    throw deny();
  const [ok] = await tx`SELECT 1 FROM smartqr_entitlements g
 JOIN classes cl ON cl.id=g.class_id AND cl.school_id=g.school_id AND cl.deleted_at IS NULL
 JOIN class_sections cs ON cs.class_id=cl.id AND cs.school_id=g.school_id AND cs.deleted_at IS NULL
 JOIN student_enrollments e ON e.class_section_id=cs.id AND e.school_id=g.school_id
 JOIN students s ON s.id=e.student_id AND s.school_id=g.school_id
 WHERE s.status_id=1 AND s.deleted_at IS NULL AND e.deleted_at IS NULL AND e.status='active' AND e.start_date<=CURRENT_DATE
 AND (e.end_date IS NULL OR e.end_date>=CURRENT_DATE) AND s.person_id=${u.person_id} AND s.id=${u.learnerId}
 AND g.pool_id=${p.pool_id} AND g.book_id=${p.book_id} AND g.class_id=${u.classId} AND g.school_id=${Number(u.schoolId)} LIMIT 1 FOR SHARE`;
  if (!ok) throw deny();
}
