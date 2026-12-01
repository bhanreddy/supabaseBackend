import { z } from 'zod';
import { sectionSchema } from './sectionSchema.js';
import { bankError as fail, normalize, normalizeClass } from './bankSelector.js';
import { classifyLanguageSection, matchingLanguageSections, PAPER_FORMAT_CATEGORIES, paperFormatCategory, sectionLabel } from './languageSections.js';
import { sscReference } from './sscReference.js';

const id = z.uuid().transform(value => value.toLowerCase());
const revision = z.number().int().positive();
const title = z.string().trim().min(1).max(200);
const format = z.object({
  category: z.enum(PAPER_FORMAT_CATEGORIES).optional(),
  duration_minutes: z.number().int().min(1).max(1440),
  include_image_questions: z.boolean(),
  sections: z.array(sectionSchema.omit({ subject: true, chapters: true, topic: true })).min(1).max(20),
}).strict().superRefine(({ category, sections }, ctx) => {
  let printed = 0;
  sections.forEach((section, index) => {
    if (category === 'other' && section.section_type) {
      ctx.addIssue({ code: 'custom', path: ['sections', index, 'section_type'], message: 'Language sections require a Telugu, Hindi or English format.' });
    }
    const count = section.count + (section.choice?.count || 0);
    printed += count;
    if (count > 50 || (section.choice?.type === 'internal' && section.choice.count > section.count)) {
      ctx.addIssue({ code: 'custom', path: ['sections', index, 'choice'], message: 'Check the section choice count.' });
    }
    if (section.marks_per_question !== Number(section.marks_per_question.toFixed(2)) &&
        section.marks_per_question !== section.source_marks_per_question) {
      ctx.addIssue({ code: 'custom', path: ['sections', index, 'marks_per_question'], message: 'Use at most two decimal places for exam marks.' });
    }
  });
  if (printed > 200) ctx.addIssue({ code: 'custom', path: ['sections'], message: 'A paper may print at most 200 questions.' });
});
const selection = z.object({
  classId: id,
  subjectId: id,
  banks: z.array(z.object({ bankId: id, topicIds: z.array(id).max(200) }).strict()).min(1).max(20),
}).strict().refine(({ banks }) => new Set(banks.map(bank => bank.bankId)).size === banks.length &&
  banks.every(bank => new Set(bank.topicIds).size === bank.topicIds.length), 'Select each bank and topic once.');
const presetFields = { name: z.string().trim().min(1).max(100), format };
const preset = z.object({ id, revision }).strict();
const draft = { examTitle: title, selection };
const page = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(2147483647).default(0) });

export const templateContracts = {
  id,
  page: page.strict(),
  templatePage: page.extend({ status: z.enum(['Draft', 'Submitted', 'Returned', 'Generated']).optional() }).strict(),
  selection,
  createPreset: z.object(presetFields).strict(),
  updatePreset: z.object({ ...presetFields, revision }).strict(),
  create: z.object({ ...draft, preset }).strict(),
  update: z.object({ ...draft, revision, preset: preset.optional() }).strict(),
  revision: z.object({ revision }).strict(),
  return: z.object({ revision, reason: z.string().trim().min(1).max(1000) }).strict(),
  generate: z.object({
    revision,
    versionCount: z.number().int().min(0).max(2147483646),
    resolutions: z.array(z.object({ groupId: z.string().max(400), reason: z.string().trim().min(10).max(2000) }).strict()).max(300).default([]),
  }).strict(),
};

function changed() {
  return fail(409, 'PF_TEMPLATE_CHANGED', 'The template changed. Refresh and try again.');
}

function checkFormatScope(format, scope) {
  const category = paperFormatCategory(scope.banks[0].subject);
  if ((format.category && format.category !== category) ||
      (category === 'other' && format.sections.some(section => section.section_type))) {
    throw fail(422, 'PF_PRESET_SUBJECT_MISMATCH', 'Choose a format preset for the selected subject.');
  }
}

function scopeRules(scope) {
  const required = [];
  const eligible = [];
  for (const bank of scope.banks) {
    if (!bank.topics.length) {
      required.push({ key: bank.id, label: bank.chapter });
      eligible.push({ bank_id: bank.id, topic_id: null, scope_key: bank.id });
    }
    for (const topic of bank.topics) {
      required.push({ key: topic.id, label: `${bank.chapter} / ${topic.name}` });
      eligible.push(...topic.descendants.map(id => ({ bank_id: bank.id, topic_id: id, scope_key: topic.id })));
    }
  }
  return { required, eligible, classId: scope.classId, subjectId: scope.subjectId };
}

function generationInput(row, resolutions = []) {
  const { banks } = row.scope;
  const first = banks[0];
  const chapters = banks.map(bank => bank.chapter);
  return {
    subject: first.subject,
    class_level: first.class_level,
    exam_name: row.exam_title,
    title: `${row.exam_title} · ${first.subject}`.slice(0, 300),
    blueprint: {
      duration_minutes: row.format.duration_minutes,
      include_image_questions: row.format.include_image_questions,
      source: 'question_bank',
      question_bank: { bankIds: banks.map(bank => bank.id) },
      class_level: first.class_level,
      board: first.board,
      language: first.language,
      sections: row.format.sections.map(section => ({ ...section, subject: first.subject, chapters })),
      selection_resolutions: resolutions,
    },
  };
}

export function createPaperForgeTemplateService(sql, bankService) {
  async function assignments(db, actor, { bankIds = null, limit = 100, offset = 0 } = {}) {
    return db`WITH year AS (
      SELECT ay.id FROM public.academic_years ay WHERE school_id=${actor.schoolId} AND deleted_at IS NULL
        AND (now() AT TIME ZONE 'Asia/Kolkata')::date BETWEEN start_date AND end_date
      ORDER BY (upper(to_jsonb(ay)->>'status')='ACTIVE') DESC NULLS LAST, start_date DESC, id LIMIT 1
    ), teacher AS (
      SELECT st.id FROM public.staff st JOIN public.staff_statuses status ON status.id=st.status_id
      WHERE st.school_id=${actor.schoolId} AND st.person_id=${actor.personId} AND st.deleted_at IS NULL
        AND status.code IN ('active', 'on_leave')
    ), allocation AS (
      SELECT cs.class_id, sub.subject_id FROM public.class_subjects sub
      JOIN public.class_sections cs ON cs.id=sub.class_section_id AND cs.school_id=sub.school_id
      WHERE sub.school_id=${actor.schoolId} AND sub.deleted_at IS NULL AND cs.deleted_at IS NULL
        AND sub.teacher_id IN (SELECT id FROM teacher) AND cs.academic_year_id=(SELECT id FROM year)
      UNION
      SELECT cs.class_id, tt.subject_id FROM public.timetable_slots tt
      JOIN public.class_sections cs ON cs.id=tt.class_section_id AND cs.school_id=tt.school_id
      WHERE tt.school_id=${actor.schoolId} AND tt.deleted_at IS NULL AND cs.deleted_at IS NULL
        AND tt.teacher_id IN (SELECT id FROM teacher) AND tt.academic_year_id=(SELECT id FROM year)
        AND cs.academic_year_id=tt.academic_year_id
    )
    SELECT a.class_id, a.subject_id, c.name AS class_name, s.name AS subject_name, (SELECT id FROM year) AS academic_year_id,
      b.id, b.chapter, b.class_level, b.subject, b.board, b.language, b.edition
    FROM public.paperforge_school_banks a
    JOIN public.paperforge_banks b ON b.id=a.bank_id
    JOIN public.classes c ON c.id=a.class_id AND c.school_id=a.school_id AND c.deleted_at IS NULL
    JOIN public.subjects s ON s.id=a.subject_id AND s.school_id=a.school_id AND s.deleted_at IS NULL
    WHERE a.school_id=${actor.schoolId} AND a.active
      AND (${actor.admin} OR EXISTS (SELECT 1 FROM allocation x WHERE x.class_id=a.class_id AND x.subject_id=a.subject_id))
      AND (${bankIds}::uuid[] IS NULL OR b.id=ANY(${bankIds}::uuid[]))
    ORDER BY c.name,s.name,b.chapter,b.id LIMIT ${limit} OFFSET ${offset}`;
  }

  async function readTopics(db, bankIds) {
    if (!bankIds.length) return [];
    return db`SELECT id,bank_id,name,parent_id FROM public.paperforge_bank_topics
      WHERE bank_id=ANY(${bankIds}::uuid[]) ORDER BY name,id`;
  }

  async function resolveScope(db, actor, input) {
    const ids = input.banks.map(bank => bank.bankId);
    const mapped = (await assignments(db, actor, { bankIds: ids })).filter(bank =>
      bank.class_id === input.classId && bank.subject_id === input.subjectId && ids.includes(bank.id));
    if (mapped.length !== ids.length || !mapped[0]?.academic_year_id) {
      throw fail(404, 'PF_TEMPLATE_SCOPE_UNAVAILABLE', 'Choose active banks for a class and subject you currently teach.');
    }
    const [first] = mapped;
    if (mapped.some(bank => normalize(bank.board) !== normalize(first.board) || bank.language !== first.language ||
      normalize(bank.subject) !== normalize(first.subject) || normalizeClass(bank.class_level) !== normalizeClass(first.class_level)) ||
      new Set(mapped.map(bank => normalize(bank.chapter))).size !== mapped.length) {
      throw fail(422, 'PF_BANK_CONTEXT_MISMATCH', 'Choose distinct chapters from the same class, subject, board and language.');
    }
    const topics = await readTopics(db, ids);
    const banks = input.banks.map(({ bankId, topicIds }) => {
      const { id, chapter, class_level, subject, board, language, edition } = mapped.find(bank => bank.id === bankId);
      const byId = new Map(topics.filter(topic => topic.bank_id === id).map(topic => [topic.id, topic]));
      const children = new Map();
      for (const { id, parent_id } of byId.values()) {
        if (!children.has(parent_id)) children.set(parent_id, []);
        children.get(parent_id).push(id);
      }
      function subtree(id) {
        return [id, ...(children.get(id) || []).flatMap(subtree)];
      }
      return {
        id, chapter, class_level, subject, board, language, edition,
        topics: topicIds.map(id => {
          const topic = byId.get(id);
          if (!topic) throw fail(422, 'PF_TOPIC_INVALID', 'Choose topics belonging to the selected chapter.');
          const descendants = subtree(id);
          if (descendants.slice(1).some(child => topicIds.includes(child))) {
            throw fail(422, 'PF_TOPIC_OVERLAP', 'Select the parent topic or its subtopics.');
          }
          return { id, name: topic.name, descendants };
        }),
      };
    });
    return { classId: first.class_id, subjectId: first.subject_id, academicYearId: first.academic_year_id,
      className: first.class_name, subjectName: first.subject_name, banks };
  }

  async function audit(tx, actor, action, entity, id, details) {
    await tx`INSERT INTO public.audit_logs(school_id,user_id,action,entity,entity_id,details)
      VALUES(${actor.schoolId},${actor.userId},${action},${entity},${id},${tx.json(details)})`;
  }

  async function appliedPreset(db, actor, input) {
    const [row] = await db`SELECT id,name,format,revision FROM public.paperforge_format_presets
      WHERE school_id=${actor.schoolId} AND id=${input.id} AND archived_at IS NULL`;
    if (!row) throw fail(404, 'PF_PRESET_NOT_FOUND', 'This format preset is unavailable.');
    if (row.revision !== input.revision) throw fail(409, 'PF_PRESET_CHANGED', 'The format preset changed. Refresh your presets.');
    return row;
  }

  async function find(db, actor, id, { lock = false, own = false } = {}) {
    const [row] = await db`SELECT t.*,p.display_name AS author_name
      FROM public.paperforge_paper_templates t
      LEFT JOIN public.users u ON u.id=t.created_by AND u.school_id=t.school_id
      LEFT JOIN public.persons p ON p.id=u.person_id AND p.school_id=t.school_id
      WHERE t.school_id=${actor.schoolId} AND t.id=${id}
        AND (${actor.admin && !own} OR t.created_by=${actor.userId})
        AND (${!actor.admin || own} OR t.status <> 'Draft')
      ${lock ? db`FOR UPDATE OF t` : db``}`;
    if (!row) throw fail(404, 'PF_TEMPLATE_NOT_FOUND', 'Paper template not found.');
    return row;
  }

  async function savePreset(actor, input, id, archive = false) {
    try {
      return await sql.begin(async tx => {
        let row;
        if (!id) {
          [row] = await tx`INSERT INTO public.paperforge_format_presets(school_id,created_by,name,format)
            VALUES(${actor.schoolId},${actor.userId},${input.name},${tx.json(input.format)}) RETURNING *`;
        } else {
          [row] = await tx`UPDATE public.paperforge_format_presets SET
            name=COALESCE(${input.name ?? null},name), format=COALESCE(${input.format ? tx.json(input.format) : null}::jsonb,format),
            archived_at=CASE WHEN ${archive} THEN now() ELSE NULL END, revision=revision+1, updated_at=now()
            WHERE school_id=${actor.schoolId} AND id=${id} AND archived_at IS NULL AND revision=${input.revision}
              AND (${actor.admin} OR created_by=${actor.userId}) RETURNING *`;
          if (!row) throw fail(409, 'PF_PRESET_CHANGED', 'This preset changed or you do not manage it. Refresh your presets.');
        }
        await audit(tx, actor, `paperforge.preset_${archive ? 'archived' : id ? 'updated' : 'created'}`,
          'paperforge_format_presets', row.id, { revision: row.revision });
        return { ...row, can_manage: true };
      });
    } catch (error) {
      if (error.code === '23505') throw fail(409, 'PF_PRESET_NAME_EXISTS', 'A preset already uses that name in this school.');
      throw error;
    }
  }

  async function save(actor, input, id) {
    return sql.begin(async tx => {
      const current = id ? await find(tx, actor, id, { own: true, lock: true }) : null;
      if (current && (current.revision !== input.revision || !['Draft', 'Returned'].includes(current.status))) throw changed();
      const scope = await resolveScope(tx, actor, input.selection);
      const applied = input.preset ? await appliedPreset(tx, actor, input.preset)
        : { id: current.preset_id, revision: current.preset_revision, name: current.preset_name, format: current.format };
      checkFormatScope(applied.format, scope);
      const [row] = current ? await tx`UPDATE public.paperforge_paper_templates SET
          academic_year_id=${scope.academicYearId},class_id=${scope.classId},subject_id=${scope.subjectId},scope=${tx.json(scope)},
          exam_title=${input.examTitle},preset_id=${applied.id},preset_revision=${applied.revision},preset_name=${applied.name},
          format=${tx.json(applied.format)},revision=revision+1,updated_at=now()
        WHERE school_id=${actor.schoolId} AND id=${id} RETURNING *` :
        await tx`INSERT INTO public.paperforge_paper_templates(school_id,created_by,academic_year_id,class_id,subject_id,
          scope,exam_title,preset_id,preset_revision,preset_name,format)
        VALUES(${actor.schoolId},${actor.userId},${scope.academicYearId},${scope.classId},${scope.subjectId},
          ${tx.json(scope)},${input.examTitle},${applied.id},${applied.revision},${applied.name},${tx.json(applied.format)}) RETURNING *`;
      return row;
    });
  }

  return {
    async catalogue(actor, { limit, offset }) {
      const banks = await assignments(sql, actor, { limit, offset });
      const topics = await readTopics(sql, banks.map(bank => bank.id));
      return banks.map(bank => ({ ...bank, format_category: paperFormatCategory(bank.subject),
        ssc_reference: sscReference(bank), topics: topics.filter(topic => topic.bank_id === bank.id) }));
    },
    async inventory(actor, input) {
      const scope = await resolveScope(sql, actor, input);
      const rules = scopeRules(scope);
      const rows = await sql`WITH scope AS (
        SELECT * FROM jsonb_to_recordset(${sql.json(rules.eligible)}::jsonb)
          AS selected(bank_id uuid, topic_id uuid, scope_key uuid)
      )
      SELECT scope.scope_key,q.pedagogical_type,q.marks,
        q.document #>> '{metadata,section_type}' AS declared,
        q.document #>> '{metadata,bank,teacherMetadata,skill_tested}' AS skill,
        q.document #>> '{metadata,bank,teacherMetadata,primary_concept}' AS concept,
        count(*)::int AS available,
        count(*) FILTER (WHERE q.document->'assets' @> '[{"role":"student"}]')::int AS with_images
      FROM scope JOIN public.paperforge_school_banks a ON a.bank_id=scope.bank_id AND a.school_id=${actor.schoolId} AND a.active
        AND a.class_id=${scope.classId} AND a.subject_id=${scope.subjectId}
      JOIN public.paperforge_bank_questions q ON q.bank_id=scope.bank_id
      LEFT JOIN public.paperforge_bank_question_topics qt ON qt.question_id=q.id
      WHERE scope.topic_id IS NULL OR qt.topic_id=scope.topic_id
      GROUP BY 1,2,3,4,5,6 ORDER BY 1,2,3`;
      const bank = scope.banks[0];
      const languageSubject = paperFormatCategory(bank.subject) !== 'other';
      const grouped = new Map(rules.required.map(({key, label}) => [key, { key, label, formats: new Map() }]));
      for (const { scope_key, pedagogical_type, marks, declared, skill, concept, available, with_images } of rows) {
        const section_type = languageSubject ? classifyLanguageSection({ declared, skill, concept, pedagogicalType: pedagogical_type }) ?? null : null;
        const { formats } = grouped.get(scope_key);
        const key = JSON.stringify([pedagogical_type, marks, section_type]);
        const relatedSections = matchingLanguageSections(section_type).slice(1);
        const totals = formats.get(key) || { pedagogical_type, marks: Number(marks), section_type,
          ...(section_type && { section_label: sectionLabel(section_type, bank.language) }),
          ...(relatedSections.length && { related_sections: relatedSections }), available: 0, with_images: 0 };
        totals.available += available;
        totals.with_images += with_images;
        formats.set(key, totals);
      }
      return [...grouped.values()].map(item => ({ ...item, formats: [...item.formats.values()] }));
    },
    presets: (actor, { limit, offset }) => sql`SELECT *, (${actor.admin} OR created_by=${actor.userId}) AS can_manage
      FROM public.paperforge_format_presets WHERE school_id=${actor.schoolId} AND archived_at IS NULL
      ORDER BY lower(name),id LIMIT ${limit} OFFSET ${offset}`,
    savePreset,
    list: (actor, { limit, offset, status }) => sql`SELECT t.*,p.display_name AS author_name
      FROM public.paperforge_paper_templates t
      LEFT JOIN public.users u ON u.id=t.created_by AND u.school_id=t.school_id
      LEFT JOIN public.persons p ON p.id=u.person_id AND p.school_id=t.school_id
      WHERE t.school_id=${actor.schoolId} AND (${actor.admin} OR t.created_by=${actor.userId})
        AND (${!actor.admin} OR t.status <> 'Draft') AND (${status ?? null}::text IS NULL OR t.status=${status ?? null})
      ORDER BY t.updated_at DESC,t.id DESC LIMIT ${limit} OFFSET ${offset}`,
    async detail(actor, id) {
      const row = await find(sql, actor, id);
      if (!actor.admin) return row;
      const versions = await sql`SELECT id,template_version,created_at FROM public.generated_papers
        WHERE school_id=${actor.schoolId} AND template_id=${id} ORDER BY template_version DESC LIMIT 100`;
      return { ...row, versions };
    },
    save,
    async submit(actor, id, { revision }) {
      const row = await find(sql, actor, id, { own: true });
      if (row.status === 'Submitted' && row.revision === revision + 1) return row;
      if (row.revision !== revision || !['Draft', 'Returned'].includes(row.status)) throw changed();
      const input = { classId: row.class_id, subjectId: row.subject_id,
        banks: row.scope.banks.map(bank => ({ bankId: bank.id, topicIds: bank.topics.map(topic => topic.id) })) };
      const scope = await resolveScope(sql, actor, input);
      checkFormatScope(row.format, scope);
      await bankService.preview({ schoolId: actor.schoolId, input: generationInput({ ...row, scope }), template: scopeRules(scope) });
      return sql.begin(async tx => {
        const current = await find(tx, actor, id, { own: true, lock: true });
        if (current.status === 'Submitted' && current.revision === revision + 1) return current;
        if (current.revision !== revision || !['Draft', 'Returned'].includes(current.status)) throw changed();
        const latestScope = await resolveScope(tx, actor, input);
        const [saved] = await tx`UPDATE public.paperforge_paper_templates SET status='Submitted',return_reason=NULL,
          academic_year_id=${latestScope.academicYearId},scope=${tx.json(latestScope)},submitted_at=now(),updated_at=now(),revision=revision+1
          WHERE school_id=${actor.schoolId} AND id=${id} RETURNING *`;
        await audit(tx, actor, 'paperforge.template_submitted', 'paperforge_paper_templates', id, { revision: saved.revision });
        return saved;
      });
    },
    async returnTemplate(actor, id, { revision, reason }) {
      return sql.begin(async tx => {
        const row = await find(tx, actor, id, { lock: true });
        if (row.status === 'Returned' && row.revision === revision + 1 && row.return_reason === reason) return row;
        if (row.revision !== revision || row.status !== 'Submitted') throw changed();
        const [saved] = await tx`UPDATE public.paperforge_paper_templates SET status='Returned',
          return_reason=${reason},revision=revision+1,updated_at=now()
          WHERE school_id=${actor.schoolId} AND id=${id} RETURNING *`;
        await audit(tx, actor, 'paperforge.template_returned', 'paperforge_paper_templates', id, { revision: saved.revision, reason });
        return saved;
      });
    },
    async generate(actor, id, { revision, versionCount, resolutions }, key) {
      const row = await find(sql, actor, id);
      if (row.revision !== revision || !['Submitted', 'Generated'].includes(row.status) || versionCount > row.version_count) throw changed();
      return bankService.generate({ schoolId: actor.schoolId, userId: actor.userId, key,
        input: generationInput(row, resolutions), template: { id, revision, version: versionCount + 1, ...scopeRules(row.scope) } });
    },
  };
}
