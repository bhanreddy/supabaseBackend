import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { curriculumPipelineTenantGuard } from '../middleware/curriculumPipelineTenantGuard.js';
import { CurriculumImportEngine } from '../services/curriculumImport/importEngine.js';
import { validatePackage } from '../services/curriculumImport/validator.js';
import sql from '../db.js';

const router = express.Router();
const engine = new CurriculumImportEngine({ db: sql });

// Apply authentication and pipeline tenant guard to all import routes
router.use(requireAuth);
router.use(curriculumPipelineTenantGuard);

/**
 * POST /api/v1/curriculum/import/validate
 * Standalone pure validation endpoint for package authors
 */
router.post('/validate', (req, res) => {
  const packageData = req.body.package || req.body;
  const result = validatePackage(packageData, {schoolId: req.schoolId});
  return res.status(result.valid ? 200 : 400).json({
    success: result.valid,
    valid: result.valid,
    errors: result.errors
  });
});

/**
 * POST /api/v1/curriculum/import/preview
 * Dry-run execution: parses, resolves references, and plans diffs without writing to DB.
 */
router.post('/preview', async (req, res) => {
  try {
    const packageData = req.body.package || req.body;
    const result = await engine.execute({
      packageData,
      schoolId: req.schoolId,
      mode: 'preview',
      actor: req.actor,
      autoProvisionDependencies: Boolean(req.body.auto_provision_dependencies)
    });

    return res.status(200).json({
      success: true,
      data: result
    });
  } catch (err) {
    const statusCode = err.statusCode || 400;
    return res.status(statusCode).json({
      success: false,
      code: err.code || 'IMPORT_PREVIEW_FAILED',
      error: err.message,
      errors: err.errors || []
    });
  }
});

/**
 * POST /api/v1/curriculum/import/apply
 * Atomic transactional execution: creates/updates curriculum, nodes, outcomes, and citations.
 */
router.post('/apply', async (req, res) => {
  try {
    const packageData = req.body.package || req.body;
    const idempotencyKey = req.headers['idempotency-key'] || req.body.idempotency_key || null;
    const expectedPlanFingerprint = req.body.expected_plan_fingerprint || null;

    const result = await engine.execute({
      packageData,
      schoolId: req.schoolId,
      mode: 'apply',
      actor: req.actor,
      idempotencyKey,
      expectedPlanFingerprint,
      autoProvisionDependencies: Boolean(req.body.auto_provision_dependencies)
    });

    return res.status(201).json({
      success: true,
      data: result
    });
  } catch (err) {
    const statusCode = err.statusCode || (err.code === 'STALE_PREVIEW_REJECTED' ? 409 : 400);
    return res.status(statusCode).json({
      success: false,
      code: err.code || 'IMPORT_APPLY_FAILED',
      error: err.message,
      errors: err.errors || []
    });
  }
});

/**
 * GET /api/v1/curriculum/import/runs
 * List recent import runs for the authenticated school
 */
router.get('/runs', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit || 20), 100);
    const offset = Math.max(Number(req.query.offset || 0), 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset > 10000) return res.status(400).json({success:false,code:'INVALID_PAGE',error:'Invalid pagination'});

    const runs = await sql`
      SELECT id, package_key, package_version, package_checksum,
             curriculum_id, curriculum_version_id, mode, status,
             counts, summary, actor_email, started_at, completed_at
      FROM public.curriculum_import_runs
      WHERE school_id = ${req.schoolId}
      ORDER BY started_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    return res.status(200).json({
      success: true,
      data: runs
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: 'RUNS_QUERY_FAILED',
      error: err.message
    });
  }
});

/**
 * GET /api/v1/curriculum/import/runs/:id
 * Retrieve details and provenance mappings of a specific import run under the authenticated school
 */
router.get('/runs/:id', async (req, res) => {
  try {
    const runId = req.params.id;
    const [run] = await sql`
      SELECT *
      FROM public.curriculum_import_runs
      WHERE id = ${runId}
        AND school_id = ${req.schoolId}
    `;

    if (!run) {
      return res.status(404).json({
        success: false,
        code: 'RUN_NOT_FOUND',
        error: `Import run '${runId}' not found for School ${req.schoolId}.`
      });
    }

    const mappings = await sql`
      SELECT entity_type, external_key, entity_id, content_hash
      FROM public.curriculum_import_entity_mappings
      WHERE import_run_id = ${runId}
        AND school_id = ${req.schoolId}
    `;

    const provenance = await sql`
      SELECT entity_type, external_key, source_key, source_title, locator, provenance_type
      FROM public.curriculum_entity_provenance
      WHERE curriculum_id = ${run.curriculum_id}
        AND curriculum_version_id = ${run.curriculum_version_id}
        AND school_id = ${req.schoolId}
    `;

    return res.status(200).json({
      success: true,
      data: {
        run,
        mappings,
        provenance
      }
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: 'RUN_LOOKUP_FAILED',
      error: err.message
    });
  }
});

export default router;
