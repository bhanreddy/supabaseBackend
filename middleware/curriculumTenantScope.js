// Only authenticated context supplies the tenant for curriculum operations.
export function curriculumTenantScope(req) {
  const schoolId = Number(req.user?.schoolId);
  if (!Number.isSafeInteger(schoolId) || schoolId <= 0) return {error: 'A positive authenticated school ID is required.'};
  const envelopes = [req.query, req.params, req.body, req.body?.package];
  for (const envelope of envelopes) {
    for (const key of ['school_id', 'schoolId']) {
      if (envelope?.[key] !== undefined && Number(envelope[key]) !== schoolId) return {error: 'Supplied school ID conflicts with the authenticated school.'};
    }
  }
  return {schoolId};
}
