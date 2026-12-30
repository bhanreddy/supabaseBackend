import { validateBookLinks } from './pageLinks.js';
import {z} from 'zod';
import {QuestionSchema} from './resourceRevisionService.js';
import {validatePrintGeometry} from './printPreflight.js';
import { checksumOf,parseChapterFramework } from './chapterFrameworkSchema.js';
import { parseArtifact,BookDocumentSchema,ChapterLayoutSchema,verifyLayoutContent } from './bookLayoutSchema.js';
import { createR2ObjectStore } from '../content/r2ObjectStore.js';
import { authoringError as fail } from './authoringReceipt.js';
import {bankReleasePins} from '../questionBank/releaseService.js';
export function resourcePins(document,layouts=[]){
  const assets=new Map(),questions=new Map();
  const AssetPin=z.object({assetId:z.uuid(),revision:z.number().int().positive(),checksum:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
  const addAsset=pin=>{if(!pin)return;const parsed=AssetPin.safeParse(pin);if(!parsed.success)throw fail(422,'ASSET_PIN_INVALID','Every asset requires an exact identifier, positive revision and checksum');assets.set(`${pin.assetId}:${pin.revision}:${pin.checksum}`,pin);};
  for(const pin of document.assetReferences||[])addAsset(pin);
  for(const block of Object.values(document.blocks||{})){
    const content=block.semanticContent||{};
    if(content.illustrationAssetId&&!content.illustrationAssetRef)throw fail(422,'CURRICULUM_RELEASE_PREFLIGHT_FAILED','Illustrations require an explicit immutable asset revision');
    addAsset(content.illustrationAssetRef);
  }
  const walk=value=>{if(!value||typeof value!=='object')return;for(const [key,child] of Object.entries(value)){if(key==='assetRef')addAsset(child);else walk(child);}};
  walk(document.nativeContent);for(const layout of layouts)walk(layout);
  for(const pin of document.questionReferences||[])questions.set(`${pin.questionId}:${pin.revision}:${pin.checksum}`,pin);
  return {assets:[...assets.values()],questions:[...questions.values()]};
}

/** Object I/O runs before publication acquires transactional locks. Rechecking
 * the exact immutable pins inside seal prevents a changed draft using stale evidence. */
export async function verifyReleaseObjects(sql,versionId,{storeFactory=()=>createR2ObjectStore()}={}){
  const [version]=await sql`SELECT publication_profile,status FROM public.curriculum_versions WHERE id=${versionId}`;
  if(!version||['PUBLISHED','SUPERSEDED'].includes(version.status))return new Map();
  const documents=await sql`SELECT d.document FROM public.content_documents d JOIN public.curriculum_master_chapters ch ON ch.id=d.master_chapter_id
    JOIN public.curriculum_master_units u ON u.id=ch.unit_id JOIN public.curriculum_offerings o ON o.id=u.offering_id
    WHERE o.curriculum_version_id=${versionId} AND NOT EXISTS(SELECT 1 FROM public.content_documents newer WHERE newer.master_chapter_id=d.master_chapter_id AND newer.revision>d.revision)`;
  const layouts=await sql`SELECT l.layout FROM public.curriculum_layout_revisions l JOIN public.curriculum_books b ON b.id=l.book_id
    WHERE b.curriculum_version_id=${versionId} AND NOT EXISTS(SELECT 1 FROM public.curriculum_layout_revisions newer WHERE newer.book_id=l.book_id AND newer.master_chapter_id=l.master_chapter_id AND newer.revision>l.revision)`;
  const bankPins=await bankReleasePins(sql,versionId);
  const pins=[...(version.publication_profile==='BOOK'?documents.flatMap(row=>resourcePins(row.document,layouts.map(l=>l.layout)).assets):[]),...bankPins.assets];
  // Chapter-pinned reusable questions also carry companion assets.
  for(const document of version.publication_profile==='BOOK'?documents:[])for(const pin of resourcePins(document.document).questions){
    const [q]=await sql`SELECT document FROM public.curriculum_question_revisions WHERE question_id=${pin.questionId} AND revision=${pin.revision} AND checksum=${pin.checksum}`;
    if(q)pins.push(...(q.document.assets||[]));
  }
  const unique=new Map(pins.map(pin=>[`${pin.assetId}:${pin.revision}:${pin.checksum}`,pin])),verified=new Map();
  if(!unique.size)return verified;
  const store=storeFactory();
  for(const [key,pin] of unique){
    const [row]=await sql`SELECT bucket,storage_key,size_bytes,checksum FROM public.curriculum_asset_revisions WHERE asset_id=${pin.assetId} AND revision=${pin.revision} AND checksum=${pin.checksum}`;
    if(!row||row.bucket!==store.bucket)throw fail(422,'ASSET_REVISION_UNAVAILABLE','A referenced immutable asset revision is unavailable in this environment');
    const head=await store.head(row.storage_key);
    if(head.ContentLength!==row.size_bytes||head.Metadata?.sha256!==row.checksum)throw fail(422,'ASSET_OBJECT_INVALID','A referenced asset object has missing or inconsistent metadata');
    verified.set(key,{at:Date.now(),bucket:row.bucket,key:row.storage_key});
  }
  return verified;
}

export async function sealBookArtifacts(tx,versionId,selected,objectEvidence,{dryRun=false}={}){
  const [version]=await tx`SELECT publication_profile FROM public.curriculum_versions WHERE id=${versionId}`;
  if(version.publication_profile!=='BOOK') {
    for(const item of selected) {
      const pins=resourcePins(item.row.document);
      if(pins.assets.length||pins.questions.length) throw fail(422,'BOOK_PROFILE_REQUIRED','Versioned assets and questions require a book release with immutable resource pins');
    }
    return null;
  }
  const books=await tx`SELECT * FROM public.curriculum_books WHERE curriculum_version_id=${versionId} ORDER BY stable_book_id FOR UPDATE`;
  if(!books.length)throw fail(422,'CURRICULUM_RELEASE_PREFLIGHT_FAILED','A book publication requires centrally saved books');
  const documents=new Map(selected.map(item=>[item.chapter.id,item.row])),covered=new Set(),bookEntries=[],assetPins=new Map(),questionPins=new Map();
  const releaseCodes = new Set();
  for(const book of books){
    const document=parseArtifact(BookDocumentSchema,book.document);
    if(checksumOf(book.document)!==book.checksum)throw fail(422,'BOOK_CHECKSUM_INVALID','Stored book metadata checksum is inconsistent');
    const pageChapters = await validateBookLinks(tx, book.id, document, releaseCodes);
    const [offering] = pageChapters ? await tx`SELECT standard_grade_level,canonical_subject_code
      FROM curriculum_offerings WHERE id=${book.offering_id} AND curriculum_version_id=${versionId}` : [];
    if (pageChapters && !offering) throw fail(422,'BOOK_OFFERING_MISSING','Check the grade and subject of this book');
    const dimensions=document.settings.dimensions;
    if(!dimensions||![dimensions.widthPt,dimensions.heightPt].every(n=>Number.isFinite(n)&&n>0))throw fail(422,'PRINT_GEOMETRY_INVALID','Set valid book page dimensions before publication');
    const layouts=[],pages=new Set();
    for(const chapterId of document.chapterIds){
      const content=documents.get(chapterId);if(!content)throw fail(422,'BOOK_CONTENT_MISSING','Book chapter has no approved semantic revision');
      const [row]=await tx`SELECT * FROM public.curriculum_layout_revisions WHERE book_id=${book.id} AND master_chapter_id=${chapterId} ORDER BY revision DESC LIMIT 1`;
      if(!row||row.content_document_id!==content.id||row.content_edit_version!==content.edit_version||row.content_checksum!==content.checksum)throw fail(422,'LAYOUT_CONTENT_STALE','Save the chapter layout against its current approved semantic revision');
      const layout=parseArtifact(ChapterLayoutSchema,row.layout);verifyLayoutContent(layout,parseChapterFramework(content.document));
      if(checksumOf(row.layout)!==row.checksum)throw fail(422,'LAYOUT_CHECKSUM_INVALID','Stored layout checksum is inconsistent');
      for(const page of layout.pages){if(pages.has(page.id))throw fail(422,'LAYOUT_PAGE_DUPLICATE','Page IDs must be unique across a book');pages.add(page.id);}
      validatePrintGeometry(document,layout,content.document);
      const pins=resourcePins(content.document,[layout]);
      for(const pin of pins.assets)assetPins.set(`${pin.assetId}:${pin.revision}:${pin.checksum}`,pin);
      for(const pin of pins.questions){if(!content.document.blocks[pin.blockId])throw fail(422,'QUESTION_BLOCK_MISSING','Question reference identifies a missing block');questionPins.set(`${pin.questionId}:${pin.revision}:${pin.checksum}`,pin);}
      layouts.push({chapter_id:chapterId,layout_revision_id:row.id,revision:row.revision,checksum:row.checksum,layout_schema_version:row.layout_schema_version,content_checksum:row.content_checksum});covered.add(chapterId);
    }
    if(!dryRun)await tx`INSERT INTO public.curriculum_release_books(curriculum_version_id,book_id,revision,checksum) VALUES(${versionId},${book.id},${book.revision},${book.checksum})`;
    if(!dryRun)for(const pin of layouts)await tx`INSERT INTO public.curriculum_release_layouts(curriculum_version_id,book_id,master_chapter_id,layout_revision_id,checksum)
      VALUES(${versionId},${book.id},${pin.chapter_id},${pin.layout_revision_id},${pin.checksum})`;
    bookEntries.push({...(pageChapters ? {page_chapters:pageChapters,offering} : {}),book_id:book.id,stable_book_id:book.stable_book_id,revision:book.revision,checksum:book.checksum,book_schema_version:document.bookSchemaVersion,layouts});
  }
  if(selected.some(item=>!covered.has(item.chapter.id)))throw fail(422,'BOOK_CHAPTER_UNASSIGNED','Every published chapter must appear in a centrally saved book');
  for(const pin of questionPins.values()){
    const [q]=await tx`SELECT document FROM public.curriculum_question_revisions WHERE question_id=${pin.questionId} AND revision=${pin.revision} AND checksum=${pin.checksum}`;
    for(const asset of q?.document.assets||[])assetPins.set(`${asset.assetId}:${asset.revision}:${asset.checksum}`,asset);
  }
  const assets=[],questions=[];
  for(const [key,pin] of assetPins){
    const evidence=objectEvidence?.get(key);if(!evidence||Date.now()-evidence.at>120000)throw fail(422,'ASSET_PREFLIGHT_STALE','Asset verification must cover the exact current release; retry publication');
    const [row]=await tx`SELECT * FROM public.curriculum_asset_revisions WHERE asset_id=${pin.assetId} AND revision=${pin.revision} AND checksum=${pin.checksum}`;
    if(!row||row.bucket!==evidence.bucket||row.storage_key!==evidence.key)throw fail(422,'ASSET_REVISION_UNAVAILABLE','Asset revision does not match preflight');
    if(!dryRun)await tx`INSERT INTO public.curriculum_release_assets(curriculum_version_id,asset_id,revision,checksum) VALUES(${versionId},${pin.assetId},${pin.revision},${pin.checksum})`;
    assets.push({asset_id:pin.assetId,revision:pin.revision,checksum:pin.checksum,role:pin.role||'student',bucket:row.bucket,storage_key:row.storage_key,mime_type:row.mime_type,size_bytes:row.size_bytes});
  }
  for(const pin of questionPins.values()){
    const [row]=await tx`SELECT document FROM public.curriculum_question_revisions WHERE question_id=${pin.questionId} AND revision=${pin.revision} AND checksum=${pin.checksum}`;
    if(!row||checksumOf(row.document)!==pin.checksum)throw fail(422,'QUESTION_REVISION_INVALID','Referenced question revision is missing or inconsistent');
    if(!dryRun)await tx`INSERT INTO public.curriculum_release_questions(curriculum_version_id,question_id,revision,checksum) VALUES(${versionId},${pin.questionId},${pin.revision},${pin.checksum})`;
    const parsedQuestion=QuestionSchema.safeParse(row.document);
    if(!parsedQuestion.success)throw fail(422,'QUESTION_REVISION_INVALID','Pinned question fails its answer/solution schema');
    for(const selectedChapter of selected){
      for(const reference of selectedChapter.row.document.questionReferences||[]){
        if(reference.questionId!==pin.questionId||reference.revision!==pin.revision||reference.checksum!==pin.checksum)continue;
        const rendered=selectedChapter.row.document.blocks[reference.blockId]?.semanticContent?.questions||[],q=row.document;
        if(!rendered.some(item=>item.prompt===q.prompt&&checksumOf(item.answer??null)===checksumOf(typeof q.answer==='string'?q.answer:JSON.stringify(q.answer))&&checksumOf(item.options||[])===checksumOf(q.options||[])&&item.points===q.marks))throw fail(422,'QUESTION_REFERENCE_DRIFT','Rendered question differs from its reusable revision. Update the pin or unlink the reusable question.');
      }
    }
    questions.push({question_id:pin.questionId,revision:pin.revision,checksum:pin.checksum});
  }
  return {books:bookEntries,assets,questions};
}
