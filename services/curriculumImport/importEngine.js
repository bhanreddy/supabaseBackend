import { validatePackage, ValidationError } from './validator.js';
import { ReferenceResolver } from './referenceResolver.js';
import { DiffPlanner, computePackageChecksum, computeDeterministicHash } from './diffPlanner.js';

export class CurriculumImportEngine {
  /**
   * @param {object} dependencies
   * @param {import('postgres').Sql} [dependencies.db]
   */
  constructor({ db } = {}) {
    if(!db)throw new Error('Curriculum import requires an explicit database dependency');
    this.db = db;
  }

  /**
   * Main entry point for executing either dry-run preview or atomic apply.
   */
  async execute({
    packageData,
    schoolId, // Mandatory trusted context from authenticated HTTP session or explicit CLI argument
    mode = 'preview', // 'preview' | 'apply'
    actor = null, // { id: UUID, email: string }
    idempotencyKey = null,
    expectedPlanFingerprint = null,
    autoProvisionDependencies = false
  }) {
    const startTime = new Date();

    // 1. Mandatory Single-Tenant Guard at Engine Entry
    if (!Number.isSafeInteger(schoolId) || schoolId <= 0 || !packageData || packageData.school_id !== schoolId) {
      throw new ValidationError(`Package must match the authoritative School ${schoolId}.`, [{
        code: 'TENANT_VIOLATION',
        entity_type: 'package',
        field_path: 'school_id',
        explanation: `Received school_id '${packageData?.school_id}', expected literal ${schoolId}.`,
        guidance: `Set package school_id to numeric ${schoolId}.`
      }]);
    }

    // 2. Pure In-Memory Package Validation
    const validationResult = validatePackage(packageData, { schoolId });
    if (!validationResult.valid) {
      throw new ValidationError('Research package validation failed with structural or semantic errors.', validationResult.errors);
    }

    // 3. Resolve Domain References (Classes, Subjects, Academic Years for the authenticated school)
    const resolver = new ReferenceResolver(this.db, { autoProvisionDependencies: mode === 'apply' && autoProvisionDependencies, schoolId });
    const { resolved, errors: resolutionErrors } = await resolver.resolveAll(packageData);
    if (resolutionErrors.length > 0) {
      throw new ValidationError('Domain reference resolution failed for the authenticated school.', resolutionErrors);
    }

    // 4. Plan Diff (3-Way Comparison & Deterministic Fingerprinting)
    const planner = new DiffPlanner(this.db);
    const plan = await planner.planDiff(packageData, resolved);

    // If dry-run requested, return plan directly (0 persistent DB writes)
    if (mode === 'preview') {
      return {
        run_id: null,
        mode: 'preview',
        status: plan.valid_for_apply ? 'ready' : 'conflicts_detected',
        package_key: packageData.package_key,
        package_version: packageData.package_version,
        package_checksum: plan.package_checksum,
        plan_fingerprint: plan.plan_fingerprint,
        target_school_id: schoolId,
        curriculum: plan.curriculum,
        release_version: plan.release_version,
        counts: plan.counts,
        entity_diffs: plan.entity_diffs,
        conflicts: plan.conflicts,
        valid_for_apply: plan.valid_for_apply,
        duration_ms: Date.now() - startTime.getTime()
      };
    }

    // 5. Apply Mode Pre-conditions
    if (!plan.valid_for_apply) {
      throw new ValidationError('Cannot apply package with unresolved conflicts or immutability violations.', plan.conflicts);
    }

    // Guard Stale Preview (if client provided an expected plan fingerprint)
    if (expectedPlanFingerprint && expectedPlanFingerprint !== plan.plan_fingerprint) {
      throw new ValidationError('Stale preview detected: the curriculum state changed after your preview was generated.', [{
        code: 'STALE_PREVIEW_REJECTED',
        entity_type: 'plan',
        explanation: `Expected plan fingerprint '${expectedPlanFingerprint}', but current calculation is '${plan.plan_fingerprint}'.`,
        guidance: 'Generate a fresh preview before applying changes.'
      }]);
    }

    // 6. Atomic PostgreSQL Transaction
    return this.db.begin(async (tx) => {
      // Set transactional safety parameters
      await tx`SET lock_timeout = '10s'`;
      await tx`SET statement_timeout = '2min'`;

      // Advisory lock on curriculum code for the authenticated school to serialize concurrent imports
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`curr_import_${schoolId}_${packageData.curriculum.code}`}))`;

      // Idempotency replay check under lock
      if (idempotencyKey) {
        const [existingRun] = await tx`
          SELECT id, status, package_checksum, counts, summary
          FROM public.curriculum_import_runs
          WHERE school_id = ${schoolId}
            AND idempotency_key = ${idempotencyKey}
        `;
        if (existingRun) {
          if (existingRun.package_checksum !== plan.package_checksum) {
            throw new ValidationError('Idempotency key reuse with differing package content.', [{
              code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
              explanation: `Idempotency key '${idempotencyKey}' was already used for a different package checksum.`,
              guidance: 'Generate a unique idempotency key for new payloads.'
            }]);
          }
          // Idempotent replay: return cached run summary
          return {
            run_id: existingRun.id,
            mode: 'apply',
            status: existingRun.status,
            idempotent_replay: true,
            package_key: packageData.package_key,
            package_version: packageData.package_version,
            package_checksum: existingRun.package_checksum,
            counts: existingRun.counts,
            summary: existingRun.summary,
            duration_ms: Date.now() - startTime.getTime()
          };
        }
      }

      // Recheck the preview under the tenant/curriculum lock. Concurrent imports
      // must fail rather than applying a diff computed against stale mappings.
      const freshResolution = await new ReferenceResolver(tx,{schoolId,autoProvisionDependencies:false}).resolveAll(packageData);
      if (freshResolution.errors.length) throw new ValidationError('References changed after preview.',freshResolution.errors);
      const freshPlan = await new DiffPlanner(tx).planDiff(packageData,freshResolution.resolved);
      if (!freshPlan.valid_for_apply || freshPlan.plan_fingerprint !== plan.plan_fingerprint) {
        throw new ValidationError('Curriculum changed after preview; generate a fresh preview.',[{code:'STALE_PREVIEW_REJECTED',field_path:'plan_fingerprint'}]);
      }

      // a. Insert or Update Root Curriculum under the authenticated school
      let curriculumId;
      if (resolved.curriculum?.id) {
        curriculumId = resolved.curriculum.id;
        await tx`
          UPDATE public.curricula
          SET name = ${packageData.curriculum.name},
              description = ${packageData.curriculum.description || null},
              academic_year = ${resolved.academicYear?.code || packageData.curriculum.academic_year},
              academic_year_id = ${resolved.academicYear?.id || null},
              class_id = ${resolved.class?.id || null},
              subject_id = ${resolved.subject?.id || null},
              board_or_framework = ${packageData.curriculum.board_or_framework},
              default_language = ${packageData.curriculum.default_language || 'en'},
              updated_at = now()
          WHERE id = ${curriculumId} AND school_id = ${schoolId}
        `;
      } else {
        const [nextVerRow] = await tx`
          SELECT COALESCE(MAX(version), 0) + 1 AS next_ver
          FROM public.curricula
          WHERE school_id = ${schoolId}
            AND academic_year_id IS NOT DISTINCT FROM ${resolved.academicYear?.id || null}
            AND class_id IS NOT DISTINCT FROM ${resolved.class?.id || null}
            AND subject_id IS NOT DISTINCT FROM ${resolved.subject?.id || null}
            AND deleted_at IS NULL
        `;
        const currVersion = Number(nextVerRow?.next_ver || 1);

        const [insertedCurriculum] = await tx`
          INSERT INTO public.curricula (
            school_id, name, code, academic_year, academic_year_id,
            class_id, subject_id, description, status, version,
            board_or_framework, default_language, created_by, updated_by
          ) VALUES (
            ${schoolId}, ${packageData.curriculum.name}, ${packageData.curriculum.code},
            ${resolved.academicYear?.code || packageData.curriculum.academic_year},
            ${resolved.academicYear?.id || null}, ${resolved.class?.id || null}, ${resolved.subject?.id || null},
            ${packageData.curriculum.description || null}, 'draft', ${currVersion},
            ${packageData.curriculum.board_or_framework}, ${packageData.curriculum.default_language || 'en'},
            ${actor?.id || null}, ${actor?.id || null}
          )
          RETURNING id
        `;
        curriculumId = insertedCurriculum.id;
      }

      // b. Insert or Update Curriculum Release Version
      const targetVersionStr = packageData.curriculum.intended_release_version || '1.0.0';
      let versionId;
      const [existingVersion] = await tx`
        SELECT id, status FROM public.curriculum_release_versions
        WHERE curriculum_id = ${curriculumId}
          AND version_number = ${targetVersionStr}
          AND deleted_at IS NULL
      `;

      if (existingVersion) {
        if (existingVersion.status === 'published') {
          throw new ValidationError(`Version ${targetVersionStr} is already published and cannot be overwritten.`);
        }
        versionId = existingVersion.id;
        await tx`
          UPDATE public.curriculum_release_versions
          SET changelog = ${`Imported package ${packageData.package_key}@${packageData.package_version}`},
              checksum = ${plan.package_checksum},
              updated_by = ${actor?.id || null},
              updated_at = now()
          WHERE id = ${versionId}
        `;
      } else {
        const [insertedVersion] = await tx`
          INSERT INTO public.curriculum_release_versions (
            curriculum_id, version_number, status, changelog,
            checksum, created_by, updated_by
          ) VALUES (
            ${curriculumId}, ${targetVersionStr}, 'draft',
            ${`Imported package ${packageData.package_key}@${packageData.package_version}`},
            ${plan.package_checksum}, ${actor?.id || null}, ${actor?.id || null}
          )
          RETURNING id
        `;
        versionId = insertedVersion.id;
      }

      // Link current_version_id on curricula
      await tx`
        UPDATE public.curricula
        SET current_version_id = ${versionId}, updated_at = now()
        WHERE id = ${curriculumId} AND school_id = ${schoolId}
      `;

      // c. Create import run record in 'started' status
      const [importRun] = await tx`
        INSERT INTO public.curriculum_import_runs (
          school_id, package_key, package_version, package_checksum,
          plan_fingerprint, curriculum_id, curriculum_version_id,
          mode, status, counts, summary, actor_id, actor_email, idempotency_key
        ) VALUES (
          ${schoolId}, ${packageData.package_key}, ${packageData.package_version},
          ${plan.package_checksum}, ${plan.plan_fingerprint}, ${curriculumId}, ${versionId},
          'apply', 'started', ${tx.json(plan.counts)}, ${tx.json({ started_at: startTime })},
          ${actor?.id || null}, ${actor?.email || null}, ${idempotencyKey || null}
        )
        RETURNING id
      `;
      const runId = importRun.id;

      const actionMap = new Map();
      plan.entity_diffs.forEach(d => actionMap.set(`${d.entity_type}:${d.external_key}`, d));

      const touchMapping = async (entityType, extKey) => {
        await tx`
          UPDATE public.curriculum_import_entity_mappings
          SET import_run_id = ${runId}
          WHERE school_id = ${schoolId}
            AND curriculum_version_id = ${versionId}
            AND entity_type = ${entityType}
            AND external_key = ${extKey}
        `;
      };

      // In-memory lookup tables for resolving references between entities
      const compUuidMap = new Map(); // comp_key -> UUID
      const nodeUuidMap = new Map(); // node_key -> UUID
      const outcomeUuidMap = new Map(); // outcome_key -> UUID
      const lpUuidMap = new Map(); // lp_key -> UUID
      const assessUuidMap = new Map(); // assess_key -> UUID
      const resUuidMap = new Map(); // res_key -> UUID

      // Provenance recording helper
      const recordProvenance = async (entityType, entityId, extKey, citation) => {
        if (!citation) return;
        await tx`
          INSERT INTO public.curriculum_entity_provenance (
            school_id, curriculum_id, curriculum_version_id, entity_type,
            entity_id, external_key, source_key, source_title,
            publisher_or_author, url_or_identifier, locator,
            retrieval_date, checksum, excerpt_or_note, provenance_type
          ) VALUES (
            ${schoolId}, ${curriculumId}, ${versionId}, ${entityType},
            ${entityId}, ${extKey}, ${citation.source_key}, ${citation.source_title},
            ${citation.publisher_or_author || null}, ${citation.url_or_identifier || null},
            ${citation.locator || null}, ${citation.retrieval_date || null},
            ${citation.checksum || null}, ${citation.excerpt_or_note || null},
            ${citation.provenance_type || 'sourced'}
          )
          ON CONFLICT (curriculum_version_id, entity_type, entity_id, source_key)
          DO UPDATE SET
            source_title = EXCLUDED.source_title,
            publisher_or_author = EXCLUDED.publisher_or_author,
            url_or_identifier = EXCLUDED.url_or_identifier,
            locator = EXCLUDED.locator,
            excerpt_or_note = EXCLUDED.excerpt_or_note,
            provenance_type = EXCLUDED.provenance_type
        `;
      };

      // Entity mapping recording helper
      const recordMapping = async (entityType, extKey, entityId, item) => {
        const cHash = computeDeterministicHash(item);
        await tx`
          INSERT INTO public.curriculum_import_entity_mappings (
            school_id, import_run_id, package_key, package_version,
            curriculum_id, curriculum_version_id, entity_type, external_key,
            entity_id, content_hash
          ) VALUES (
            ${schoolId}, ${runId}, ${packageData.package_key}, ${packageData.package_version},
            ${curriculumId}, ${versionId}, ${entityType}, ${extKey},
            ${entityId}, ${cHash}
          )
          ON CONFLICT (school_id, curriculum_version_id, entity_type, external_key)
          DO UPDATE SET
            import_run_id = EXCLUDED.import_run_id,
            package_version = EXCLUDED.package_version,
            entity_id = EXCLUDED.entity_id,
            content_hash = EXCLUDED.content_hash
        `;
      };

      const entities = packageData.entities || {};

      // ────────────────────────────────────────────────────────────────
      // d. Apply Competencies
      // ────────────────────────────────────────────────────────────────
      for (const comp of (entities.competencies || [])) {
        const diff = actionMap.get(`competency:${comp.external_key}`);
        let compId = diff?.entity_id;

        if (diff?.action === 'unchanged' && compId) {
          compUuidMap.set(comp.external_key, compId);
          await touchMapping('competency', comp.external_key);
          continue;
        }

        if (diff?.action === 'update' && compId) {
          await tx`
            UPDATE public.competencies
            SET name = ${comp.name}, category = ${comp.category}, description = ${comp.description || null},
                status = ${comp.status || 'active'}, updated_at = now()
            WHERE id = ${compId} AND school_id = ${schoolId}
          `;
        } else {
          const [cRow] = await tx`
            INSERT INTO public.competencies (
              school_id, code, name, category, description, status,
              created_by, updated_by
            ) VALUES (
              ${schoolId}, ${comp.code}, ${comp.name}, ${comp.category},
              ${comp.description || null}, ${comp.status || 'active'},
              ${actor?.id || null}, ${actor?.id || null}
            )
            ON CONFLICT (code, school_id)
            DO UPDATE SET
              name = EXCLUDED.name,
              category = EXCLUDED.category,
              description = EXCLUDED.description,
              status = EXCLUDED.status,
              updated_at = now()
            RETURNING id
          `;
          compId = cRow.id;
        }

        compUuidMap.set(comp.external_key, compId);
        await recordMapping('competency', comp.external_key, compId, comp);
        await recordProvenance('competency', compId, comp.external_key, comp.source_citation);
      }

      // ────────────────────────────────────────────────────────────────
      // e. Apply Nodes (Topological Order: Units -> Chapters -> Lessons)
      // ────────────────────────────────────────────────────────────────
      const nodes = entities.nodes || [];
      const units = nodes.filter(n => n.type === 'unit');
      const chapters = nodes.filter(n => n.type === 'chapter');
      const lessons = nodes.filter(n => n.type === 'lesson');

      const applyNode = async (n) => {
        const diff = actionMap.get(`node:${n.external_key}`);
        const parentUuid = n.parent_key ? nodeUuidMap.get(n.parent_key) || null : null;
        let nodeId = diff?.entity_id;

        if (diff?.action === 'unchanged' && nodeId) {
          nodeUuidMap.set(n.external_key, nodeId);
          await touchMapping('node', n.external_key);
          return;
        }

        if (diff?.action === 'update' && nodeId) {
          await tx`
            UPDATE public.curriculum_nodes
            SET parent_id = ${parentUuid}, title = ${n.title}, description = ${n.description || null},
                sequence = ${Number(n.sequence || 1)}, metadata = ${tx.json(n.metadata || {})}, updated_at = now()
            WHERE id = ${nodeId}
          `;
          if (n.type === 'unit') {
            await tx`
              UPDATE public.curriculum_units
              SET title = ${n.title}, sequence = ${Number(n.sequence || 1)}, estimated_periods = ${Number(n.estimated_periods || 1)}, updated_at = now()
              WHERE id = ${nodeId}
            `;
          } else if (n.type === 'chapter') {
            await tx`
              UPDATE public.curriculum_chapters
              SET unit_id = ${parentUuid}, title = ${n.title}, sequence = ${Number(n.sequence || 1)}, estimated_periods = ${Number(n.estimated_periods || 1)}, updated_at = now()
              WHERE id = ${nodeId}
            `;
          } else if (n.type === 'lesson') {
            await tx`
              UPDATE public.curriculum_topics
              SET chapter_id = ${parentUuid}, title = ${n.title}, sequence = ${Number(n.sequence || 1)}, estimated_periods = ${Number(n.estimated_periods || 1)}, updated_at = now()
              WHERE id = ${nodeId}
            `;
          }
        } else {
          // create
          const [nodeRow] = await tx`
            INSERT INTO public.curriculum_nodes (
              curriculum_id, curriculum_version_id, type, parent_id,
              code, title, description, sequence, metadata, status,
              version, school_id, created_by, updated_by
            ) VALUES (
              ${curriculumId}, ${versionId}, ${n.type}, ${parentUuid},
              ${n.external_key}, ${n.title}, ${n.description || null},
              ${Number(n.sequence || 1)}, ${tx.json(n.metadata || {})}, 'draft',
              1, ${schoolId}, ${actor?.id || null}, ${actor?.id || null}
            )
            RETURNING id
          `;
          nodeId = nodeRow.id;

          if (n.type === 'unit') {
            await tx`
              INSERT INTO public.curriculum_units (
                id, curriculum_id, school_id, title, sequence, estimated_periods
              ) VALUES (
                ${nodeId}, ${curriculumId}, ${schoolId}, ${n.title},
                ${Number(n.sequence || 1)}, ${Number(n.estimated_periods || 1)}
              )
              ON CONFLICT (id) DO UPDATE SET
                title = EXCLUDED.title, sequence = EXCLUDED.sequence, estimated_periods = EXCLUDED.estimated_periods, updated_at = now()
            `;
          } else if (n.type === 'chapter') {
            await tx`
              INSERT INTO public.curriculum_chapters (
                id, curriculum_id, unit_id, school_id, title, sequence, estimated_periods
              ) VALUES (
                ${nodeId}, ${curriculumId}, ${parentUuid}, ${schoolId}, ${n.title},
                ${Number(n.sequence || 1)}, ${Number(n.estimated_periods || 1)}
              )
              ON CONFLICT (id) DO UPDATE SET
                unit_id = EXCLUDED.unit_id, title = EXCLUDED.title, sequence = EXCLUDED.sequence, estimated_periods = EXCLUDED.estimated_periods, updated_at = now()
            `;
          } else if (n.type === 'lesson') {
            await tx`
              INSERT INTO public.curriculum_topics (
                id, chapter_id, school_id, title, sequence, estimated_periods, is_optional
              ) VALUES (
                ${nodeId}, ${parentUuid}, ${schoolId}, ${n.title},
                ${Number(n.sequence || 1)}, ${Number(n.estimated_periods || 1)}, false
              )
              ON CONFLICT (id) DO UPDATE SET
                chapter_id = EXCLUDED.chapter_id, title = EXCLUDED.title, sequence = EXCLUDED.sequence, estimated_periods = EXCLUDED.estimated_periods, updated_at = now()
            `;
          }
        }

        nodeUuidMap.set(n.external_key, nodeId);
        await recordMapping('node', n.external_key, nodeId, n);
        await recordProvenance('node', nodeId, n.external_key, n.source_citation);
      };

      for (const u of units) await applyNode(u);
      for (const ch of chapters) await applyNode(ch);
      for (const les of lessons) await applyNode(les);

      // ────────────────────────────────────────────────────────────────
      // f. Apply Learning Outcomes
      // ────────────────────────────────────────────────────────────────
      for (const lo of (entities.learning_outcomes || [])) {
        const diff = actionMap.get(`outcome:${lo.external_key}`);
        let loId = diff?.entity_id;
        const targetNodeId = nodeUuidMap.get(lo.node_key);
        const compId = lo.competency_key ? compUuidMap.get(lo.competency_key) || null : null;

        if (diff?.action === 'unchanged' && loId) {
          outcomeUuidMap.set(lo.external_key, loId);
          await touchMapping('outcome', lo.external_key);
          continue;
        }

        if (diff?.action === 'update' && loId) {
          await tx`
            UPDATE public.learning_outcomes
            SET node_id = ${targetNodeId}, competency_id = ${compId}, statement = ${lo.statement},
                domain = ${lo.domain || 'knowledge'}, bloom_level = ${lo.bloom_level || null},
                expected_mastery_percentage = ${Number(lo.expected_mastery_percentage || 80.0)},
                measurable = ${Boolean(lo.measurable ?? true)}, sequence = ${Number(lo.sequence || 1)},
                updated_at = now()
            WHERE id = ${loId}
          `;
        } else {
          const [loRow] = await tx`
            INSERT INTO public.learning_outcomes (
              school_id, curriculum_id, curriculum_version_id, node_id,
              code, statement, domain, competency_id, bloom_level,
              expected_mastery_percentage, measurable, sequence, status,
              version, created_by, updated_by
            ) VALUES (
              ${schoolId}, ${curriculumId}, ${versionId}, ${targetNodeId},
              ${lo.code}, ${lo.statement}, ${lo.domain || 'knowledge'}, ${compId},
              ${lo.bloom_level || null}, ${Number(lo.expected_mastery_percentage || 80.0)},
              ${Boolean(lo.measurable ?? true)}, ${Number(lo.sequence || 1)}, 'draft',
              1, ${actor?.id || null}, ${actor?.id || null}
            )
            ON CONFLICT (curriculum_version_id, code)
            DO UPDATE SET
              statement = EXCLUDED.statement,
              domain = EXCLUDED.domain,
              competency_id = EXCLUDED.competency_id,
              bloom_level = EXCLUDED.bloom_level,
              expected_mastery_percentage = EXCLUDED.expected_mastery_percentage,
              measurable = EXCLUDED.measurable,
              sequence = EXCLUDED.sequence,
              updated_at = now()
            RETURNING id
          `;
          loId = loRow.id;
        }

        outcomeUuidMap.set(lo.external_key, loId);

        // Link in node_outcome_mappings
        if (targetNodeId) {
          await tx`
            INSERT INTO public.node_outcome_mappings (node_id, outcome_id)
            VALUES (${targetNodeId}, ${loId})
            ON CONFLICT (node_id, outcome_id) DO NOTHING
          `;
        }

        await recordMapping('outcome', lo.external_key, loId, lo);
        await recordProvenance('outcome', loId, lo.external_key, lo.source_citation);
      }

      // ────────────────────────────────────────────────────────────────
      // g. Apply Lesson Plans
      // ────────────────────────────────────────────────────────────────
      for (const lp of (entities.lesson_plans || [])) {
        const diff = actionMap.get(`lesson_plan:${lp.external_key}`);
        let lpId = diff?.entity_id;
        const targetLessonId = nodeUuidMap.get(lp.lesson_key);
        const mappedOutcomeIds = (lp.outcome_keys || [])
          .map(k => outcomeUuidMap.get(k))
          .filter(Boolean);

        if (diff?.action === 'unchanged' && lpId) {
          lpUuidMap.set(lp.external_key, lpId);
          await touchMapping('lesson_plan', lp.external_key);
          continue;
        }

        if (diff?.action === 'update' && lpId) {
          await tx`
            UPDATE public.curriculum_lesson_plans
            SET lesson_id = ${targetLessonId}, title = ${lp.title}, duration_minutes = ${Number(lp.duration_minutes || 45)},
                teaching_mode = ${lp.teaching_mode || 'classroom'}, objectives = ${mappedOutcomeIds},
                activities = ${tx.json(lp.activities || [])},
                introduction = ${lp.introduction ? tx.json(lp.introduction) : null},
                guided_practice = ${lp.guided_practice ? tx.json(lp.guided_practice) : null},
                independent_practice = ${lp.independent_practice ? tx.json(lp.independent_practice) : null},
                differentiation = ${lp.differentiation ? tx.json(lp.differentiation) : null},
                teacher_notes = ${lp.teacher_notes || null}, updated_at = now()
            WHERE id = ${lpId}
          `;
        } else {
          const [lpRow] = await tx`
            INSERT INTO public.curriculum_lesson_plans (
              school_id, curriculum_id, curriculum_version_id, lesson_id,
              title, duration_minutes, teaching_mode, objectives,
              activities, introduction, guided_practice, independent_practice,
              differentiation, teacher_notes, status, version,
              created_by, updated_by
            ) VALUES (
              ${schoolId}, ${curriculumId}, ${versionId}, ${targetLessonId},
              ${lp.title}, ${Number(lp.duration_minutes || 45)}, ${lp.teaching_mode || 'classroom'},
              ${mappedOutcomeIds}, ${tx.json(lp.activities || [])},
              ${lp.introduction ? tx.json(lp.introduction) : null},
              ${lp.guided_practice ? tx.json(lp.guided_practice) : null},
              ${lp.independent_practice ? tx.json(lp.independent_practice) : null},
              ${lp.differentiation ? tx.json(lp.differentiation) : null},
              ${lp.teacher_notes || null}, 'draft', 1,
              ${actor?.id || null}, ${actor?.id || null}
            )
            RETURNING id
          `;
          lpId = lpRow.id;
        }

        lpUuidMap.set(lp.external_key, lpId);
        await recordMapping('lesson_plan', lp.external_key, lpId, lp);
        await recordProvenance('lesson_plan', lpId, lp.external_key, lp.source_citation);
      }

      // ────────────────────────────────────────────────────────────────
      // h. Apply Assessments & Questions
      // ────────────────────────────────────────────────────────────────
      for (const a of (entities.assessments || [])) {
        const diff = actionMap.get(`assessment:${a.external_key}`);
        let assessmentId = diff?.entity_id;
        const targetNodeId = nodeUuidMap.get(a.node_key);
        const mappedOutcomeIds = (a.outcome_keys || [])
          .map(k => outcomeUuidMap.get(k))
          .filter(Boolean);

        if (diff?.action === 'unchanged' && assessmentId) {
          assessUuidMap.set(a.external_key, assessmentId);
          await touchMapping('assessment', a.external_key);
          continue;
        }

        if (diff?.action === 'update' && assessmentId) {
          await tx`
            UPDATE public.curriculum_v1_assessments
            SET node_id = ${targetNodeId}, title = ${a.title}, type = ${a.type || 'formative'},
                delivery_mode = ${a.delivery_mode || 'offline'}, total_marks = ${a.total_marks || null},
                passing_marks = ${a.passing_marks || null}, duration_minutes = ${a.duration_minutes || null},
                instructions = ${a.instructions || null}, outcomes = ${mappedOutcomeIds}, updated_at = now()
            WHERE id = ${assessmentId}
          `;
          await tx`DELETE FROM public.curriculum_assessment_questions WHERE assessment_id = ${assessmentId}`;
        } else {
          const [aRow] = await tx`
            INSERT INTO public.curriculum_v1_assessments (
              school_id, curriculum_id, curriculum_version_id, node_id,
              title, type, delivery_mode, total_marks, passing_marks,
              duration_minutes, instructions, outcomes, grading_strategy,
              status, version, created_by, updated_by
            ) VALUES (
              ${schoolId}, ${curriculumId}, ${versionId}, ${targetNodeId},
              ${a.title}, ${a.type || 'formative'}, ${a.delivery_mode || 'offline'},
              ${a.total_marks || null}, ${a.passing_marks || null},
              ${a.duration_minutes || null}, ${a.instructions || null},
              ${mappedOutcomeIds}, 'marks', 'draft', 1,
              ${actor?.id || null}, ${actor?.id || null}
            )
            RETURNING id
          `;
          assessmentId = aRow.id;
        }

        assessUuidMap.set(a.external_key, assessmentId);

        // Insert Assessment Questions
        for (const q of (a.questions || [])) {
          const qOutcomeIds = (q.outcome_keys || [])
            .map(k => outcomeUuidMap.get(k))
            .filter(Boolean);

          await tx`
            INSERT INTO public.curriculum_assessment_questions (
              assessment_id, type, question, options, correct_answer,
              marks, outcomes, difficulty, sequence
            ) VALUES (
              ${assessmentId}, ${q.type || 'short_answer'}, ${q.question},
              ${q.options ? tx.json(q.options) : null},
              ${q.correct_answer !== undefined ? tx.json(q.correct_answer) : null},
              ${Number(q.marks || 1.0)}, ${qOutcomeIds}, ${q.difficulty || 'medium'},
              ${Number(q.sequence || 1)}
            )
          `;
        }

        await recordMapping('assessment', a.external_key, assessmentId, a);
        await recordProvenance('assessment', assessmentId, a.external_key, a.source_citation);
      }

      // ────────────────────────────────────────────────────────────────
      // i. Apply Learning Resources & Attachments
      // ────────────────────────────────────────────────────────────────
      for (const r of (entities.resources || [])) {
        const diff = actionMap.get(`resource:${r.external_key}`);
        let resourceId = diff?.entity_id;

        if (diff?.action === 'unchanged' && resourceId) {
          resUuidMap.set(r.external_key, resourceId);
          await touchMapping('resource', r.external_key);
          continue;
        }

        if (diff?.action === 'update' && resourceId) {
          await tx`
            UPDATE public.learning_resources
            SET title = ${r.title}, description = ${r.description || null},
                resource_type = ${r.resource_type || 'worksheet'}, storage_provider = ${r.storage_provider || 'external'},
                external_url = ${r.external_url || null}, mime_type = ${r.mime_type || null},
                size_bytes = ${r.size_bytes || null}, checksum = ${r.checksum || null}, updated_at = now()
            WHERE id = ${resourceId}
          `;
          await tx`DELETE FROM public.resource_attachments WHERE resource_id = ${resourceId}`;
        } else {
          const [rRow] = await tx`
            INSERT INTO public.learning_resources (
              school_id, curriculum_id, title, description,
              resource_type, storage_provider, external_url,
              mime_type, size_bytes, checksum, upload_status,
              version, created_by
            ) VALUES (
              ${schoolId}, ${curriculumId}, ${r.title}, ${r.description || null},
              ${r.resource_type || 'worksheet'}, ${r.storage_provider || 'external'},
              ${r.external_url || null}, ${r.mime_type || null},
              ${r.size_bytes || null}, ${r.checksum || null}, 'ready',
              1, ${actor?.id || null}
            )
            RETURNING id
          `;
          resourceId = rRow.id;
        }

        resUuidMap.set(r.external_key, resourceId);

        // Attachments
        for (const att of (r.attachments || [])) {
          let targetEntityId = null;
          if (att.entity_type === 'curriculum') targetEntityId = curriculumId;
          else if (['unit', 'chapter', 'lesson', 'node'].includes(att.entity_type)) targetEntityId = nodeUuidMap.get(att.entity_key);
          else if (att.entity_type === 'outcome') targetEntityId = outcomeUuidMap.get(att.entity_key);
          else if (att.entity_type === 'lesson_plan') targetEntityId = lpUuidMap.get(att.entity_key);
          else if (att.entity_type === 'assessment') targetEntityId = assessUuidMap.get(att.entity_key);

          if (targetEntityId) {
            await tx`
              INSERT INTO public.resource_attachments (
                resource_id, entity_type, entity_id, purpose, sequence
              ) VALUES (
                ${resourceId}, ${att.entity_type}, ${targetEntityId},
                ${att.purpose || 'student_material'}, ${Number(att.sequence || 1)}
              )
            `;
          }
        }

        await recordMapping('resource', r.external_key, resourceId, r);
        await recordProvenance('resource', resourceId, r.external_key, r.source_citation);
      }

      // j. Package-level Provenance
      for (const prov of (packageData.provenance || [])) {
        await recordProvenance('curriculum', curriculumId, packageData.curriculum.code, prov);
      }

      // k. Mark Import Run Succeeded
      const completedTime = new Date();
      await tx`
        UPDATE public.curriculum_import_runs
        SET status = 'succeeded',
            completed_at = ${completedTime},
            summary = ${tx.json({
              curriculum_id: curriculumId,
              curriculum_version_id: versionId,
              target_version: targetVersionStr,
              total_entities: plan.counts.creates + plan.counts.updates + plan.counts.unchanged,
              completed_at: completedTime
            })}
        WHERE id = ${runId}
      `;

      return {
        run_id: runId,
        mode: 'apply',
        status: 'succeeded',
        package_key: packageData.package_key,
        package_version: packageData.package_version,
        package_checksum: plan.package_checksum,
        plan_fingerprint: plan.plan_fingerprint,
        target_school_id: schoolId,
        curriculum_id: curriculumId,
        curriculum_version_id: versionId,
        curriculum: {
          id: curriculumId,
          code: packageData.curriculum.code,
          name: packageData.curriculum.name,
          status: 'draft'
        },
        release_version: {
          id: versionId,
          version_number: targetVersionStr,
          status: 'draft'
        },
        counts: plan.counts,
        duration_ms: Date.now() - startTime.getTime()
      };
    });
  }
}
