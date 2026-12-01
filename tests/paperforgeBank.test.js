import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {selectBankQuestions} from '../services/paperforge/bankSelector.js';
import {createPaperForgeBankService} from '../services/paperforge/bankService.js';
import {importPaperForgeBank} from '../services/paperforge/bankImport.js';
import {adaptBundle,readBundleZip} from '../services/questionBank/bundleReader.js';
const userId='00000000-0000-4000-a000-000000000001';
function sqlFor(db){
 const compile=(strings,values,params)=>strings.reduce((out,part,i)=>{out+=part;if(i>=values.length)return out;const v=values[i];params.push(v?.json?JSON.stringify(v.value):v);return out+`$${params.length}${v?.json?'::jsonb':''}`;},'');
 function sql(strings,...values){return{then(resolve,reject){const params=[];return db.query(compile(strings,values,params),params).then(r=>r.rows).then(resolve,reject);}};}
 sql.json=value=>({json:true,value});sql.begin=async fn=>{await db.exec('BEGIN');try{const r=await fn(sql);await db.exec('COMMIT');return r;}catch(e){await db.exec('ROLLBACK');throw e;}};return sql;
}
const section=(count,marks=1)=>({subject:'Biology',chapters:['Nutrition'],question_type:'MCQ',count,marks_per_question:marks,bloom_target:'KNOWLEDGE',difficulty:'EASY'});
const q=(id,groups=[])=>({id,external_code:id,pedagogical_type:'MCQ',marks:1,difficulty:'easy',bloom:'remember',document:{metadata:{bank:{selectionConstraints:groups.map(group_id=>({group_id,reason:'Same objective'}))}}}});
test('selector preserves exact counts/marks, seeded variation and global uniqueness',()=>{
 const questions=Array.from({length:20},(_,i)=>q(`q${i}`));
 const a=selectBankQuestions({questions,sections:[section(3),section(4)],seed:'repeat'}),b=selectBankQuestions({questions,sections:[section(3),section(4)],seed:'repeat'}),c=selectBankQuestions({questions,sections:[section(3),section(4)],seed:'different'});
 assert.equal(a.questions.length,7);assert.equal(new Set(a.questions.map(q=>q.id)).size,7);assert.equal(a.totalMarks,7);assert.deepEqual(a.questions,b.questions);assert.notDeepEqual(a.questions,c.questions);
});
test('mixed selection balances available levels across formats and preserves section rules', () => {
 const questions = ['easy', 'medium', 'hard'].flatMap(difficulty => Array.from({ length: 10 }, (_, i) => ({
   ...q(`${difficulty}-${i}`), difficulty, chapter: i < 5 ? 'Nutrition' : 'Respiration',
   ...(i < 5 ? { sectionType: 'grammar' } : { pedagogical_type: 'SA', marks: 2 }),
 })));
 const sections = [
   { ...section(3), section_type: 'grammar', choice: { type: 'internal', count: 1 } },
   { ...section(5, 2), chapters: ['Respiration'], question_type: 'SA' },
 ];
 const spec = { questions, sections, seed: 'mixed-formats', requiredChapters: ['Nutrition', 'Respiration'], mixedDifficulty: true };
 const result = selectBankQuestions(spec);
 assert.deepEqual(result.distribution.difficulty, { easy: 3, medium: 3, hard: 3 });
 assert.deepEqual({ ...result.distribution.chapters }, { Nutrition: 4, Respiration: 5 });
 assert.equal(result.totalMarks, 13);
 assert.equal(result.answerCount, 8);
 assert.deepEqual(result.questions.slice(2, 4).map(question => question.choiceOption), ['a', 'b']);
 assert.deepEqual(selectBankQuestions(spec).questions, result.questions);
});
test('mixed selection handles a scarce level and explains incompatible blueprints', () => {
 const easy = Array.from({ length: 5 }, (_, i) => q(`easy-${i}`));
 const medium = { ...q('medium'), difficulty: 'medium' };
 const hard = { ...q('hard'), difficulty: 'hard', document: { assets: [{ role: 'student' }] } };
 const spec = { questions: [...easy, medium, hard], sections: [section(5)], seed: 'mixed-scarce', mixedDifficulty: true };
 assert.deepEqual(selectBankQuestions({ ...spec, includeImageQuestions: true }).distribution.difficulty, { easy: 3, medium: 1, hard: 1 });
 assert.throws(() => selectBankQuestions({ ...spec, includeImageQuestions: false }), { code: 'PF_DIFFICULTY_SHORTAGE', message: /No eligible hard questions/ });
 assert.throws(() => selectBankQuestions({ ...spec, sections: [section(2)] }), { code: 'PF_DIFFICULTY_SHORTAGE', message: /at least three/ });
 const competing = { ...spec, questions: [...easy, { ...medium, marks: 2 }, { ...hard, marks: 2 }], sections: [section(2), section(1, 2)] };
 assert.throws(() => selectBankQuestions(competing), { code: 'PF_DIFFICULTY_SHORTAGE' });
});
test('choice alternatives consume inventory without inflating answer counts, numbering or total marks', () => {
 const questions = Array.from({ length: 8 }, (_, i) => q(`q${i}`));
 const sections = [
   { ...section(2), marks_per_question: 0.5, source_marks_per_question: 1, choice: { type: 'external', count: 1 } },
   { ...section(2), marks_per_question: 1.5, source_marks_per_question: 1, choice: { type: 'internal', count: 1 } },
 ];
 const selected = selectBankQuestions({ questions, sections, seed: 'choices' });
 assert.equal(selected.answerCount, 4);
 assert.equal(selected.totalMarks, 4);
 assert.equal(new Set(selected.questions.map(item => item.id)).size, 6);
 assert.deepEqual(selected.questions.map(item => [item.section, item.questionNumber, item.choiceOption || null, item.examMarks]), [
   [0, 1, null, 0.5], [0, 2, null, 0.5], [0, 3, null, 0.5], [1, 4, null, 1.5], [1, 5, 'a', 1.5], [1, 5, 'b', 1.5],
 ]);
 assert.throws(() => selectBankQuestions({ questions: questions.slice(0, 5), sections, seed: 'choices' }), { code: 'PF_BANK_SHORTAGE' });
 assert.throws(() => selectBankQuestions({ questions, sections: [{ ...sections[1], choice: { type: 'internal', count: 3 } }], seed: 'choices' }), { code: 'PF_BLUEPRINT_INVALID' });
 assert.throws(() => selectBankQuestions({ questions, sections: [{ ...sections[0], marks_per_question: 0.125 }], seed: 'choices' }), { code: 'PF_BLUEPRINT_INVALID' });
 assert.equal(selectBankQuestions({ questions, sections: [{ ...sections[0], count: 3, marks_per_question: 0.1 }], seed: 'choices' }).totalMarks, 0.3);
});
test('selector reports real shortages, repeated-slot shortages and invalid fractional counts',()=>{
 assert.throws(()=>selectBankQuestions({questions:[q('one')],sections:[section(2)],seed:'x'}),{code:'PF_BANK_SHORTAGE'});
 assert.throws(()=>selectBankQuestions({questions:[q('one')],sections:[section(1),section(1)],seed:'x'}),{code:'PF_BANK_SHORTAGE'});
 assert.throws(()=>selectBankQuestions({questions:[q('one')],sections:[section(1,2)],seed:'x'}),{code:'PF_BANK_SHORTAGE'});
 assert.throws(()=>selectBankQuestions({questions:[q('one')],sections:[section(1.5)],seed:'x'}),{code:'PF_BLUEPRINT_INVALID'});
});
test('language sections filter by format and share inventory with generic sections', () => {
 const questions = [
   { ...q('g1'), sectionType: 'grammar' }, { ...q('g2'), sectionType: 'grammar' },
   { ...q('v1'), sectionType: 'vocabulary' }, { ...q('v2'), sectionType: 'vocabulary' },
 ];
 const grammar = { ...section(2), section_type: 'grammar' };
 const selection = selectBankQuestions({ questions, sections: [section(2), grammar], seed: 'language-formats' });
 assert.deepEqual(selection.questions.map(item => item.sectionType), ['vocabulary', 'vocabulary', 'grammar', 'grammar']);
 assert.throws(() => selectBankQuestions({ questions, sections: [grammar, { ...grammar, count: 1 }], seed: 'x' }), { code: 'PF_BANK_SHORTAGE' });
 assert.throws(() => selectBankQuestions({ questions, sections: [section(3), grammar], seed: 'x' }), { code: 'PF_BANK_SHORTAGE' });
});
test('overlap constraints require explicit reason and are preserved in compliance',()=>{
 const questions=[q('one',['group']),q('two',['group'])];
 assert.throws(()=>selectBankQuestions({questions,sections:[section(2)],seed:'x'}),{code:'SELECTION_REVIEW_REQUIRED'});
 assert.throws(()=>selectBankQuestions({questions,sections:[section(2)],seed:'x',resolutions:[{groupId:'group',reason:'short'}]}),{code:'SELECTION_REVIEW_REQUIRED'});
 const r=selectBankQuestions({questions,sections:[section(2)],seed:'x',resolutions:[{groupId:'group',reason:'Two complementary reasoning tasks for this revision test'}]});assert.equal(r.resolutions.length,1);
});
test('chapter coverage honors section scope and text-only selection', () => {
 const nutrition = { ...q('nutrition'), chapter: 'Nutrition' };
 const visual = { ...q('visual'), chapter: 'Respiration' };
 visual.document.assets = [{ role: 'student' }];
 const respiration = { ...q('respiration'), chapter: 'Respiration' };
 const spec = {
  questions: [nutrition, visual, respiration], seed: 'two-chapters',
  sections: [section(1), { ...section(1), chapters: ['Nutrition','Respiration'] }],
  requiredChapters: ['Nutrition', 'Respiration'], includeImageQuestions: false,
 };
 const selected = selectBankQuestions(spec);
 assert.deepEqual(selected.questions.map(question => question.id), ['nutrition', 'respiration']);
 assert.deepEqual(Object.entries(selected.distribution.chapters), [['Nutrition', 1], ['Respiration', 1]]);
 assert.equal(selected.distribution.image_questions, 0);
 assert.throws(() => selectBankQuestions({ ...spec, questions: [nutrition, { ...q('nutrition-two'), chapter: 'Nutrition' }, visual] }), { code: 'PF_CHAPTER_SHORTAGE' });
 assert.throws(() => selectBankQuestions({ ...spec, sections: [{ ...section(1), chapters: ['Nutrition','Respiration'] }] }), { code: 'PF_CHAPTER_SHORTAGE' });
 const withFigures = selectBankQuestions({ ...spec, includeImageQuestions: true });
 assert.deepEqual(withFigures.questions.map(question => question.id), ['nutrition', 'visual']);
 assert.equal(withFigures.distribution.image_questions, 1);
 assert.throws(() => selectBankQuestions({ ...spec, includeImageQuestions: true, questions: [nutrition, respiration] }), { code: 'PF_IMAGE_SHORTAGE' });
 const competing = { ...q('visual-nutrition'), chapter: 'Nutrition' };
 competing.document.assets = [{ role: 'student' }];
 assert.throws(() => selectBankQuestions({ ...spec, includeImageQuestions: true,
   questions: [competing, respiration, { ...nutrition, pedagogical_type: 'VSA' }],
   sections: [{ ...section(1), question_type: 'VSA' }, spec.sections[1]],
 }), { code: 'PF_IMAGE_SHORTAGE' });
});
test('full bank import, replay, all visuals, tenant scope, frozen paper, review state, RLS and future classes',async()=>{
 const db=new PGlite();
 try{
  await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE TABLE schools(id integer PRIMARY KEY,is_active boolean,name text);INSERT INTO schools VALUES(1,true,'Nutrition School'),(2,true,'School Two'),(3,true,'School Three');CREATE TABLE users(id uuid PRIMARY KEY);INSERT INTO users VALUES('${userId}');
    CREATE TABLE school_settings(school_id integer, key text, value text, PRIMARY KEY(school_id,key));
    INSERT INTO school_settings VALUES(1,'school_name','Default School Name'),(2,'school_name','Research & Learning School');
    CREATE TABLE generated_papers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),school_id int,subject_id text NOT NULL,total_marks int NOT NULL,sections jsonb NOT NULL,subject text,class_level text,exam_name text,title text NOT NULL,blueprint jsonb,questions jsonb,compliance jsonb,status text,created_by text NOT NULL,created_at text NOT NULL);
    CREATE TABLE audit_logs(school_id int,user_id uuid,action text,entity text,entity_id text,details jsonb);
    CREATE FUNCTION pg_advisory_xact_lock(integer,integer) RETURNS void LANGUAGE SQL AS 'SELECT';`);
  await db.exec(await fs.readFile(new URL('../migrations/20261117_paperforge_reusable_banks.sql',import.meta.url),'utf8'));
  const sql=sqlFor(db),objects=new Map(),store={bucket:'private-test',prefix:'staging/test',putImmutable:async(k,v)=>{const prior=objects.get(k);if(prior)assert.deepEqual(prior,v);objects.set(k,v);},read:async k=>objects.get(k),head:async k=>({ContentLength:objects.get(k)?.length}),downloadUrl:async k=>`https://private.example/${k}?short=1`};
  const bundlePath=process.env.QUESTION_BANK_ACCEPTANCE_ZIP||'/Users/bhanureddy/Desktop/Telangana Class 10 Textbooks - English Medium/_work/10_biology_ch01_nutrition/output/NEXMAXX_Class10_Biology_Chapter1_Nutrition_Review_Bundle.zip';
  const files=readBundleZip(await fs.readFile(bundlePath)),bundle=await adaptBundle(files),params={sql,store,bundle,files,operator:'isolated test fixture',schoolIds:[1,2]};
  const first=await importPaperForgeBank(params);assert.equal(first.questions,100);assert.equal(first.assets,20);assert.equal(first.schools,2);assert.equal(first.humanApproved,0);
  const replay=await importPaperForgeBank(params);assert.equal(replay.replayed,true);assert.equal(replay.bankId,first.bankId);assert.equal(objects.size,21);
  const service=createPaperForgeBankService(sql,{storeFactory:()=>store});assert.equal((await service.list(1)).length,1);assert.equal((await service.list(3)).length,0);
  const groups=new Map();for(const r of bundle.records)for(const g of r.document.metadata.bank.selectionConstraints)groups.set(g.group_id,{groupId:g.group_id,reason:'Synthetic test coverage of all visual questions; not human academic approval'});
  const b=(await service.list(1))[0],input={subject:b.subject,class_level:'Class 10',title:'Nutrition test fixture',blueprint:{source:'question_bank',question_bank:{bankId:b.id},class_level:'10',board:b.board,language:b.language,selection_resolutions:[...groups.values()],sections:[{...section(30,2),subject:b.subject,chapters:[b.chapter],question_type:'SA'},{...section(15,5),subject:b.subject,chapters:[b.chapter],question_type:'LA'}]}};
  assert.equal(b.image_question_count,10);
  assert.equal(b.formats.reduce((sum, format) => sum + format.with_images, 0),10);
  await assert.rejects(()=>service.generate({schoolId:3,userId,key:'fixture-key-001',input}),{code:'PF_BANK_NOT_FOUND'});
  await assert.rejects(()=>service.generate({schoolId:1,userId,key:'fixture-key-001',input:{...input,class_level:'Class 5'}}),{code:'PF_BANK_CONTEXT_MISMATCH'});
  const paper=await service.generate({schoolId:1,userId,key:'fixture-key-001',input});assert.equal(paper.questions.length,45);assert.equal(paper.compliance.academic_review,'pending');assert.equal(paper.questions.filter(q=>q.assets.length).length,10);
  const again=await service.generate({schoolId:1,userId,key:'fixture-key-001',input});assert.equal(again.id,paper.id);
  await assert.rejects(()=>service.generate({schoolId:1,userId,key:'fixture-key-001',input:{...input,title:'Changed'}}),{code:'PF_REQUEST_CONFLICT'});
  const altered = { ...input, blueprint: { ...input.blueprint, include_image_questions: false, sections: [
   { ...input.blueprint.sections[0], count: 1, source_marks_per_question: 2, marks_per_question: 1.5, choice: { type: 'external', count: 1 } },
   { ...section(1), subject: b.subject, chapters: [b.chapter], source_marks_per_question: 1, marks_per_question: 0.5, choice: { type: 'internal', count: 1 } },
  ] } };
  const optionalPaper = await service.generate({ schoolId: 1, userId, key: 'option-fixture-001', input: altered });
  assert.equal(Number(optionalPaper.total_marks), 2);
  assert.deepEqual(optionalPaper.compliance.achieved, { total_marks: 2, question_count: 4, answer_count: 2 });
  const optionalPrint = await service.print({ schoolId: 1, paper: optionalPaper, userId });
  const optionalKey = await service.print({ schoolId: 1, paper: optionalPaper, userId, teacherKey: true });
  assert.match(optionalPrint, /Section A · SA \(1.5 marks\)/);
  assert.match(optionalPrint, /Section B · MCQ \(0.5 marks\)/);
  assert.match(optionalPrint, /Answer any 1 of the 2 questions/);
  assert.match(optionalPrint, /<b>3\(a\)\.<\/b>/);
  assert.match(optionalPrint, /<p class="choice-divider">OR<\/p>/);
  assert.match(optionalPrint, /<b>3\(b\)\.<\/b>/);
  assert.match(optionalPrint, /\[0.5\]/);
  assert.doesNotMatch(optionalPrint, /Source rubric/);
  assert.match(optionalKey, /Source rubric is out of 2.*1\.5 exam marks/);
  const student=await service.print({schoolId:1,paper,userId}),teacher=await service.print({schoolId:1,paper,userId,teacherKey:true});
  assert.equal((student.match(/<img /g)||[]).length,10);assert.equal((teacher.match(/<img /g)||[]).length,10);
  for (const html of [student, teacher]) assert.doesNotMatch(html, /Draft preview|Academic approval pending/i);
  assert.doesNotMatch(student,/Teacher key|private\.example/);assert.match(teacher,/Teacher key · Restricted/);
  assert.match(student, /<p class="school">Nutrition School<\/p>/);
  const encoded = html => Array.from(html.matchAll(/<img src="data:image\/png;base64,([^"]+)"/g), match => match[1]);
  const originalBytes = role => new Set([...objects].filter(([key]) => key.includes(`/${role}/`)).map(([, bytes]) => bytes.toString('base64')));
  assert.equal(encoded(student).length,10); assert.ok(encoded(student).every(bytes => originalBytes('student').has(bytes)));
  assert.equal(encoded(teacher).length,10); assert.ok(encoded(teacher).every(bytes => originalBytes('teacher').has(bytes)));
  const asset=paper.questions.flatMap(q=>q.assets).find(a=>a.role==='student');assert.ok((await service.figure({schoolId:1,paper,assetId:asset.assetId})).url.startsWith('https:'));
  await assert.rejects(()=>service.figure({schoolId:2,paper,assetId:asset.assetId}),{code:'PF_PAPER_NOT_FOUND'});
  await assert.rejects(()=>db.exec(`UPDATE paperforge_bank_questions SET marks=999`),/immutable/);
  await assert.rejects(()=>db.exec(`UPDATE generated_papers SET questions='[]'`),/frozen/);
  await db.exec('SET ROLE anon');await assert.rejects(()=>db.exec('SELECT * FROM paperforge_bank_questions'),/permission denied/);await db.exec('RESET ROLE');
  // A future class is stored and selected by context, without any Class 10 branch.
  const future=structuredClone(bundle);future.packageId='synthetic-class-5-fixture';future.packageHash=crypto.createHash('sha256').update('future').digest('hex');future.source.class=5;
  const fifth=await importPaperForgeBank({...params,bundle:future,schoolIds:[2]});assert.equal(fifth.questions,100);assert.equal((await service.list(2)).length,2);assert.ok((await service.list(2)).some(b=>b.class_level==='5'));
  const second = structuredClone(bundle);
  second.packageId = 'synthetic-second-chapter-fixture';
  second.packageHash = crypto.createHash('sha256').update('second-chapter').digest('hex');
  second.source.chapter.title = 'Respiration (test fixture)';
  const other = await importPaperForgeBank({ ...params, bundle: second, schoolIds: [2] });
  const page = await service.list(2, { limit: 1, offset: 1 });
  assert.equal(page.length, 1);
  assert.notEqual(page[0].id, (await service.list(2, { limit: 1 }))[0].id);
  const multi = { ...input, blueprint: { ...input.blueprint,
   question_bank: { bankIds: [b.id, other.bankId] }, duration_minutes: 75, include_image_questions: true,
   sections: [input.blueprint.sections[0], { ...input.blueprint.sections[0], chapters: [second.source.chapter.title] }],
  } };
  await assert.rejects(() => service.generate({ schoolId: 1, userId, key: 'combined-fixture', input: multi }), { code: 'PF_BANK_NOT_FOUND' });
  await assert.rejects(() => service.generate({ schoolId: 2, userId, key: 'wrong-grade-fixture', input: {
   ...multi, blueprint: { ...multi.blueprint, question_bank: { bankIds: [b.id, fifth.bankId] } },
  } }), { code: 'PF_BANK_CONTEXT_MISMATCH' });
  const combined = await service.generate({ schoolId: 2, userId, key: 'combined-fixture', input: multi });
  assert.equal(combined.questions.length, 60);
  assert.deepEqual(combined.compliance.distribution.chapters, { Nutrition: 30, [second.source.chapter.title]: 30 });
  assert.equal(combined.compliance.banks.length, 2);
  assert.equal(new Set(combined.questions.map(question => question.source_bank_id)).size, 2);
  assert.equal((await service.generate({ schoolId: 2, userId, key: 'combined-fixture', input: multi })).id, combined.id);
  const otherFigure = combined.questions.find(question => question.source_bank_id === other.bankId && question.assets.length).assets.find(a => a.role === 'student');
  assert.ok((await service.figure({ schoolId: 2, paper: combined, assetId: otherFigure.assetId })).url.includes('/student/'));
  const studentCombined = await service.print({ schoolId: 2, paper: combined, userId });
  const teacherCombined = await service.print({ schoolId: 2, paper: combined, userId, teacherKey: true });
  assert.match(studentCombined, /75 minutes/);
  assert.match(studentCombined, /120 marks/);
  assert.match(studentCombined, /Section B/);
  assert.match(studentCombined, /<p class="school">Research &amp; Learning School<\/p>/);
  assert.doesNotMatch(studentCombined, /Nutrition School/);
  assert.match(studentCombined, /<p class="stem"><b>1\.<\/b><span class="prompt">/);
  assert.equal((studentCombined.match(/<img /g) || []).length, combined.compliance.distribution.image_questions);
  assert.doesNotMatch(studentCombined, /<figure class="teacher">/);
  assert.match(teacherCombined, /<figure class="teacher">/);
  const textOnly = await service.generate({ schoolId: 2, userId, key: 'text-only-fixture', input: {
   ...multi, blueprint: { ...multi.blueprint, include_image_questions: false, sections: multi.blueprint.sections.map(s => ({ ...s, count: 20 })) },
  } });
  assert.equal(textOnly.questions.length, 40);
  assert.ok(textOnly.questions.every(question => !question.assets.some(asset => asset.role === 'student')));
  assert.doesNotMatch(await service.print({ schoolId: 2, paper: textOnly, userId }), /<img /);
  const mixedBlueprint = { ...multi.blueprint, difficulty_mode: 'MIXED',
   sections: multi.blueprint.sections.map(s => ({ ...s, count: 5 })),
  };
  await assert.rejects(() => service.generate({ schoolId: 2, userId, key: 'mixed-sa-fixture', input: { ...multi, blueprint: mixedBlueprint } }),
   { code: 'PF_DIFFICULTY_SHORTAGE', message: /No eligible easy questions/ });
  const mixedInput = { ...multi, blueprint: { ...mixedBlueprint, sections: [
   ...mixedBlueprint.sections, { ...section(3), subject: b.subject, chapters: [b.chapter] },
  ] } };
  const mixed = await service.generate({ schoolId: 2, userId, key: 'mixed-fixture', input: mixedInput });
  assert.equal(mixed.blueprint.difficulty_mode, 'MIXED');
  assert.deepEqual(new Set(mixed.questions.map(question => question.difficulty)), new Set(['EASY', 'MEDIUM', 'HARD']));
  assert.deepEqual(mixed.compliance.achieved, { total_marks: 23, question_count: 13, answer_count: 13 });
  assert.equal((await service.generate({ schoolId: 2, userId, key: 'mixed-fixture', input: mixedInput })).id, mixed.id);
  await db.exec(`
    CREATE TABLE classes(id uuid PRIMARY KEY,school_id int,name text,deleted_at timestamptz);
    CREATE TABLE subjects(id uuid PRIMARY KEY,school_id int,name text,deleted_at timestamptz);
    CREATE TABLE academic_years(id uuid PRIMARY KEY);
  `);
  await db.exec(await fs.readFile(new URL('../migrations/20261120_paperforge_templates.sql', import.meta.url), 'utf8'));
  const [topicBackfill] = await sql`SELECT
    (SELECT count(*)::int FROM paperforge_bank_topics WHERE bank_id=${b.id}) AS topics,
    (SELECT count(*)::int FROM paperforge_bank_question_topics WHERE bank_id=${b.id}) AS questions`;
  assert.deepEqual(topicBackfill, { topics: 18, questions: 100 });
 } finally{await db.close();}
});
