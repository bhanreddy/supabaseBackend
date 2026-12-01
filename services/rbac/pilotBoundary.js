import sql from '../../db.js';

// High-speed in-memory cache for pilot configuration (30s TTL)
let cachedPilotConfig = null;
let lastCacheFetchTime = 0;
const CACHE_TTL_MS = 30 * 1000;

// The single source of truth for the pilot school ID set
const PILOT_SCHOOL_IDS = new Set([1]);

/**
 * Returns true if the given tenant school is part of the RBAC V2 pilot.
 * @param {number|string|null|undefined} schoolId
 * @returns {boolean}
 */
export function isRbacPilotTenant(schoolId) {
  if (schoolId == null) return false;
  const numericId = Number(schoolId);
  if (Number.isNaN(numericId)) return false;
  return PILOT_SCHOOL_IDS.has(numericId);
}

/**
 * Fetches the active pilot configuration for School 1 from the database.
 * Supports instant cache invalidation.
 */
export async function getPilotConfig(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedPilotConfig && now - lastCacheFetchTime < CACHE_TTL_MS) {
    return cachedPilotConfig;
  }

  try {
    const [config] = await sql`
      SELECT * FROM public.rbac_pilot_config WHERE school_id = 1 LIMIT 1;
    `;
    cachedPilotConfig = config || { school_id: 1, mode: 'SHADOW', enforce_school_1: false };
    lastCacheFetchTime = now;
    return cachedPilotConfig;
  } catch (err) {
    console.warn('[PilotBoundary] Error fetching pilot config, defaulting to SHADOW:', err.message);
    return { school_id: 1, mode: 'SHADOW', enforce_school_1: false };
  }
}

/**
 * Returns true if RBAC V2 enforcement is active for the given school.
 * If false, the school operates in SHADOW mode (evaluates RBAC V2, logs divergence, but returns legacy decision).
 * @param {number|string} schoolId
 * @returns {Promise<boolean>}
 */
export async function isRbacPilotEnforced(schoolId) {
  if (!isRbacPilotTenant(schoolId)) {
    return false;
  }

  // Environment override takes highest precedence (e.g. for testing / emergency toggle)
  if (process.env.RBAC_V2_ENFORCE_SCHOOL_1 === 'true') {
    return true;
  }
  if (process.env.RBAC_V2_ENFORCE_SCHOOL_1 === 'false') {
    return false;
  }

  const config = await getPilotConfig();
  return Boolean(config.enforce_school_1 && config.mode === 'ENFORCED');
}

/**
 * Instantly invalidates the in-memory pilot configuration cache.
 */
export function invalidatePilotConfigCache() {
  cachedPilotConfig = null;
  lastCacheFetchTime = 0;
}
