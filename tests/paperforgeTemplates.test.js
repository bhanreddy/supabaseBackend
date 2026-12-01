import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { BUNDLE, sqlFor } from './questionBank/fixture.js';
import { createPaperForgeTemplateService, templateContracts } from '../services/paperforge/templateService.js';
import { createPaperForgeBankService } from '../services/paperforge/bankService.js';
import { paperFormatOptions } from '../services/paperforge/languageSections.js';
import { paperFormatOptionsWithBoard, sscReference } from '../services/paperforge/sscReference.js';
import { importPaperForgeBank } from '../services/paperforge/bankImport.js';
import { adaptBundle, readBundleZip } from '../services/questionBank/bundleReader.js';
import { checksumOf } from '../services/curriculum/chapterFrameworkSchema.js';

const uuid = number => `00000000-0000-4000-a000-${String(number).padStart(12, '0')}`;
const schoolId = 1;
const author = { schoolId, userId: uuid(1), personId: uuid(11), admin: false };
const colleague = { schoolId, userId: uuid(2), personId: uuid(12), admin: false };
const admin = { schoolId, userId: uuid(3), personId: uuid(13), admin: true };
const bankId = uuid(21);
const classId = uuid(31);
const subjectId = uuid(41);
const examTitle = 'Nutrition Unit Test';
const section = { question_type: 'SA', count: 2, marks_per_question: 2, source_marks_per_question: 1,
  bloom_target: 'KNOWLEDGE', difficulty: 'MEDIUM' };
const format = { duration_minutes: 25, include_image_questions: false, sections: [section] };

async function seed(db, sql, { subject = 'Biology', language = 'en', sectionTypes = [] } = {}) {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE TABLE schools(id int PRIMARY KEY, name text, is_active boolean DEFAULT true);
    CREATE TABLE school_settings(school_id int,key text,value text);
    CREATE TABLE persons(id uuid PRIMARY KEY,school_id int,display_name text);
    CREATE TABLE users(id uuid PRIMARY KEY,school_id int,person_id uuid);
    CREATE TABLE academic_years(id uuid PRIMARY KEY,school_id int,status text,start_date date,end_date date,deleted_at timestamptz);
    CREATE TABLE staff_statuses(id int PRIMARY KEY,code text);
    CREATE TABLE staff(id uuid PRIMARY KEY,person_id uuid,school_id int,status_id int,deleted_at timestamptz);
    CREATE TABLE classes(id uuid PRIMARY KEY,school_id int,name text,deleted_at timestamptz);
    CREATE TABLE subjects(id uuid PRIMARY KEY,school_id int,name text,deleted_at timestamptz);
    CREATE TABLE class_sections(id uuid PRIMARY KEY,school_id int,academic_year_id uuid,class_id uuid,deleted_at timestamptz);
    CREATE TABLE class_subjects(school_id int,class_section_id uuid,subject_id uuid,teacher_id uuid,deleted_at timestamptz);
    CREATE TABLE timetable_slots(school_id int,class_section_id uuid,subject_id uuid,teacher_id uuid,academic_year_id uuid,deleted_at timestamptz);
    CREATE TABLE audit_logs(school_id int,user_id uuid,action text,entity text,entity_id text,details jsonb);
    CREATE TABLE generated_papers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,subject text,class_level text,
      exam_name text,title text,blueprint jsonb,questions jsonb,compliance jsonb,status text,created_by uuid,created_at timestamptz DEFAULT now());
    INSERT INTO schools(id,name) VALUES (1,'Nutrition School'),(2,'Second School');
    INSERT INTO staff_statuses VALUES (1,'active');
  `);
  await db.exec(await readFile(new URL('../migrations/20261117_paperforge_reusable_banks.sql', import.meta.url), 'utf8'));
  for (const actor of [author, colleague, admin]) {
    await sql`INSERT INTO persons VALUES(${actor.personId},1,${actor.userId})`;
    await sql`INSERT INTO users VALUES(${actor.userId},1,${actor.personId})`;
    if (!actor.admin) await sql`INSERT INTO staff(id,person_id,school_id,status_id) VALUES(${actor.personId},${actor.personId},1,1)`;
  }
  await sql`INSERT INTO academic_years VALUES(${uuid(51)},1,'ACTIVE',CURRENT_DATE - 10,CURRENT_DATE + 10,NULL)`;
  await sql`INSERT INTO classes VALUES(${classId},1,'Class 10',NULL),(${uuid(32)},2,'Class 10',NULL)`;
  await sql`INSERT INTO subjects VALUES(${subjectId},1,${subject},NULL),(${uuid(42)},2,${subject},NULL)`;
  await sql`INSERT INTO class_sections VALUES(${uuid(61)},1,${uuid(51)},${classId},NULL)`;
  await sql`INSERT INTO class_subjects VALUES(1,${uuid(61)},${subjectId},${author.personId},NULL)`;
  await sql`INSERT INTO timetable_slots VALUES(1,${uuid(61)},${subjectId},${colleague.personId},${uuid(51)},NULL)`;
  const provenance = { companions: { 'concept_map.json': { concepts: [
    { id: 'plants', title: 'Plant nutrition' },
    { concept_id: 'starch', topic: 'Starch testing', parent_concept_id: 'plants' },
    { concept_id: 'light', label: 'Light investigations', parent_id: 'plants' },
  ], objectives: { digestion: { objective: 'Digestion' } } } } };
  await sql`INSERT INTO paperforge_banks(id,package_id,package_hash,board,class_level,subject,language,edition,chapter,source,provenance,import_operator)
    VALUES(${bankId},'fixture',${'a'.repeat(64)},'SCERT','10',${subject},${language},'2026','Nutrition','{}',${sql.json(provenance)},'fixture')`;
  await sql`INSERT INTO paperforge_school_banks(school_id,bank_id,assigned_by) VALUES(1,${bankId},'fixture'),(2,${bankId},'fixture')`;
  const concepts = ['starch', 'light', 'light', 'digestion'];
  for (const [index, primary_concept] of concepts.entries()) {
    const document = {
      title: 'Specimen question', type: 'short', prompt: `Question ${index + 1}`, answer: 'Instructor answer',
      marks: 1, language, learningOutcomeIds: [], assets: [],
      metadata: { ...(sectionTypes[index] && { section_type: sectionTypes[index] }),
        bank: { externalCode: `QB-${index}`, teacherMetadata: { primary_concept } } },
    };
    await sql`INSERT INTO paperforge_bank_questions VALUES(${uuid(index + 71)},${bankId},${`QB-${index}`},'SA',1,
      'medium','remember',${sql.json(document)},${checksumOf(document)})`;
  }
  await db.exec(await readFile(new URL('../migrations/20261120_paperforge_templates.sql', import.meta.url), 'utf8'));
}

test('template lifecycle keeps a shared format snapshot, enforces topic coverage, and saves distinct retry-safe versions', async () => {
  const db = new PGlite();
  const sql = sqlFor(db);
  try {
    await seed(db, sql);
    const bank = createPaperForgeBankService(sql);
    const service = createPaperForgeTemplateService(sql, bank);
    const paging = { limit: 10, offset: 0 };
    const [catalogue] = await service.catalogue(author, paging);
    assert.equal(catalogue.id, bankId);
    assert.equal(catalogue.class_id, classId);
    assert.equal((await service.catalogue(colleague, paging)).length, 1);
    assert.deepEqual(await service.catalogue({ ...author, personId: uuid(999) }, paging), []);
    const topics = Object.fromEntries(catalogue.topics.map(topic => [topic.name, topic]));
    assert.equal(topics['Starch testing'].parent_id, topics['Plant nutrition'].id);
    const starch = topics['Starch testing'].id;
    const light = topics['Light investigations'].id;
    const digestion = topics.Digestion.id;
    const select = (...topicIds) => ({ classId, subjectId, banks: [{ bankId, topicIds }] });
    const [parent] = await service.inventory(author, select(topics['Plant nutrition'].id));
    assert.deepEqual(parent.formats.map(row => row.available), [3]);
    await assert.rejects(service.inventory(author, select(topics['Plant nutrition'].id, starch)), { code: 'PF_TOPIC_OVERLAP' });

    const preset = await service.savePreset(author, { name: 'Unit test', format });
    assert.equal((await service.presets(colleague, paging))[0].can_manage, false);
    assert.equal((await service.presets(admin, paging))[0].can_manage, true);
    await assert.rejects(service.savePreset(colleague, { revision: 1, name: 'Other', format }, preset.id), { code: 'PF_PRESET_CHANGED' });
    assert.deepEqual(await service.presets({ ...colleague, schoolId: 2 }, paging), []);
    const draft = await service.save(colleague, { examTitle, selection: select(starch, light), preset: { id: preset.id, revision: 1 } });
    await assert.rejects(service.detail(author, draft.id), { code: 'PF_TEMPLATE_NOT_FOUND' });
    await assert.rejects(service.detail(admin, draft.id), { code: 'PF_TEMPLATE_NOT_FOUND' });
    await service.savePreset(admin, { revision: 1, name: 'Unit test updated', format: { ...format, duration_minutes: 60 } }, preset.id);
    const submitted = await service.submit(colleague, draft.id, { revision: draft.revision });
    assert.equal(submitted.format.duration_minutes, 25);
    assert.equal((await service.list(admin, paging))[0].status, 'Submitted');
    const returned = await service.returnTemplate(admin, draft.id, { revision: submitted.revision, reason: 'Confirm question scope.' });
    assert.equal(returned.status, 'Returned');
    const revised = await service.save(colleague, { examTitle, selection: select(starch, light), revision: returned.revision }, draft.id);
    const ready = await service.submit(colleague, draft.id, { revision: revised.revision });
    const generate = (versionCount, key) => service.generate(admin, draft.id,
      { revision: ready.revision, versionCount, resolutions: [] }, key);
    await assert.rejects(service.detail({ ...admin, schoolId: 2 }, draft.id), { code: 'PF_TEMPLATE_NOT_FOUND' });

    const [first, concurrent] = await Promise.all([generate(0, 'request-version-one'), generate(0, 'request-version-other')]);
    assert.equal(concurrent.id, first.id);
    assert.equal((await generate(0, first.generation_key)).id, first.id);
    assert.equal(first.template_version, 1);
    assert.equal(Number(first.total_marks), 4);
    assert.deepEqual(first.compliance.distribution.scopes.map(row => row.count), [1, 1]);
    assert.ok(first.questions.every(question => question.source_question_id !== uuid(74)));
    const second = await generate(1, 'request-version-two');
    assert.equal(second.template_version, 2);
    assert.notEqual(second.question_fingerprint, first.question_fingerprint);
    await assert.rejects(generate(2, 'request-version-three'), { code: 'PF_NO_NEW_VERSION' });
    assert.equal((await service.detail(admin, draft.id)).versions.length, 2);
    assert.equal((await service.detail(colleague, draft.id)).versions, undefined);
    assert.match(await bank.print({ schoolId, paper: first, userId: admin.userId }), /Nutrition School/);

    const impossible = await service.save(colleague, {
      examTitle: 'Too few questions', selection: select(starch, light, digestion), preset: { id: preset.id, revision: 2 },
    });
    await assert.rejects(service.submit(colleague, impossible.id, { revision: impossible.revision }), { code: 'PF_TOPIC_SHORTAGE' });
    await sql`UPDATE paperforge_school_banks SET active=false WHERE school_id=1 AND bank_id=${bankId}`;
    await assert.rejects(generate(2, 'request-after-deactivation'), { code: 'PF_BANK_NOT_FOUND' });
    assert.equal((await generate(0, first.generation_key)).id, first.id);
    await db.exec('SET ROLE authenticated');
    await assert.rejects(db.exec('SELECT * FROM paperforge_paper_templates'), /permission denied/);
    await db.exec('RESET ROLE');
  } finally {
    await db.close();
  }
});

test('language presets stay scoped to their subject and generate localized, category-matched sections', async () => {
  const db = new PGlite();
  const sql = sqlFor(db);
  try {
    await seed(db, sql, { subject: 'हिन्दी', language: 'hi', sectionTypes: ['grammar', 'formal_letter', 'formal_letter', 'formal_letter'] });
    const bank = createPaperForgeBankService(sql);
    const service = createPaperForgeTemplateService(sql, bank);
    const selection = { classId, subjectId, banks: [{ bankId, topicIds: [] }] };
    const [catalogue] = await service.catalogue(author, { limit: 10, offset: 0 });
    assert.equal(catalogue.format_category, 'hindi');
    const [scope] = await service.inventory(author, selection);
    assert.deepEqual(scope.formats.map(({ section_type, section_label, available }) => [section_type, section_label, available]).sort(), [
      ['formal_letter', 'औपचारिक पत्र लेखन', 3], ['grammar', 'व्याकरण', 1],
    ]);
    assert.deepEqual(scope.formats.find(({ section_type }) => section_type === 'formal_letter').related_sections, ['creative_writing']);
    const formatWithGrammar = { ...format, sections: [
      { ...section, count: 1, section_type: 'grammar', paper_part: 'A' },
      { ...section, count: 1, section_type: 'creative_writing', paper_part: 'B' },
    ] };
    assert.equal(templateContracts.createPreset.safeParse({ name: 'Invalid', format: { ...formatWithGrammar, category: 'other' } }).success, false);
    assert.deepEqual(paperFormatOptions.map(option => option.id), ['telugu', 'hindi', 'english', 'other']);
    assert.equal(new Set(paperFormatOptions.map(option => JSON.stringify(option.starter))).size, 4);
    const savePreset = (name, category) => service.savePreset(author, templateContracts.createPreset.parse({
      name, format: { ...formatWithGrammar, category },
    }));
    const wrong = await savePreset('English grammar', 'english');
    const draftFor = preset => ({ examTitle: 'Unit test', selection, preset: { id: preset.id, revision: preset.revision } });
    await assert.rejects(service.save(author, draftFor(wrong)), { code: 'PF_PRESET_SUBJECT_MISMATCH' });
    const hindi = await savePreset('Hindi grammar', 'hindi');
    const draft = await service.save(author, draftFor(hindi));
    assert.equal(draft.format.category, 'hindi');
    const submitted = await service.submit(author, draft.id, { revision: draft.revision });
    const paper = await service.generate(admin, draft.id, { revision: submitted.revision, versionCount: 0, resolutions: [] }, 'hindi-request-one');
    assert.equal(paper.questions.length, 2);
    assert.equal(paper.questions[0].source_question_id, uuid(71));
    assert.equal(paper.blueprint.sections[0].section_label, 'व्याकरण');
    const html = await bank.print({ schoolId, paper, userId: admin.userId });
    assert.match(html, /भाग A · 2 अंक[\s\S]*व्याकरण[\s\S]*भाग B · 2 अंक/);
  } finally {
    await db.close();
  }
});

test('Telangana SSC references distinguish written totals, Part A choices and language tracks', () => {
  const reference = subject => sscReference({ board: 'SCERT Telangana', class_level: 'Class 10', subject });
  for (const [subject, total, partAMarks, choiceCount] of [
    ['Mathematics', 80, 60, 2], ['Social Studies', 80, 60, 2],
    ['Physical Science', 40, 30, 1], ['Biological Science', 40, 30, 1],
  ]) {
    const { marks, part_a_format } = reference(subject);
    assert.equal(marks, total);
    assert.equal(part_a_format.sections.reduce((sum, section) => sum + section.count * section.marks_per_question, 0), partAMarks);
    assert.equal(part_a_format.sections[2].choice.count, choiceCount);
    assert.ok(templateContracts.createPreset.safeParse({ name: 'Part A', format: {
      ...part_a_format, category: 'other', include_image_questions: false,
    } }).success);
  }
  assert.match(reference('Hindi').observed_part_a, /01H\/02H.*09H/);
  assert.match(reference('Telugu').observed_part_a, /01T\/02T.*09T/);
  assert.match(reference('English').observed_part_a, /13E\/14E/);
  assert.equal(reference('English').part_a_format, undefined);
  assert.equal(sscReference({ board: 'SCERT Telangana', class_level: '9', subject: 'English' }), undefined);
});

test('SSC language blueprints preserve the board parts, marks and choice rules', () => {
  const options = paperFormatOptionsWithBoard.flatMap(({ board_blueprints }) => board_blueprints);
  assert.deepEqual(options.map(option => option.paper_code), ['01T/02T', '09T', '09H', '13E/14E']);
  for (const { format, name } of options) {
    assert.ok(templateContracts.createPreset.safeParse({ name, format }).success, name);
    assert.equal(format.duration_minutes, 180);
    assert.deepEqual(['A', 'B'].map(part => format.sections.filter(section => section.paper_part === part)
      .reduce((total, section) => total + section.count * section.marks_per_question, 0)), [60, 20]);
  }
  const [teluguFirst, teluguSecond, hindi, english] = options.map(({ format }) => format.sections);
  assert.deepEqual(teluguFirst[1].choice, { type: 'internal', count: 1 });
  assert.deepEqual(teluguFirst[4].choice, { type: 'internal', count: 3 });
  assert.deepEqual(teluguSecond[5].choice, { type: 'external', count: 2 });
  assert.deepEqual(hindi[4].choice, { type: 'internal', count: 2 });
  assert.deepEqual(english.slice(0, 2).map(section => section.section_type), ['seen_passage', 'seen_poetry']);
  assert.deepEqual(english[4].choice, { type: 'internal', count: 1 });
  assert.deepEqual(english.slice(-4).map(section => section.section_type), ['unseen_poetry', 'editing', 'fill_in_the_blanks', 'vocabulary']);
});

test('past-question imports preserve source occurrences and require a mapped chapter topic', async () => {
  const zip = await readFile(`${BUNDLE}/output/NEXMAXX_Class10_Biology_Chapter1_Nutrition_Review_Bundle.zip`);
  const files = readBundleZip(zip);
  const get = path => JSON.parse(files.get(path));
  const set = (path, value) => files.set(path, Buffer.from(JSON.stringify(value)));
  const [question] = get('draft/questions.json');
  const metadata = get('teacher/question_metadata.json')[question.code];
  const origin = { jurisdiction: 'undivided_andhra_pradesh', issuing_authority: 'Synthetic exam fixture', exam_type: 'ssc_public',
    exam_date: '2012-03-20', session: 'March', source_id: 'fixture-paper', source_sha256: 'b'.repeat(64),
    pdf_page_1_based: 1, question_number: '1(a)' };
  set('draft/questions.json', [question]);
  set('asset_manifest.json', { asset_versions: [] });
  const historical = { ...metadata, exam_origins: [origin] };
  set('teacher/question_metadata.json', { [question.code]: historical });
  const bundle = await adaptBundle(files);
  assert.deepEqual(bundle.preview.errors, []);
  assert.deepEqual(bundle.preview.historicalOccurrencesByYear, { 2012: 1 });
  assert.deepEqual(bundle.records[0].document.metadata.bank.teacherMetadata.exam_origins, [origin]);

  const db = new PGlite();
  const sql = sqlFor(db);
  try {
    await seed(db, sql);
    const store = { prefix: 'test', putImmutable: async () => {} };
    const result = await importPaperForgeBank({ sql, store, files, bundle, operator: 'test fixture', schoolIds: [1] });
    const [mapped] = await sql`SELECT t.concept_key,q.document FROM public.paperforge_bank_question_topics qt
      JOIN public.paperforge_bank_topics t ON t.id=qt.topic_id JOIN public.paperforge_bank_questions q ON q.id=qt.question_id
      WHERE qt.bank_id=${result.bankId}`;
    assert.equal(mapped.concept_key, metadata.primary_concept);
    assert.deepEqual(mapped.document.metadata.bank.teacherMetadata.exam_origins, [origin]);
  } finally {
    await db.close();
  }

  for (const [fields, error] of [
    [{ primary_concept: 'missing' }, /named topic or subtopic/],
    [{ exam_origins: [origin, origin] }, /already mapped/],
    [{ exam_origins: [{ ...origin, jurisdiction: 'telangana' }] }, /issuing jurisdiction/],
  ]) {
    set('teacher/question_metadata.json', { [question.code]: { ...historical, ...fields } });
    const rejected = await adaptBundle(files);
    assert.match(rejected.preview.errors[0].message, error);
  }
  set('teacher/question_metadata.json', { [question.code]: historical });
  set('source_manifest.json', { ...get('source_manifest.json'), class: 9 });
  assert.match((await adaptBundle(files)).preview.errors[0].message, /Class 10 sources/);
  set('teacher/question_metadata.json', { [question.code]: { ...historical, exam_origins: [{ ...origin, exam_type: 'summative_assessment' }] } });
  assert.deepEqual((await adaptBundle(files)).preview.errors, []);
});
