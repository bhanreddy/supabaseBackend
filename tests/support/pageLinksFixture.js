import fs from 'node:fs';
import { createFixture,createSql,document,authorId,secondAuthorId,yearId } from './authoringFixture.js';
import { createAssignmentControlService } from '../../services/curriculum/assignmentControlService.js';
import { createCurriculumAuthoringService } from '../../services/curriculum/curriculumAuthoringService.js';
import { createBookAuthoringService } from '../../services/curriculum/bookAuthoringService.js';

export const mapping = JSON.parse(fs.readFileSync(new URL('../../fixtures/nexmaxx/class-3-maths.json',import.meta.url)));
export const teacher = {schoolId:1, roles:['teacher'],person_id:crypto.randomUUID()};
export const section = crypto.randomUUID(), subject = crypto.randomUUID();
export const selection = {class_section_id:section,subject_id:subject,code:'NX3M42'};

export async function fixture(database) {
  const db=await createFixture(database),sql=createSql(db),authoring=createCurriculumAuthoringService(sql),books=createBookAuthoringService(sql);
  const product=await authoring.createProduct({code:'NX',name:'NEXMAXX Test',boardOrFramework:'NEX',actorId:authorId});
  const version=await authoring.createVersion({productId:product.id,major:1,minor:0,patch:0,actorId:authorId});
  const offering=await authoring.createOffering(version.id,{standardGradeLevel:'GRADE_3',canonicalSubjectCode:'MATH',canonicalSubjectName:'Mathematics',actorId:authorId});
  const unit=await authoring.createUnit(offering.id,{code:'U1',title:'Numbers',actorId:authorId});
  const chapter=await authoring.createChapter(unit.id,{code:'C1',title:'Subtraction',actorId:authorId});
  const bookId=crypto.randomUUID();
  const bookDocument={bookSchemaVersion:1,title:'NEXMAXX • Class 3 Maths',language:'en',bookType:'TEXTBOOK',edition:'Test 1',chapterIds:[chapter.id],
    settings:{dimensions:{widthPt:595.28,heightPt:841.89},margins:{topPt:36,bottomPt:36,insidePt:42,outsidePt:36},bleed:{topPt:9,bottomPt:9,leftPt:9,rightPt:9}}};
  const book=await books.create({id:bookId,curriculumVersionId:version.id,offeringId:offering.id,document:bookDocument,actorId:authorId,idempotencyKey:'create-test-book'});
  await db.exec(`
    ALTER TABLE curriculum_master_lessons ADD description text, ADD lesson_type text, ADD estimated_minutes int,
      ADD teacher_guidance text, ADD student_summary text, ADD prerequisite_notes text, ADD is_optional boolean, ADD metadata jsonb;
    CREATE TABLE curriculum_activities (id uuid, title text, instructions text);
    CREATE TABLE curriculum_competencies (id uuid default gen_random_uuid(),code text,name text);
    CREATE TABLE curriculum_lesson_activities (lesson_id uuid, activity_id uuid, sequence int);
    CREATE TABLE curriculum_lesson_competencies (lesson_id uuid, competency_id uuid);
    CREATE TABLE curriculum_lesson_resources (lesson_id uuid, resource_id uuid);
    CREATE TABLE curriculum_lesson_assessments (lesson_id uuid, assessment_id uuid);
    CREATE TABLE curriculum_lesson_objectives (lesson_id uuid, objective_id uuid);
    CREATE TABLE competencies (id uuid,school_id int,code text,status text,deleted_at timestamp);
    CREATE TABLE competency_prerequisites (school_id int, competency_id uuid,prerequisite_competency_id uuid,dependency_type text,is_active boolean);
    CREATE TABLE school_settings (school_id int,key text,value text);
    CREATE TABLE persons (id uuid,display_name text,first_name text,last_name text);
    CREATE TABLE staff (id uuid,person_id uuid,staff_code text,school_id int,deleted_at timestamp);
    CREATE TABLE classes (id uuid default gen_random_uuid(),school_id int,code text,name text,deleted_at timestamp);
    CREATE TABLE sections (LIKE classes INCLUDING DEFAULTS);
    CREATE TABLE subjects (LIKE classes INCLUDING DEFAULTS);
    CREATE TABLE class_sections (id uuid,school_id int,class_id uuid,section_id uuid,academic_year_id uuid,deleted_at timestamp);
    CREATE TABLE class_subjects (class_section_id uuid,subject_id uuid,teacher_id uuid,school_id int,deleted_at timestamp);
    CREATE TABLE timetable_slots (LIKE class_subjects,academic_year_id uuid);
    INSERT INTO persons VALUES ('${teacher.person_id}','Teacher');
    INSERT INTO staff VALUES (gen_random_uuid(),'${teacher.person_id}','T',1);
    INSERT INTO classes VALUES (DEFAULT,1,'C3','Class 3');
    INSERT INTO sections VALUES (DEFAULT,1,'A','A');
    INSERT INTO subjects VALUES ('${subject}',1,'MATHS','Mathematics');
    INSERT INTO class_sections SELECT '${section}',1,c.id,s.id,'${yearId}' FROM classes c,sections s;
    INSERT INTO class_subjects SELECT '${section}','${subject}',id,1 FROM staff;
  `);
  for(const skill of mapping.skills) {
    await sql`INSERT INTO curriculum_competencies(code,name) VALUES (${skill.code},${skill.title})`;
    await sql`INSERT INTO competencies VALUES (gen_random_uuid(),1,${skill.code},'active')`;
  }
  await sql`INSERT INTO competency_prerequisites SELECT 1,c.id,p.id,'HARD',true FROM competencies c,competencies p
    WHERE c.code='NX-M3-REGROUP' AND p.code='NX-M3-PV'`;
  const layout={layoutSchemaVersion:1,bookId,chapterId:chapter.id,pages:[],elements:{},blockPresentation:{}};
  const content=structuredClone(document);
  Object.assign(content.config,{grade:3,title:'Subtraction',theme:'Regrouping',learningOutcomes:['Regroup tens'],concepts:['Place value']});
  content.sections[0].blockIds=[];
  for(const [i,page] of mapping.pages.entries()) {
    const a=mapping.activities[i],blockId=page.activities[0].blockId,element='element-'+i;
    const [lesson]=await sql`INSERT INTO curriculum_master_lessons(chapter_id,stable_lesson_id,code,title,sequence)
      VALUES (${chapter.id},${page.lessonId},${page.code},${page.lessonTitle},${i+1}) RETURNING id`;
    await sql`INSERT INTO curriculum_activities VALUES (${a.id},${a.title},${a.instructions})`;
    await sql`INSERT INTO curriculum_lesson_activities VALUES (${lesson.id},${a.id},1)`;
    await sql`INSERT INTO curriculum_lesson_competencies SELECT ${lesson.id},id FROM curriculum_competencies`;
    content.sections[0].blockIds.push(blockId);
    content.blocks[blockId]={...document.blocks['block-1'],id:blockId,semanticContent:{title:a.title,items:[a.instructions]}};
    layout.pages.push({id:page.pageId,pageIndex:i,displayNumber:page.displayNumber,elementIds:[element],settings:{}});
    layout.elements[element]={id:element,pageId:page.pageId,semanticBlockId:blockId,transform:{x:42,y:36,width:400,height:100,rotation:0,zIndex:1},style:{},settings:{}};
  }
  const saved=await books.saveSnapshot({bookId,chapterId:chapter.id,document:content,layout,contentBase:{revision:0,edit_version:0,checksum:null},
    layoutBase:{revision:0,checksum:null},actorId:authorId,idempotencyKey:'publish-snapshot-request-1'});
  const input={bookId,base:{revision:book.revision,checksum:book.checksum},actorId:authorId,mapping,idempotencyKey:'import-mapping-1'};
  async function publish() {
    await authoring.submitChapterRevision({chapterId:chapter.id,revision:saved.content.revision,actorId:authorId});
    await authoring.approveChapterRevision({chapterId:chapter.id,revision:saved.content.revision,actorId:secondAuthorId});
    await authoring.submitForReview(version.id,authorId);
    await authoring.addReview(version.id,{reviewType:'ACADEMIC',status:'APPROVED',reviewerId:secondAuthorId});
    await authoring.approveVersion(version.id,secondAuthorId);
    return authoring.publishVersion(version.id,{publishedBy:secondAuthorId});
  }
  async function assign() {
    return createAssignmentControlService(sql).change({schoolId:1,academicYearId:yearId,productId:product.id,
      targetVersionId:version.id,operation:'ASSIGN',expectedRevision:0,reason:'Test only',actorId:authorId,idempotencyKey:'test-assignment'});
  }
  return {db,sql,books,authoring,version,product,book,input,publish,assign};
}
