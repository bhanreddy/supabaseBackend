import crypto from 'node:crypto';
import { checksumOf, parseChapterFramework } from './chapterFrameworkSchema.js';
import { sealBookArtifacts } from './bookReleaseService.js';
import {sealQuestionBank} from '../questionBank/releaseService.js';

function invalid(message, details) {
  return Object.assign(new Error(message), { statusCode: 422, code: 'CURRICULUM_RELEASE_PREFLIGHT_FAILED', details });
}

/** Called inside publishVersion's transaction, holding the version row lock. */
export async function sealRelease(tx, versionId, actor, requestId, writeAudit, objectEvidence, {dryRun=false}={}) {
  const chapters = await tx`
    SELECT ch.id, ch.stable_chapter_id FROM public.curriculum_master_chapters ch
    JOIN public.curriculum_master_units u ON u.id=ch.unit_id
    JOIN public.curriculum_offerings o ON o.id=u.offering_id
    WHERE o.curriculum_version_id=${versionId} ORDER BY ch.stable_chapter_id
  `;
  if (!chapters.length) throw invalid('A pinned curriculum release must contain chapters');
  const selected = [];
  for (const chapter of chapters) {
    const [row] = await tx`SELECT * FROM public.content_documents WHERE master_chapter_id=${chapter.id} ORDER BY revision DESC LIMIT 1 FOR UPDATE`;
    if (!row || !['approved', 'published', 'superseded'].includes(row.status)) {
      throw invalid('Every chapter needs an approved content revision before release publication', [{ chapter_id: chapter.id, status: row?.status || 'missing' }]);
    }
    // Validate legacy documents in memory without rewriting their frozen bytes.
    parseChapterFramework(row.document);
    if (checksumOf(row.document) !== row.checksum) throw invalid('Stored document checksum does not match its content', [{ chapter_id: chapter.id }]);
    const assetBlocks=Object.values(row.document.blocks).filter(block=>block.semanticContent?.illustrationAssetId);
    if (assetBlocks.some(block=>!block.semanticContent.illustrationAssetRef)) {
      throw invalid('Asset revision pinning and durable storage must be enabled before publishing chapters with illustrations',
        assetBlocks.map(block=>({ chapter_id:chapter.id,block_id:block.id,asset_id:block.semanticContent.illustrationAssetId })));
    }
    selected.push({ chapter, row });
  }
  const entries = selected.map(({ chapter, row }) => ({
    stable_chapter_id: chapter.stable_chapter_id, master_chapter_id: chapter.id,
    content_document_id: row.id, revision: row.revision, checksum: row.checksum, schema_version: row.schema_version,
  }));
  const artifacts=await sealBookArtifacts(tx,versionId,selected,objectEvidence,{dryRun});
  const bank=await sealQuestionBank(tx,versionId,objectEvidence,{dryRun});
  const merge=(first,second,key)=>[...new Map([...first,...second].map(item=>[key(item),item])).values()];
  const manifest = { schemaVersion:1,...(artifacts?{artifactSchemaVersion:2}:{}), curriculum_version_id: versionId, chapters: entries,...(artifacts||{}),
    ...(bank.questions.length?{questionBankSchemaVersion:1,questions:merge(artifacts?.questions||[],bank.questions,q=>`${q.question_id}:${q.revision}`),assets:merge(artifacts?.assets||[],bank.assets,a=>`${a.asset_id}:${a.revision}`)}:{}) };
  const checksum = checksumOf(manifest);
  if(dryRun)return {manifest,checksum,chapterCount:entries.length};
  for (const { chapter, row } of selected) {
    if (row.status === 'approved') await tx`UPDATE public.content_documents SET status='published',updated_at=now() WHERE id=${row.id}`;
    const [publication] = await tx`
      INSERT INTO public.content_document_publications
        (curriculum_version_id,master_chapter_id,content_document_id,revision,checksum,published_by_internal_user_id)
      VALUES (${versionId},${chapter.id},${row.id},${row.revision},${row.checksum},${actor.internalUserId})
      RETURNING id,published_at
    `;
    await tx`
      INSERT INTO public.curriculum_release_chapters
        (curriculum_version_id,stable_chapter_id,master_chapter_id,content_document_id,revision,checksum)
      VALUES (${versionId},${chapter.stable_chapter_id},${chapter.id},${row.id},${row.revision},${row.checksum})
    `;
    const eventId = crypto.randomUUID();
    await tx`
      INSERT INTO public.curriculum_platform_outbox(event_id,event_name,event_version,event_data)
      VALUES (${eventId},'curriculum.chapter.published',1,${tx.json({ event_id: eventId, curriculum_version_id: versionId,
        chapter_id: chapter.id, stable_chapter_id: chapter.stable_chapter_id, content_document_id: row.id,
        revision: row.revision, checksum: row.checksum, publication_id: publication.id, published_at: publication.published_at })})
    `;
    await writeAudit(tx, { internalUserId: actor.internalUserId, action: 'CONTENT_DOCUMENT_PUBLISHED',
      entityType: 'CONTENT_DOCUMENT', entityId: row.id, afterState: { revision: row.revision, checksum: row.checksum,
        publication_id: publication.id, curriculum_version_id: versionId }, requestId });
  }
  await tx`
    INSERT INTO public.curriculum_release_manifests
      (curriculum_version_id,manifest,checksum,chapter_count,published_by_internal_user_id)
    VALUES (${versionId},${tx.json(manifest)},${checksum},${entries.length},${actor.internalUserId})
  `;
  return { manifest, checksum, chapterCount: entries.length };
}
