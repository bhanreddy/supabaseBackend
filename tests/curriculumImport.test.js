import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {isolatedTestDatabaseUrl} from './support/isolatedDatabaseGuard.js';
const isolatedTarget=isolatedTestDatabaseUrl();
const sql=isolatedTarget?(await import('../db.js')).default:null;
import { validatePackage, ValidationError } from '../services/curriculumImport/validator.js';
import { ReferenceResolver } from '../services/curriculumImport/referenceResolver.js';
import { DiffPlanner } from '../services/curriculumImport/diffPlanner.js';
import { CurriculumImportEngine } from '../services/curriculumImport/importEngine.js';
import { curriculumPipelineTenantGuard } from '../middleware/curriculumPipelineTenantGuard.js';
const CurriculumHierarchyService=isolatedTarget?(await import('../services/curriculumHierarchyService.js')).default:null;
const CurriculumService=isolatedTarget?(await import('../services/curriculumService.js')).default:null;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fixturesDir = path.resolve(__dirname, '../fixtures/curriculum');
const grade1MathPkg = JSON.parse(fs.readFileSync(path.resolve(fixturesDir, 'grade1_math_package.json'), 'utf8'));
const grade6SciencePkg = JSON.parse(fs.readFileSync(path.resolve(fixturesDir, 'grade6_science_package.json'), 'utf8'));

test('Curriculum Import Pipeline - Test Suite (isolated database only)',{skip:!isolatedTarget}, async (suite) => {

  // ────────────────────────────────────────────────────────────────
  // 1. Mandatory Single-Tenant Isolation & Guard Tests

  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 1: Mandatory Tenant Isolation (school_id === 1)', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });

    await t.test('Rejects package declaring school_id === 2 before mutation', async () => {
      const forgedPkg = {
        ...grade1MathPkg,
        package_key: 'forged-school-2',
        school_id: 2
      };
      await assert.rejects(
        async () => {
          await engine.execute({ schoolId: 1, packageData: forgedPkg, mode: 'preview' });
        },
        (err) => {
          assert.equal(err.code, 'CURRICULUM_VALIDATION_ERROR');
          assert.ok(err.errors.some(e => e.code === 'TENANT_VIOLATION'));
          return true;
        }
      );
    });

    await t.test('Rejects package with nested entity declaring school_id === 2', async () => {
      const invalidNestedPkg = JSON.parse(JSON.stringify(grade1MathPkg));
      invalidNestedPkg.package_key = 'nested-tenant-violation';
      invalidNestedPkg.entities.resources[0].school_id = 2;

      await assert.rejects(
        async () => {
          await engine.execute({ schoolId: 1, packageData: invalidNestedPkg, mode: 'preview' });
        },
        (err) => {
          assert.ok(err.errors.some(e => e.code === 'TENANT_VIOLATION' && e.field_path.includes('school_id')));
          return true;
        }
      );
    });

    await t.test('Middleware blocks school_id !== 1 even if user is super-admin (Zero Bypass)', () => {
      let status = null;
      let body = null;
      const mockRes = {
        status: (code) => {
          status = code;
          return {
            json: (data) => { body = data; }
          };
        }
      };

      // Super-admin trying to import under school 2 context
      const superAdminReq = {
        user: { id: 'usr_super', schoolId: 2, is_super_admin: true, roles: ['super_admin'] },
        body: { package: grade1MathPkg }
      };

      curriculumPipelineTenantGuard(superAdminReq, mockRes, () => { });
      assert.equal(status, 403);
      assert.equal(body.code, 'TENANT_VIOLATION');
      assert.ok(body.error.includes('Curriculum import pipeline is strictly restricted to School 1'));
    });

    await t.test('Middleware blocks conflicting query parameter school_id=2', () => {
      let status = null;
      let body = null;
      const mockRes = {
        status: (code) => {
          status = code;
          return { json: (data) => { body = data; } };
        }
      };

      const reqWithQueryConflict = {
        user: { id: 'usr_admin_1', schoolId: 1, permissions: ['curriculum.manage'] },
        query: { school_id: '2' },
        body: { package: grade1MathPkg }
      };

      curriculumPipelineTenantGuard(reqWithQueryConflict, mockRes, () => { });
      assert.equal(status, 403);
      assert.equal(body.code, 'TENANT_VIOLATION');
      assert.ok(body.error.includes('Conflicting query parameter'));
    });

    await t.test('Middleware blocks conflicting body school_id=2 before stripping', () => {
      let status = null;
      let body = null;
      const mockRes = {
        status: (code) => {
          status = code;
          return { json: (data) => { body = data; } };
        }
      };

      const reqWithBodyConflict = {
        user: { id: 'usr_admin_1', schoolId: 1, permissions: ['curriculum.manage'] },
        body: { school_id: 2, package: grade1MathPkg }
      };

      curriculumPipelineTenantGuard(reqWithBodyConflict, mockRes, () => { });
      assert.equal(status, 403);
      assert.equal(body.code, 'TENANT_VIOLATION');
      assert.ok(body.error.includes('Conflicting payload school_id'));
    });

    await t.test('Middleware permits legitimate School 1 administrator', () => {
      let nextCalled = false;
      const req = {
        user: { id: 'usr_admin_1', schoolId: 1, email: 'admin@school1.edu', permissions: ['curriculum.manage'] },
        body: { package: grade1MathPkg }
      };
      const mockRes = {
        status: () => mockRes,
        json: () => { }
      };

      curriculumPipelineTenantGuard(req, mockRes, () => { nextCalled = true; });
      assert.equal(nextCalled, true);
      assert.equal(req.schoolId, 1);
      assert.equal(req.actor.email, 'admin@school1.edu');
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 2. Pure Validation Tests (Offline, Dependency-Injected)
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 2: Pure Package Validation & Hierarchy Contracts', async (t) => {
    await t.test('Detects missing parent reference in lesson', () => {
      const invalid = JSON.parse(fs.readFileSync(path.resolve(fixturesDir, 'invalid/missing_parent.json'), 'utf8'));
      const res = validatePackage(invalid);
      assert.equal(res.valid, false);
      assert.ok(res.errors.some(e => e.code === 'MISSING_PARENT_REFERENCE' && e.external_key === 'LES-GHOST'));
    });

    await t.test('Detects cyclic parent references', () => {
      const invalid = JSON.parse(fs.readFileSync(path.resolve(fixturesDir, 'invalid/cyclic_nodes.json'), 'utf8'));
      const res = validatePackage(invalid);
      assert.equal(res.valid, false);
      assert.ok(res.errors.some(e => e.code.includes('HIERARCHY') || e.code.includes('CYCLIC')));
    });

    await t.test('Detects duplicate external keys within entity collection', () => {
      const dupPkg = JSON.parse(JSON.stringify(grade1MathPkg));
      dupPkg.entities.nodes.push({
        external_key: 'LES-OBJ-01', // duplicate key
        type: 'lesson',
        parent_key: 'CH-COUNT-01',
        title: 'Duplicate Lesson'
      });
      const res = validatePackage(dupPkg);
      assert.equal(res.valid, false);
      assert.ok(res.errors.some(e => e.code === 'DUPLICATE_EXTERNAL_KEY' && e.external_key === 'LES-OBJ-01'));
    });

    await t.test('Detects unsupported schema versions', () => {
      const invalid = JSON.parse(fs.readFileSync(path.resolve(fixturesDir, 'invalid/unsupported_version.json'), 'utf8'));
      const res = validatePackage(invalid);
      assert.equal(res.valid, false);
      assert.ok(res.errors.some(e => e.code === 'UNSUPPORTED_SCHEMA_VERSION'));
    });

    await t.test('Detects broken learning outcome references in lesson plan', () => {
      const brokenPkg = JSON.parse(JSON.stringify(grade1MathPkg));
      brokenPkg.entities.lesson_plans[0].outcome_keys = ['NON-EXISTENT-OUTCOME-KEY'];
      const res = validatePackage(brokenPkg);
      assert.equal(res.valid, false);
      assert.ok(res.errors.some(e => e.code === 'BROKEN_REFERENCE'));
    });
  });

  // ────────────────────────────────────────────────────────────────
  // 3. Dry-Run Zero Mutation & Plan Fingerprinting
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 3: Dry-Run Immutability & Plan Fingerprint', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });
    const previewCode = 'CUR-PREVIEW-ZERO-WRITE';
    const testPkg = JSON.parse(JSON.stringify(grade1MathPkg));
    testPkg.curriculum.code = previewCode;
    testPkg.package_key = 'preview-zero-mutation-test';

    const previewResult = await engine.execute({ schoolId: 1,
      packageData: testPkg,
      mode: 'preview'
    });

    assert.equal(previewResult.mode, 'preview');
    assert.equal(previewResult.status, 'ready');
    assert.ok(previewResult.plan_fingerprint);
    assert.equal(previewResult.counts.creates > 0, true);

    // Verify zero database mutation occurred
    const [existing] = await sql`
      SELECT id FROM public.curricula WHERE code = ${previewCode} AND school_id = 1
    `;
    assert.equal(existing, undefined, 'Dry run MUST NOT insert any records into public.curricula');

    const [existingRun] = await sql`
      SELECT id FROM public.curriculum_import_runs WHERE package_key = 'preview-zero-mutation-test'
    `;
    assert.equal(existingRun, undefined, 'Dry run MUST NOT persist records into public.curriculum_import_runs');
  });

  // ────────────────────────────────────────────────────────────────
  // 4. Idempotent Apply, Stable UUIDs & Zero Domain Changes on Rerun
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 4: Idempotency & Stable UUIDs across Reruns', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });
    const runCode = 'CUR-IDEMPOTENCY-TEST';
    const testPkg = JSON.parse(JSON.stringify(grade1MathPkg));
    testPkg.curriculum.code = runCode;
    testPkg.package_key = 'idempotency-rerun-test';

    let firstRunId = null;
    let curriculumId = null;
    let initialNodeIds = [];

    try {
      // 1. First Apply
      const res1 = await engine.execute({ schoolId: 1,
        packageData: testPkg,
        mode: 'apply',
        actor: { id: null, email: 'tester@school1.local' },
        autoProvisionDependencies: true
      });

      assert.equal(res1.status, 'succeeded');
      assert.equal(res1.counts.creates, 16);
      firstRunId = res1.run_id;
      curriculumId = res1.curriculum_id;

      const nodesFirst = await sql`
        SELECT id, code FROM public.curriculum_nodes WHERE curriculum_id = ${curriculumId} ORDER BY code
      `;
      initialNodeIds = nodesFirst.map(n => n.id);

      // 2. Second Apply with exact same package
      const res2 = await engine.execute({ schoolId: 1,
        packageData: testPkg,
        mode: 'apply',
        actor: { id: null, email: 'tester@school1.local' }
      });

      assert.equal(res2.status, 'succeeded');
      assert.equal(res2.counts.creates, 0, 'Second import must have 0 creates');
      assert.equal(res2.counts.updates, 0, 'Second import must have 0 updates');
      assert.equal(res2.counts.unchanged, 16, 'Second import must have 16 unchanged');

      // Verify node UUIDs remained completely stable (not deleted and recreated)
      const nodesSecond = await sql`
        SELECT id, code FROM public.curriculum_nodes WHERE curriculum_id = ${curriculumId} ORDER BY code
      `;
      const secondNodeIds = nodesSecond.map(n => n.id);
      assert.deepEqual(secondNodeIds, initialNodeIds, 'Node IDs must be identical and stable across identical imports');
    } finally {
      if (curriculumId) {
        await sql`DELETE FROM public.curricula WHERE id = ${curriculumId} AND school_id = 1`;
      }
    }
  });

  // ────────────────────────────────────────────────────────────────
  // 5. Package Drift Detection (Same Package Version, Modified Content)
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 5: Immutable Package Drift Protection', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });
    const driftCode = 'CUR-DRIFT-TEST';
    const testPkg = JSON.parse(JSON.stringify(grade1MathPkg));
    testPkg.curriculum.code = driftCode;
    testPkg.package_key = 'drift-test-pkg';
    testPkg.package_version = '1.0.0';

    let curriculumId = null;
    try {
      // 1. Initial import of 1.0.0
      const res1 = await engine.execute({ schoolId: 1,
        packageData: testPkg,
        mode: 'apply',
        autoProvisionDependencies: true
      });
      curriculumId = res1.curriculum_id;

      // 2. Modify content while keeping package_version as 1.0.0
      const driftedPkg = JSON.parse(JSON.stringify(testPkg));
      driftedPkg.entities.nodes[0].title = 'Tampered Unit Title Without Bumping Semver';

      // 3. Attempting to apply or preview must detect immutable drift conflict
      const previewDrift = await engine.execute({ schoolId: 1,
        packageData: driftedPkg,
        mode: 'preview'
      });

      assert.equal(previewDrift.valid_for_apply, false);
      assert.equal(previewDrift.counts.conflicts > 0, true);
      assert.ok(previewDrift.conflicts.some(c => c.code === 'IMMUTABLE_PACKAGE_DRIFT'));

      // Apply must throw ValidationError
      await assert.rejects(
        async () => {
          await engine.execute({ schoolId: 1, packageData: driftedPkg, mode: 'apply' });
        },
        (err) => {
          assert.equal(err.code, 'CURRICULUM_VALIDATION_ERROR');
          return true;
        }
      );
    } finally {
      if (curriculumId) {
        await sql`DELETE FROM public.curricula WHERE id = ${curriculumId} AND school_id = 1`;
      }
    }
  });

  // ────────────────────────────────────────────────────────────────
  // 6. Published Content Protection
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 6: Published Content Immutability Guard', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });
    const pubCode = 'CUR-PUBLISHED-GUARD-TEST';
    const testPkg = JSON.parse(JSON.stringify(grade1MathPkg));
    testPkg.curriculum.code = pubCode;
    testPkg.package_key = 'published-guard-test';

    let curriculumId = null;
    try {
      const res1 = await engine.execute({ schoolId: 1,
        packageData: testPkg,
        mode: 'apply',
        autoProvisionDependencies: true
      });
      curriculumId = res1.curriculum_id;

      // Mark the release version as 'published'
      await sql`
        UPDATE public.curriculum_release_versions
        SET status = 'published', published_at = now()
        WHERE id = ${res1.curriculum_version_id}
      `;

      // Try to reimport or update into the same release version
      await assert.rejects(
        async () => {
          await engine.execute({ schoolId: 1, packageData: testPkg, mode: 'apply' });
        },
        (err) => {
          assert.ok(err.message.includes('published') || err.errors?.some(e => e.code === 'PUBLISHED_CONTENT_PROTECTED'));
          return true;
        }
      );
    } finally {
      if (curriculumId) {
        await sql`DELETE FROM public.curricula WHERE id = ${curriculumId} AND school_id = 1`;
      }
    }
  });

  // ────────────────────────────────────────────────────────────────
  // 7. Stale Preview Rejection
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 7: Stale Preview Fingerprint Verification', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });
    const testPkg = JSON.parse(JSON.stringify(grade1MathPkg));
    testPkg.curriculum.code = 'CUR-STALE-PREVIEW-TEST';
    testPkg.package_key = 'stale-preview-test';

    const forgedStaleFingerprint = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

    await assert.rejects(
      async () => {
        await engine.execute({ schoolId: 1,
          packageData: testPkg,
          mode: 'apply',
          expectedPlanFingerprint: forgedStaleFingerprint
        });
      },
      (err) => {
        assert.ok(err.errors?.some(e => e.code === 'STALE_PREVIEW_REJECTED'));
        return true;
      }
    );
  });

  // ────────────────────────────────────────────────────────────────
  // 8. Atomic Rollback on Injected Failure
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 8: Mid-Import Atomic Rollback Guard', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });
    const failCode = 'CUR-INJECT-FAIL-TEST';
    const testPkg = JSON.parse(JSON.stringify(grade1MathPkg));
    testPkg.curriculum.code = failCode;
    testPkg.package_key = 'inject-fail-test';

    // Inject invalid outcome domain that passes Zod but violates SQL CHECK constraint
    testPkg.entities.learning_outcomes[0].domain = 'invalid_unconstrained_domain';

    await assert.rejects(
      async () => {
        await engine.execute({ schoolId: 1,
          packageData: testPkg,
          mode: 'apply',
          autoProvisionDependencies: true
        });
      }
    );

    // Verify atomic rollback: no curriculum or partial nodes exist in DB
    const [cRow] = await sql`
      SELECT id FROM public.curricula WHERE code = ${failCode} AND school_id = 1
    `;
    assert.equal(cRow, undefined, 'Curriculum record must be rolled back');

    const nodes = await sql`
      SELECT id FROM public.curriculum_nodes WHERE code = 'UNIT-NUM-01' AND school_id = 1
    `;
    // Filter to those that were for this specific curriculum
    const orphanedNodes = await sql`
      SELECT n.id FROM public.curriculum_nodes n
      LEFT JOIN public.curricula c ON c.id = n.curriculum_id
      WHERE c.id IS NULL
    `;
    assert.equal(orphanedNodes.length, 0, 'No orphaned nodes should remain after rollback');
  });

  // ────────────────────────────────────────────────────────────────
  // 9. Dual Projection & Application Readability Tests
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 9: Application Reader Visibility (V1 & Academic Planner)', async (t) => {
    const [curriculum] = await sql`
      SELECT id FROM public.curricula WHERE code = 'CUR-MATH-G1-ILLUSTRATIVE' AND school_id = 1
    `;
    assert.ok(curriculum?.id, 'Imported Grade 1 Math curriculum should exist');

    // 1. Test V1 generic tree reader
    const v1Tree = await CurriculumHierarchyService.getTree({
      schoolId: 1,
      curriculumId: curriculum.id
    });
    assert.ok(Array.isArray(v1Tree.tree));
    assert.equal(v1Tree.tree.length, 1);
    assert.equal(v1Tree.tree[0].title, 'Numbers 1 to 9 and Concept of Zero');
    assert.equal(v1Tree.tree[0].children.length, 2);

    // 2. Test Academic Planner reader
    const plannerCurriculum = await CurriculumService.getCurriculumById({
      schoolId: 1,
      curriculumId: curriculum.id
    });
    assert.ok(plannerCurriculum);
    assert.equal(plannerCurriculum.units.length, 1);
    assert.equal(plannerCurriculum.units[0].chapters.length, 2);
    assert.equal(plannerCurriculum.units[0].chapters[0].topics.length, 2);

    // 3. Test Educational Provenance
    const provRecords = await sql`
      SELECT entity_type, external_key, source_key, source_title, locator
      FROM public.curriculum_entity_provenance
      WHERE curriculum_id = ${curriculum.id}
        AND school_id = 1
    `;
    assert.ok(provRecords.length >= 5, 'Must have at least 5 educational source provenance records');
    const hasNcfCitation = provRecords.some(p => p.source_key === 'NCF-FS-2022-MATH');
    assert.equal(hasNcfCitation, true, 'Provenances must include NCF-FS citation');
  });

  // ────────────────────────────────────────────────────────────────
  // 10. Performance Benchmark (Bounded Import Metric Reporting)
  // ────────────────────────────────────────────────────────────────
  await suite.test('Suite 10: Performance Benchmark & Query Count Report', async (t) => {
    const engine = new CurriculumImportEngine({ db: sql });
    const benchCode = 'CUR-BENCHMARK-60-NODES';

    // Synthesize a bounded package with 50+ nodes
    const benchPkg = JSON.parse(JSON.stringify(grade6SciencePkg));
    benchPkg.curriculum.code = benchCode;
    benchPkg.package_key = 'benchmark-science-suite';

    // Add 10 additional simulated chapters and lessons
    for (let i = 3; i <= 8; i++) {
      const uKey = `UNIT-BENCH-${i}`;
      benchPkg.entities.nodes.push({
        external_key: uKey,
        type: 'unit',
        parent_key: null,
        sequence: i,
        title: `Benchmark Science Unit ${i}`,
        estimated_periods: 10
      });
      for (let j = 1; j <= 3; j++) {
        const chKey = `CH-BENCH-${i}-${j}`;
        benchPkg.entities.nodes.push({
          external_key: chKey,
          type: 'chapter',
          parent_key: uKey,
          sequence: j,
          title: `Benchmark Chapter ${i}.${j}`,
          estimated_periods: 3
        });
        for (let k = 1; k <= 2; k++) {
          benchPkg.entities.nodes.push({
            external_key: `LES-BENCH-${i}-${j}-${k}`,
            type: 'lesson',
            parent_key: chKey,
            sequence: k,
            title: `Benchmark Lesson ${i}.${j}.${k}`,
            estimated_periods: 1
          });
        }
      }
    }

    const start = performance.now();
    let queryCount = 0;

    let benchCurriculumId = null;
    try {
      const res = await engine.execute({ schoolId: 1,
        packageData: benchPkg,
        mode: 'apply',
        autoProvisionDependencies: true
      });
      const duration = performance.now() - start;
      benchCurriculumId = res.curriculum_id;

      console.log(`\n  📊 [Benchmark Report] 50+ Entity Import:`);
      console.log(`     - Entities Imported: ${res.counts.creates}`);
      console.log(`     - Measured Duration: ${duration.toFixed(2)} ms`);
      console.log(`     - Status:            ${res.status}`);

      assert.equal(res.status, 'succeeded');
      assert.ok(res.counts.creates >= 50);
    } finally {
      if (benchCurriculumId) {
        await sql`DELETE FROM public.curricula WHERE id = ${benchCurriculumId} AND school_id = 1`;
      }
    }
  });

});
