import { sendCurriculumError } from './curriculumEnvelope.js';

/**
 * Validates optimistic lock version against If-Match header.
 * @param {number|string} currentVersion - Current version of entity in DB
 * @param {string|undefined} ifMatchHeader - Raw header string, e.g. '"17"' or '17'
 * @returns {boolean} - true if matched or header not required
 */
export function checkOptimisticMatch(currentVersion, ifMatchHeader) {
  if (!ifMatchHeader) return true;
  const cleanHeader = String(ifMatchHeader).replace(/^"|"$/g, '').trim();
  return String(currentVersion) === cleanHeader;
}

/**
 * Helper to abort if version mismatch occurs
 */
export function assertOptimisticMatch(res, currentVersion, ifMatchHeader) {
  if (!checkOptimisticMatch(currentVersion, ifMatchHeader)) {
    sendCurriculumError(
      res,
      409,
      'VERSION_CONFLICT',
      'This resource has changed since it was loaded.'
    );
    return false;
  }
  return true;
}
