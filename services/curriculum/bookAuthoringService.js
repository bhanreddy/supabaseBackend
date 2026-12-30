import { validateBookLinks } from './pageLinks.js';
import { createCurriculumAuthoringService,resolvePlatformActor,writeAudit } from './curriculumAuthoringService.js';
import { checksumOf } from './chapterFrameworkSchema.js';
import { BookDocumentSchema,ChapterLayoutSchema,parseArtifact,verifyLayoutContent } from './bookLayoutSchema.js';
import { authoringError as fail,reserveReceipt,requireBase } from './authoringReceipt.js';

async function editableVersion(tx,id){
  const [version]=await tx`SELECT id,status FROM public.curriculum_versions WHERE id=${id} FOR UPDATE`;
  if(!version)throw fail(404,'VERSION_NOT_FOUND','Curriculum version not found');
  if(!['DRAFT','CHANGES_REQUESTED'].includes(version.status))throw fail(409,'CURRICULUM_VERSION_IMMUTABLE','Create or reopen a draft version before changing this book');
}
function transactionFacade(tx){
  const executor=(strings,...values)=>tx(strings,...values);executor.json=tx.json;executor.begin=fn=>fn(tx);return executor;
}
export function createBookAuthoringService(sql){
  async function writeBook(tx,book,document,actor,requestId){
    const chapters=await tx`SELECT ch.id FROM public.curriculum_master_chapters ch JOIN public.curriculum_master_units u ON u.id=ch.unit_id
      WHERE u.offering_id=${book.offering_id} AND ch.id=ANY(${document.chapterIds}::uuid[])`;
    if(chapters.length!==document.chapterIds.length)throw fail(422,'BOOK_CHAPTER_NOT_IN_OFFERING','Every book chapter must belong to its grade/subject offering');
    await validateBookLinks(tx, book.id, document, undefined, book.document?.settings?.pageLinks);
    const checksum=checksumOf(document),revision=book.revision+1;
    // Retain existing membership rows: layout history references them.
    await tx`WITH ordered AS (SELECT master_chapter_id,row_number() OVER(ORDER BY master_chapter_id)::int AS n
      FROM public.curriculum_book_chapters WHERE book_id=${book.id}) UPDATE public.curriculum_book_chapters c
      SET sequence=1000000+ordered.n,is_active=false FROM ordered WHERE c.book_id=${book.id} AND c.master_chapter_id=ordered.master_chapter_id`;
    for(const [sequence,chapterId] of document.chapterIds.entries())await tx`INSERT INTO public.curriculum_book_chapters(book_id,master_chapter_id,sequence,is_active)
      VALUES(${book.id},${chapterId},${sequence},true) ON CONFLICT(book_id,master_chapter_id) DO UPDATE SET sequence=EXCLUDED.sequence,is_active=true`;
    await tx`UPDATE public.curriculum_books SET title=${document.title},language=${document.language},book_type=${document.bookType},edition=${document.edition},
      document=${tx.json(document)},revision=${revision},checksum=${checksum},updated_at=now() WHERE id=${book.id}`;
    await tx`INSERT INTO public.curriculum_book_revisions(book_id,revision,document,checksum,actor_internal_user_id,request_id)
      VALUES(${book.id},${revision},${tx.json(document)},${checksum},${actor.internalUserId},${requestId||null})`;
    await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_BOOK_SAVED',entityType:'BOOK',entityId:book.id,afterState:{revision,checksum},requestId});
    return {id:book.id,revision,checksum,document};
  }
  return {
    async create({id,curriculumVersionId,offeringId,document,actorId,requestId,idempotencyKey}){
      const actor=await resolvePlatformActor(sql,actorId),parsed=parseArtifact(BookDocumentSchema,document);
      return sql.begin(async tx=>{
        const receipt=await reserveReceipt(tx,actor.internalUserId,'book.create',idempotencyKey,{id:id||null,curriculumVersionId,offeringId,document:parsed});if(receipt.replay)return receipt.replay;
        await editableVersion(tx,curriculumVersionId);
        const [offering]=await tx`SELECT id FROM public.curriculum_offerings WHERE id=${offeringId} AND curriculum_version_id=${curriculumVersionId}`;
        if(!offering)throw fail(404,'OFFERING_NOT_FOUND','Offering not found in this version');
        const [book]=await tx`INSERT INTO public.curriculum_books(id,curriculum_version_id,offering_id,title,language,book_type,edition,revision,checksum,document,created_by_internal_user_id)
          VALUES(COALESCE(${id||null}::uuid,gen_random_uuid()),${curriculumVersionId},${offeringId},${parsed.title},${parsed.language},${parsed.bookType},${parsed.edition},1,${checksumOf(parsed)},${tx.json(parsed)},${actor.internalUserId}) RETURNING *`;
        // writeBook creates revision 1, including ordered membership and history.
        const result=await writeBook(tx,{...book,revision:0},parsed,actor,requestId);
        await tx`UPDATE public.curriculum_versions SET publication_profile='BOOK' WHERE id=${curriculumVersionId}`;
        return receipt.finish({...result,curriculum_version_id:curriculumVersionId,offering_id:offeringId});
      });
    },
    async list(versionId,{offset=0}={}){
      const start=Number(offset);if(!Number.isSafeInteger(start)||start<0||start>10000)throw fail(400,'INVALID_PAGE','Invalid library page');
      const rows=await sql`SELECT id,title,language,book_type,edition,revision,checksum,offering_id FROM public.curriculum_books WHERE curriculum_version_id=${versionId} ORDER BY title,id LIMIT 51 OFFSET ${start}`;
      return {items:rows.slice(0,50),next_offset:rows.length>50?start+50:null};
    },
    async load(bookId){
      const [book]=await sql`SELECT id,curriculum_version_id,offering_id,revision,checksum,document FROM public.curriculum_books WHERE id=${bookId}`;
      if(!book)throw fail(404,'BOOK_NOT_FOUND','Book not found');
      return book;
    },
    async pageLinks({bookId, mapping, base, actorId, requestId, idempotencyKey, dryRun = false}) {
      const actor = await resolvePlatformActor(sql, actorId);
      const book = await this.load(bookId);
      return sql.begin(async tx => {
        const receipt = dryRun ? null : await reserveReceipt(tx, actor.internalUserId,
          'book.page-links', idempotencyKey, {bookId, mapping, base});
        if (receipt?.replay) return receipt.replay;
        await editableVersion(tx, book.curriculum_version_id);
        const [locked] = await tx`SELECT * FROM public.curriculum_books WHERE id=${bookId} FOR UPDATE`;
        requireBase(base, {revision:locked.revision, checksum:locked.checksum}, 'BOOK');
        const document = {...locked.document, settings:{...locked.document.settings, pageLinks:mapping}};
        const unchanged = checksumOf(document) === locked.checksum;
        if (dryRun || unchanged) {
          await validateBookLinks(tx, bookId, document, undefined, locked.document.settings.pageLinks);
          if (dryRun) return {valid:true, pages:mapping.pages.length, activities:mapping.activities.length, skills:mapping.skills.length};
          return receipt.finish({id:bookId, revision:locked.revision, checksum:locked.checksum, document});
        }
        return receipt.finish(await writeBook(tx, locked, document, actor, requestId));
      });
    },
    async save({bookId,document,base,actorId,requestId,idempotencyKey}){
      const actor=await resolvePlatformActor(sql,actorId),parsed=parseArtifact(BookDocumentSchema,document);
      const book=await this.load(bookId);
      return sql.begin(async tx=>{
        const receipt=await reserveReceipt(tx,actor.internalUserId,'book.save',idempotencyKey,{bookId,document:parsed,base});if(receipt.replay)return receipt.replay;
        await editableVersion(tx,book.curriculum_version_id);
        const [locked]=await tx`SELECT * FROM public.curriculum_books WHERE id=${bookId} FOR UPDATE`;
        requireBase(base,{revision:locked.revision,checksum:locked.checksum},'BOOK');
        if (locked.document.settings.pageLinks && parsed.settings.pageLinks === undefined)
          throw fail(409,'PAGE_LINKS_MISSING','Reload the textbook and preserve its existing page links');
        if(checksumOf(parsed)===locked.checksum)return receipt.finish({id:bookId,revision:locked.revision,checksum:locked.checksum,document:parsed});
        return receipt.finish(await writeBook(tx,locked,parsed,actor,requestId));
      });
    },
    async saveSnapshot({bookId,chapterId,document,layout,contentBase,layoutBase,actorId,requestId,idempotencyKey}){
      const actor=await resolvePlatformActor(sql,actorId),parsed=parseArtifact(ChapterLayoutSchema,layout);
      if(parsed.bookId!==bookId||parsed.chapterId!==chapterId)throw fail(422,'INVALID_LAYOUT_IDENTITY','Layout identity must match its book and chapter');
      const book=await this.load(bookId);
      return sql.begin(async tx=>{
        const receipt=await reserveReceipt(tx,actor.internalUserId,'book.snapshot.save',idempotencyKey,{bookId,chapterId,document,layout:parsed,contentBase,layoutBase});if(receipt.replay)return receipt.replay;
        await editableVersion(tx,book.curriculum_version_id);
        const [membership]=await tx`SELECT master_chapter_id FROM public.curriculum_book_chapters WHERE book_id=${bookId} AND master_chapter_id=${chapterId} AND is_active FOR UPDATE`;
        if(!membership)throw fail(404,'BOOK_CHAPTER_NOT_FOUND','Chapter not found in this book');
        const [latest]=await tx`SELECT id,revision,checksum,content_checksum FROM public.curriculum_layout_revisions WHERE book_id=${bookId} AND master_chapter_id=${chapterId} ORDER BY revision DESC LIMIT 1`;
        requireBase(layoutBase,{revision:latest?.revision||0,checksum:latest?.checksum||null},'LAYOUT');
        const content=await createCurriculumAuthoringService(transactionFacade(tx)).saveChapterDocument({chapterId,curriculumVersionId:book.curriculum_version_id,document,base:contentBase,actorId,requestId,idempotencyKey});
        const [savedDocument]=await tx`SELECT document FROM public.content_documents WHERE id=${content.id}`;
        verifyLayoutContent(parsed,savedDocument.document);
        const checksum=checksumOf(parsed);
        if(latest?.checksum===checksum&&latest.content_checksum===content.checksum)return receipt.finish({content,layout:{id:latest.id,revision:latest.revision,checksum}});
        const [saved]=await tx`INSERT INTO public.curriculum_layout_revisions(book_id,master_chapter_id,revision,layout_schema_version,layout,checksum,content_document_id,content_edit_version,content_checksum,actor_internal_user_id,request_id)
          VALUES(${bookId},${chapterId},${(latest?.revision||0)+1},${parsed.layoutSchemaVersion},${tx.json(parsed)},${checksum},${content.id},${content.edit_version},${content.checksum},${actor.internalUserId},${requestId||null}) RETURNING id,revision,checksum`;
        await writeAudit(tx,{internalUserId:actor.internalUserId,action:'CURRICULUM_LAYOUT_SAVED',entityType:'LAYOUT',entityId:saved.id,afterState:{book_id:bookId,chapter_id:chapterId,...saved},requestId});
        return receipt.finish({content,layout:saved});
      });
    },
    async loadSnapshot(bookId,chapterId){
      const [membership]=await sql`SELECT master_chapter_id FROM public.curriculum_book_chapters WHERE book_id=${bookId} AND master_chapter_id=${chapterId} AND is_active`;
      if(!membership)throw fail(404,'BOOK_CHAPTER_NOT_FOUND','Chapter not found in this book');
      const [layout]=await sql`SELECT * FROM public.curriculum_layout_revisions WHERE book_id=${bookId} AND master_chapter_id=${chapterId} ORDER BY revision DESC LIMIT 1`;
      const content=await createCurriculumAuthoringService(sql).getChapterDocument({chapterId});
      return {content,layout:layout?{id:layout.id,revision:layout.revision,checksum:layout.checksum,document:layout.layout,content_checksum:layout.content_checksum}:null};
    },
    async restoreMetadata({bookId,revision,base,actorId,requestId,idempotencyKey}){
      const [historical]=await sql`SELECT document FROM public.curriculum_book_revisions WHERE book_id=${bookId} AND revision=${revision}`;
      if(!historical)throw fail(404,'REVISION_NOT_FOUND','Book revision not found');
      return this.save({bookId,document:historical.document,base,actorId,requestId,idempotencyKey});
    },
    async restoreSnapshot({bookId,chapterId,revision,contentBase,layoutBase,actorId,requestId,idempotencyKey}){
      const [historical]=await sql`SELECT l.layout,e.document FROM public.curriculum_layout_revisions l
        JOIN public.content_document_edits e ON e.content_document_id=l.content_document_id AND e.edit_version=l.content_edit_version AND e.checksum=l.content_checksum
        WHERE l.book_id=${bookId} AND l.master_chapter_id=${chapterId} AND l.revision=${revision}`;
      if(!historical)throw fail(404,'REVISION_NOT_FOUND','Paired chapter revision not found');
      return this.saveSnapshot({bookId,chapterId,document:historical.document,layout:historical.layout,contentBase,layoutBase,actorId,requestId,idempotencyKey});
    },
    async history(bookId,chapterId,{offset=0}={}){
      const start=Number(offset);if(!Number.isSafeInteger(start)||start<0||start>10000)throw fail(400,'INVALID_PAGE','Invalid history page');
      const rows=chapterId?await sql`SELECT l.id,l.revision,l.checksum,l.content_checksum,l.created_at,l.actor_internal_user_id,u.full_name AS author,
          jsonb_array_length(l.layout->'pages') AS page_count,(SELECT count(*)::int FROM jsonb_object_keys(l.layout->'elements')) AS element_count,
          (l.content_checksum IS DISTINCT FROM lead(l.content_checksum) OVER(ORDER BY l.revision DESC)) AS content_changed
          FROM public.curriculum_layout_revisions l LEFT JOIN public.internal_users u ON u.id=l.actor_internal_user_id WHERE l.book_id=${bookId} AND l.master_chapter_id=${chapterId} ORDER BY l.revision DESC LIMIT 51 OFFSET ${start}`:
        await sql`SELECT r.id,r.revision,r.checksum,r.created_at,r.actor_internal_user_id,u.full_name AS author,r.document->>'title' AS title,
          jsonb_array_length(r.document->'chapterIds') AS chapter_count FROM public.curriculum_book_revisions r LEFT JOIN public.internal_users u ON u.id=r.actor_internal_user_id WHERE r.book_id=${bookId} ORDER BY r.revision DESC LIMIT 51 OFFSET ${start}`;
      return {items:rows.slice(0,50),next_offset:rows.length>50?start+50:null};
    },
  };
}
