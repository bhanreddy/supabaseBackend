/** Copy intent precedes the database commit, so it also covers crash recovery. */
export function rollbackCandidates(records, school = null) {
  const candidates = new Map();
  for (const record of records) {
    if (!['copy-intent', 'migrated'].includes(record.status) || (school && String(record.schoolId) !== String(school))) continue;
    candidates.set(`${record.schoolId}/${record.personId}`, record);
  }
  return [...candidates.values()];
}
