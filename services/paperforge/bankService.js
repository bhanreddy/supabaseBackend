import { createHash } from 'node:crypto';
import { z } from 'zod';
import { bankError as fail,bankFormatMarks,normalize,normalizeClass,questionFingerprint,selectBankQuestions } from './bankSelector.js';
import { checksumOf } from '../curriculum/chapterFrameworkSchema.js';
import { toRuntimeQuestion } from '../questionBank/serializers.js';
import { paperAssets,renderQuestionPaper } from '../questionBank/paperRenderer.js';
import { createPaperForgeObjectStore } from './objectStore.js';
import { classifyLanguageSection, isLanguageSubject, matchingLanguageSections, sectionLabel } from './languageSections.js';

import { sectionSchema } from './sectionSchema.js';

const sourceSchema = z.union([
  z.object({ bankId: z.uuid() }).strict(),
  z.object({ bankIds: z.array(z.uuid()).min(1).max(20).refine(ids => new Set(ids.map(id => id.toLowerCase())).size === ids.length) }).strict(),
]);
const MAX_PRINT_IMAGE_BYTES = 12 * 1024 * 1024;
const requestSchema=z.object({subject:z.string().trim().min(1).max(100),class_level:z.string().trim().min(1).max(32),exam_name:z.string().max(200).optional(),title:z.string().max(300).optional(),blueprint:z.object({source:z.literal('question_bank'),question_bank:sourceSchema,class_level:z.string().min(1).max(32),board:z.string().min(1).max(200),language:z.string().min(2).max(32),sections:z.array(sectionSchema).min(1).max(20),difficulty_mode:z.literal('MIXED').optional(),include_image_questions:z.boolean().optional(),duration_minutes:z.number().int().min(1).max(1440).optional(),selection_resolutions:z.array(z.object({groupId:z.string().max(400),reason:z.string().trim().min(10).max(2000)}).strict()).max(300).default([])}).strict()}).strict();

function catalogueBank({ format_groups: groups, ...bank }) {
  const formats = new Map();
  const sectionFormats = new Map();
  const languageSubject = isLanguageSubject(bank.subject);
  const add = (map, key, fields, group) => {
    const counts = map.get(key) || { ...fields, available: 0, with_images: 0 };
    counts.available += group.available;
    counts.with_images += group.with_images;
    map.set(key, counts);
  };
  for (const group of groups) {
    const { pedagogical_type, marks } = group;
    const fields = { pedagogical_type, marks };
    const key = `${pedagogical_type}:${marks}`;
    add(formats, key, fields, group);
    if (!languageSubject) continue;
    const classified = classifyLanguageSection({ ...group, pedagogicalType: pedagogical_type });
    for (const section_type of matchingLanguageSections(classified)) {
      add(sectionFormats, `${key}:${section_type}`, {
        ...fields, section_type, section_label: sectionLabel(section_type, bank.language),
      }, group);
    }
  }
  return { ...bank, formats: [...formats.values()], ...(sectionFormats.size ? { section_formats: [...sectionFormats.values()] } : {}) };
}

async function savedVersion(sql, schoolId, template) {
  const [paper] = await sql`SELECT * FROM public.generated_papers WHERE school_id=${schoolId}
    AND template_id=${template.id} AND template_revision=${template.revision} AND template_version=${template.version}`;
  return paper;
}

export function createPaperForgeBankService(sql,{storeFactory=()=>createPaperForgeObjectStore()}={}) {
  const scoped=schoolId=>{if(!Number.isSafeInteger(Number(schoolId))||Number(schoolId)<=0)throw fail(403,'PF_TENANT_REQUIRED','Authenticated school required');};
  async function select({ schoolId, body, template, seed, excludedSets, preview }) {
    const bp = body.blueprint;
    const bankIds = bp.question_bank.bankIds || [bp.question_bank.bankId];
    const banks = await sql`SELECT b.id,b.class_level,b.subject,b.board,b.language,b.chapter,b.package_hash
      FROM public.paperforge_school_banks a JOIN public.paperforge_banks b ON b.id=a.bank_id
      WHERE a.school_id=${schoolId} AND a.active AND b.id=ANY(${bankIds}::uuid[]) ORDER BY b.id`;
    if (banks.length !== bankIds.length) throw fail(404, 'PF_BANK_NOT_FOUND', 'One or more chapter banks are unavailable for this school. Refresh the catalogue.');
    const chapters = new Set(banks.map(b => normalize(b.chapter)));
    if (chapters.size !== banks.length || banks.some(b =>
      normalizeClass(body.class_level) !== normalizeClass(b.class_level) || normalizeClass(bp.class_level) !== normalizeClass(b.class_level)
      || normalize(body.subject) !== normalize(b.subject) || normalize(bp.board) !== normalize(b.board) || bp.language !== b.language
    ) || bp.sections.some(s => normalize(s.subject) !== normalize(body.subject) || !s.chapters.length || s.chapters.some(c => !chapters.has(normalize(c))))) {
      throw fail(422, 'PF_BANK_CONTEXT_MISMATCH', 'Choose distinct chapters from the same class, subject, board and language.');
    }
    const languageSubject = isLanguageSubject(banks[0].subject);
    if (!languageSubject && bp.sections.some(section => section.section_type)) {
      throw fail(422, 'PF_BLUEPRINT_INVALID', 'Language sections are available for English, Telugu and Hindi subjects.');
    }
    const requestedFormats = bp.sections.map(s => ({ type: s.question_type, marks: bankFormatMarks(s) }));
    const questions = template ? await sql`WITH scope AS (
        SELECT * FROM jsonb_to_recordset(${sql.json(template.eligible)}::jsonb)
          AS selected(bank_id uuid, topic_id uuid, scope_key uuid)
      )
      SELECT q.id,q.bank_id,q.external_code,q.pedagogical_type,q.marks,q.difficulty,q.bloom,q.document,q.checksum,b.chapter,scope.scope_key
      FROM public.paperforge_school_banks a JOIN public.paperforge_banks b ON b.id=a.bank_id
      JOIN public.paperforge_bank_questions q ON q.bank_id=b.id
      LEFT JOIN public.paperforge_bank_question_topics qt ON qt.question_id=q.id
      JOIN scope ON scope.bank_id=b.id AND (scope.topic_id IS NULL OR scope.topic_id=qt.topic_id)
      WHERE a.school_id=${schoolId} AND a.active AND a.class_id=${template.classId} AND a.subject_id=${template.subjectId}
        AND EXISTS(SELECT 1 FROM jsonb_to_recordset(${sql.json(requestedFormats)}::jsonb) f(type text, marks numeric)
          WHERE f.type=q.pedagogical_type AND f.marks=q.marks)
        AND (${bp.include_image_questions !== false} OR NOT COALESCE(q.document->'assets' @> '[{"role":"student"}]'::jsonb,false))
      ORDER BY q.bank_id,q.external_code LIMIT 4001` : await sql`SELECT q.id,q.bank_id,q.external_code,q.pedagogical_type,q.marks,q.difficulty,q.bloom,q.document,q.checksum,b.chapter
      FROM public.paperforge_school_banks a JOIN public.paperforge_banks b ON b.id=a.bank_id
      JOIN public.paperforge_bank_questions q ON q.bank_id=b.id
      WHERE a.school_id=${schoolId} AND a.active AND b.id=ANY(${bankIds}::uuid[])
        AND EXISTS(SELECT 1 FROM jsonb_to_recordset(${sql.json(requestedFormats)}::jsonb) f(type text, marks numeric)
          WHERE f.type=q.pedagogical_type AND f.marks=q.marks)
        AND (${bp.include_image_questions !== false} OR NOT COALESCE(q.document->'assets' @> '[{"role":"student"}]'::jsonb,false))
      ORDER BY q.bank_id,q.external_code LIMIT 4001`;
    if (questions.length > 4000) throw fail(422, 'PF_BANK_TOO_BROAD', 'Choose fewer chapters or question formats to narrow the selection.');
    for (const q of questions) {
      if (checksumOf(q.document) !== q.checksum) throw fail(503, 'PF_BANK_CHECKSUM_INVALID', 'Question integrity check failed');
      if (!languageSubject) continue;
      const metadata = q.document.metadata;
      const teacher = metadata?.bank?.teacherMetadata;
      q.sectionType = classifyLanguageSection({ declared: metadata?.section_type, skill: teacher?.skill_tested,
        concept: teacher?.primary_concept, pedagogicalType: q.pedagogical_type });
    }
    const selected=selectBankQuestions({questions,sections:bp.sections,seed,resolutions:bp.selection_resolutions,
      requiredChapters:banks.map(b => b.chapter),includeImageQuestions:bp.include_image_questions,mixedDifficulty:bp.difficulty_mode === 'MIXED',
      requiredScopes:template?.required,excludedSets,preview});
    return { banks, selected };
  }
  return {
    async list(schoolId, { limit = 100, offset = 0 } = {}){
      scoped(schoolId);
      const banks = await sql`SELECT b.id,b.board,b.class_level,b.subject,b.language,b.edition,b.chapter,b.review_state,
        inventory.question_count, inventory.image_question_count, inventory.format_groups
        FROM (
          SELECT b.id,b.board,b.class_level,b.subject,b.language,b.edition,b.chapter,b.review_state,b.created_at
          FROM public.paperforge_school_banks a JOIN public.paperforge_banks b ON b.id=a.bank_id
          WHERE a.school_id=${schoolId} AND a.active
          ORDER BY b.class_level,b.subject,b.chapter,b.created_at DESC,b.id LIMIT ${limit} OFFSET ${offset}
        ) b
        CROSS JOIN LATERAL (
          SELECT COALESCE(sum(f.available),0)::int AS question_count, COALESCE(sum(f.with_images),0)::int AS image_question_count,
            COALESCE(jsonb_agg(f ORDER BY f.pedagogical_type,f.marks,f.declared,f.skill,f.concept),'[]'::jsonb) AS format_groups
          FROM (
            SELECT q.pedagogical_type,q.marks,
              q.document#>>'{metadata,section_type}' AS declared,
              q.document#>>'{metadata,bank,teacherMetadata,skill_tested}' AS skill,
              q.document#>>'{metadata,bank,teacherMetadata,primary_concept}' AS concept,
              count(*)::int AS available,
              count(*) FILTER (WHERE q.document->'assets' @> '[{"role":"student"}]'::jsonb)::int AS with_images
            FROM public.paperforge_bank_questions q WHERE q.bank_id=b.id GROUP BY 1,2,3,4,5
          ) f
        ) inventory
        ORDER BY b.class_level,b.subject,b.chapter,b.created_at DESC,b.id`;
      return banks.map(catalogueBank);
    },
    async preview({ schoolId, input, template }) {
      scoped(schoolId);
      const body = requestSchema.safeParse(input);
      if (!body.success) throw fail(422, 'PF_BLUEPRINT_INVALID', 'Check the question-bank blueprint fields');
      await select({ schoolId, body: body.data, template, seed: 'template-preview', preview: true });
    },
    async generate({schoolId,userId,key,input,template}){
      scoped(schoolId);if(!userId||typeof key!=='string'||!/^[A-Za-z0-9_-]{8,100}$/.test(key))throw fail(422,'PF_IDEMPOTENCY_REQUIRED','Send a stable Idempotency-Key (8–100 letters, numbers, hyphens or underscores)');
      let body;try{body=requestSchema.parse(input);}catch{throw fail(422,'PF_BLUEPRINT_INVALID','Check the question-bank blueprint fields');}
      const bp = body.blueprint, hash = checksumOf(template ? { body, templateId: template.id, revision: template.revision, version: template.version } : body);
      const bankIds = bp.question_bank.bankIds || [bp.question_bank.bankId];
      const [prior]=await sql`SELECT * FROM public.generated_papers WHERE school_id=${schoolId} AND created_by=${userId} AND generation_key=${key}`;
      if(prior){if(prior.generation_hash!==hash)throw fail(409,'PF_REQUEST_CONFLICT','This request key was already used with a different blueprint');return prior;}

      const winner = template && await savedVersion(sql, schoolId, template);
      if (winner) return winner;
      const previous = template ? await sql`SELECT question_fingerprint FROM public.generated_papers
        WHERE school_id=${schoolId} AND template_id=${template.id} AND template_version < ${template.version}` : [];
      const { banks, selected } = await select({ schoolId, body, template, seed: key,
        excludedSets: new Set(previous.map(row => row.question_fingerprint)) });
      const savedSections = bp.sections.map(section => section.section_type
        ? { ...section, section_label: sectionLabel(section.section_type, bp.language) } : section);
      const passageQuestions = selected.questions.filter(q => q.document.metadata?.passage_code);
      const passages = new Map();
      if (passageQuestions.length) {
        const passageRows = await sql`SELECT q.id AS question_id,p.id,p.external_code,p.body,p.checksum
          FROM public.paperforge_bank_questions q JOIN public.paperforge_bank_passages p
            ON p.bank_id=q.bank_id AND p.id=q.passage_id
          JOIN public.paperforge_school_banks a ON a.bank_id=q.bank_id
          WHERE a.school_id=${schoolId} AND a.active AND q.id=ANY(${passageQuestions.map(q => q.id)}::uuid[])`;
        for (const passage of passageRows) passages.set(passage.question_id, passage);
      }
      const snapshots=selected.questions.map(q=>{
        const r=toRuntimeQuestion({question_id:q.id,revision:1,checksum:q.checksum,document:q.document});
        const passage = passages.get(q.id);
        if (q.document.metadata?.passage_code) {
          if (!passage || passage.external_code !== q.document.metadata.passage_code
            || passage.checksum !== q.document.metadata.passage_checksum
            || createHash('sha256').update(passage.body).digest('hex') !== passage.checksum
            || !r.question_text.startsWith(passage.body + '\n\n')) {
            throw fail(503, 'PF_PASSAGE_UNAVAILABLE', 'A required reading passage failed its integrity check');
          }
        }
        return {...r,...(passage && { source_passage_id: passage.id, source_passage_checksum: passage.checksum }),source_bank_id:q.bank_id,source_question_id:q.id,source_checksum:q.checksum,section:q.section,chapter:q.chapter,
          question_type:q.pedagogical_type,marks:q.examMarks,question_number:q.questionNumber,
          ...(q.choiceOption ? { choice_option:q.choiceOption } : {}),
          bloom_level:q.bloom.toUpperCase(),difficulty:q.difficulty.toUpperCase(),
          correct_answer:Array.isArray(r.correct_answer)?r.correct_answer.join(', '):r.correct_answer,options:r.options||null};
      });
      // Fail before saving a paper if required source figures are unavailable.
      const links = snapshots.flatMap(q => q.assets.map(asset => ({ ...asset, bankId: q.source_bank_id })));
      if (links.length) {
        const store = storeFactory();
        const assets = await sql`SELECT m.id,m.bank_id,m.checksum,m.role,m.bucket,m.storage_key,m.size_bytes
          FROM public.paperforge_bank_assets m JOIN public.paperforge_school_banks a ON a.bank_id=m.bank_id
          WHERE a.school_id=${schoolId} AND a.active AND m.id=ANY(${[...new Set(links.map(link => link.assetId))]}::uuid[])`;
        const byId = new Map(assets.map(asset => [asset.id, asset]));
        const storageKeys = new Map();
        for (const link of links) {
          const asset = byId.get(link.assetId);
          if (!asset || asset.bank_id !== link.bankId || asset.checksum !== link.checksum || asset.role !== link.role || asset.bucket !== store.bucket) {
            throw fail(503, 'PF_FIGURE_UNAVAILABLE', 'A required figure is unavailable');
          }
          storageKeys.set(asset.storage_key, asset.size_bytes);
        }
        const entries = [...storageKeys];
        for (let i = 0; i < entries.length; i += 6) {
          await Promise.all(entries.slice(i, i + 6).map(async ([storageKey, size]) => {
            const head = await store.head(storageKey);
            if (Number(head.ContentLength) !== size) throw fail(503, 'PF_FIGURE_UNAVAILABLE', 'A required figure failed its size check');
          }));
        }
      }
      return sql.begin(async tx=>{
        await tx`SELECT pg_advisory_xact_lock(hashtext(${String(schoolId)}),hashtext(${`${userId}:${key}`}))`;
        const [replay]=await tx`SELECT * FROM public.generated_papers WHERE school_id=${schoolId} AND created_by=${userId} AND generation_key=${key}`;
        if(replay){if(replay.generation_hash!==hash)throw fail(409,'PF_REQUEST_CONFLICT','Request key already used');return replay;}
        if (template) {
          const [current] = await tx`SELECT revision,status,version_count FROM public.paperforge_paper_templates
            WHERE school_id=${schoolId} AND id=${template.id} FOR UPDATE`;
          if (!current || current.revision !== template.revision || !['Submitted', 'Generated'].includes(current.status)) {
            throw fail(409, 'PF_TEMPLATE_CHANGED', 'The template changed. Refresh before generating.');
          }
          const winner = await savedVersion(tx, schoolId, template);
          if (winner) return winner;
          if (current.version_count + 1 !== template.version) throw fail(409, 'PF_TEMPLATE_CHANGED', 'Refresh the template before generating another version.');
        }
        const stillAssigned = template ? await tx`SELECT bank_id FROM public.paperforge_school_banks
          WHERE school_id=${schoolId} AND class_id=${template.classId} AND subject_id=${template.subjectId}
            AND active AND bank_id=ANY(${bankIds}::uuid[]) ORDER BY bank_id FOR SHARE` :
          await tx`SELECT bank_id FROM public.paperforge_school_banks
            WHERE school_id=${schoolId} AND active AND bank_id=ANY(${bankIds}::uuid[]) ORDER BY bank_id FOR SHARE`;
        if (stillAssigned.length !== bankIds.length) throw fail(404, 'PF_BANK_NOT_FOUND', 'Question bank assignment changed. Refresh and try again.');
        const sources = banks.map(b => ({ bank_id: b.id, package_hash: b.package_hash, chapter: b.chapter }));
        const provenance = { banks: sources, ...(sources.length === 1 ? { bank_id: sources[0].bank_id, package_hash: sources[0].package_hash } : {}) };
        const compliance={source:'question_bank',academic_review:'pending',...provenance,requested_total:selected.totalMarks,achieved:{total_marks:selected.totalMarks,question_count:snapshots.length,answer_count:selected.answerCount},distribution:selected.distribution,selection_resolutions:selected.resolutions,targets_are_preferences:true};
        const frozenBlueprint = { ...bp, sections: savedSections, ...(template ? { selected_scope: template.required } : {}) };
        const recordTitle = body.title || `${body.subject} Question Paper`;
        const [saved] = template ? await tx`INSERT INTO public.generated_papers(
          school_id,subject,subject_id,class_level,exam_name,title,blueprint,sections,questions,compliance,status,total_marks,
          created_by,created_by_user,generation_key,generation_hash,template_id,template_revision,template_version,question_fingerprint)
          VALUES(${schoolId},${body.subject},${template.subjectId},${body.class_level},${body.exam_name},${recordTitle},
            ${tx.json(frozenBlueprint)},${tx.json(savedSections)},${tx.json(snapshots)},${tx.json(compliance)},'READY',${selected.totalMarks},
            ${userId},${userId},${key},${hash},${template.id},${template.revision},${template.version},${questionFingerprint(selected.questions.map(q => q.id))})
          RETURNING *` : await tx`INSERT INTO public.generated_papers(
          school_id,subject,subject_id,class_level,exam_name,title,blueprint,sections,questions,compliance,status,total_marks,created_by,created_by_user,created_at,generation_key,generation_hash)
          VALUES(${schoolId},${body.subject},${body.subject},${body.class_level},${body.exam_name||null},${recordTitle},${tx.json(frozenBlueprint)},
            ${tx.json(savedSections)},${tx.json(snapshots)},${tx.json(compliance)},'READY',${selected.totalMarks},${userId},${userId},${new Date().toISOString()},${key},${hash})
          RETURNING *`;
        if (template) await tx`UPDATE public.paperforge_paper_templates
          SET status='Generated', version_count=${template.version}, updated_at=now()
          WHERE school_id=${schoolId} AND id=${template.id}`;
        await tx`INSERT INTO public.audit_logs(school_id,user_id,action,entity,entity_id,details)
          VALUES(${schoolId},${userId},'paperforge.bank_generated','generated_papers',${String(saved.id)},
            ${tx.json({...provenance,question_count:snapshots.length,academic_review:'pending',
              ...(template ? {template_id:template.id,template_revision:template.revision,template_version:template.version} : {})})})`;
        return saved;
      });
    },
    async figure({schoolId,paper,assetId}){
      scoped(schoolId);if(Number(paper.school_id)!==Number(schoolId)||paper.blueprint?.source!=='question_bank')throw fail(404,'PF_PAPER_NOT_FOUND','Bank paper not found');
      const q=paper.questions.find(q=>(q.assets||[]).some(a=>a.assetId===assetId&&a.role==='student'));
      const link=q?.assets.find(a=>a.assetId===assetId&&a.role==='student');
      if(!link)throw fail(404,'PF_FIGURE_NOT_FOUND','Student figure not found in this paper');
      const [a]=await sql`SELECT * FROM public.paperforge_bank_assets WHERE bank_id=${q.source_bank_id} AND id=${assetId} AND role='student' AND checksum=${link.checksum}`;
      const store=storeFactory();if(!a||a.bucket!==store.bucket)throw fail(503,'PF_FIGURE_UNAVAILABLE','Saved figure is unavailable');
      return {url:await store.downloadUrl(a.storage_key,'image/png'),expires_in:300};
    },
    async print({schoolId,paper,userId,teacherKey=false}){
      scoped(schoolId);if(Number(paper.school_id)!==Number(schoolId)||paper.blueprint?.source!=='question_bank')throw fail(404,'PF_PAPER_NOT_FOUND','Bank paper not found');
      const [school] = await sql`SELECT COALESCE(NULLIF(NULLIF(BTRIM(branding.value), ''), 'Default School Name'), s.name) AS name
        FROM public.schools s LEFT JOIN public.school_settings branding ON branding.school_id=s.id AND branding.key='school_name'
        WHERE s.id=${schoolId}`;
      const media = new Map();
      const links = paper.questions.flatMap(q => paperAssets(q, teacherKey).map(asset => ({ ...asset, bankId: q.source_bank_id })));
      if (links.length) {
        const store = storeFactory();
        const rows = await sql`SELECT a.id,a.bank_id,a.checksum,a.role,a.bucket,a.storage_key,a.size_bytes FROM public.paperforge_bank_assets a
          JOIN public.generated_papers p ON p.id=${paper.id} AND p.school_id=${schoolId}
          WHERE a.id=ANY(${[...new Set(links.map(link => link.assetId))]}::uuid[])`;
        const byId = new Map(rows.map(row => [row.id, row]));
        const assets = new Map();
        let printBytes = 0;
        for (const link of links) {
          const asset = byId.get(link.assetId);
          if (!asset || asset.bank_id !== link.bankId || asset.checksum !== link.checksum || asset.role !== link.role || asset.bucket !== store.bucket || link.revision !== 1) {
            throw fail(422,'PF_FIGURE_UNAVAILABLE','Saved paper figure is unavailable');
          }
          printBytes += asset.size_bytes;
          assets.set(`${link.assetId}:${link.revision}:${link.checksum}`, asset);
        }
        if (printBytes > MAX_PRINT_IMAGE_BYTES) {
          throw fail(422, 'PF_PRINT_TOO_LARGE', 'The figures exceed the print size limit. Generate a paper with fewer questions or split the chapters across papers.');
        }
        const entries = [...assets];
        for (let i = 0; i < entries.length; i += 4) {
          await Promise.all(entries.slice(i, i + 4).map(async ([identity, asset]) => {
            let bytes;
            try {
              bytes = await store.read(asset.storage_key, asset.size_bytes);
            } catch (cause) {
              throw Object.assign(fail(503, 'PF_PRINT_FIGURE_READ_FAILED', 'Could not load a required print figure. Retry printing.'), { cause });
            }
            if (bytes.length !== asset.size_bytes || createHash('sha256').update(bytes).digest('hex') !== asset.checksum) {
              throw fail(422, 'PF_FIGURE_UNAVAILABLE', 'A saved figure failed its integrity check. Ask the question-bank administrator to verify the source.');
            }
            media.set(identity, `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`);
          }));
        }
      }
      // The only student document is built through the shared explicit allowlist.
      const html=renderQuestionPaper({title:paper.title,questions:paper.questions.map(q=>({...q,question_type:{MCQ:'mcq',VSA:'short_answer',SA:'short_answer',LA:'long_answer'}[q.question_type]})),teacherKey,media,
        exam: { schoolName: school?.name, title: paper.exam_name, classLevel: paper.class_level, subject: paper.subject, duration: paper.blueprint.duration_minutes, marks: paper.total_marks, sections: paper.blueprint.sections, language: paper.blueprint.language }});
      await sql`INSERT INTO public.audit_logs(school_id,user_id,action,entity,entity_id,details) VALUES(${schoolId},${userId},'paperforge.bank_printed','generated_papers',${String(paper.id)},${sql.json({teacher_key:teacherKey})})`;
      return html;
    },
  };
}
