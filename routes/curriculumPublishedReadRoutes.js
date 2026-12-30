import {createPageLinksRouter} from './pageLinksRoutes.js';
import express from 'express';
import sql from '../db.js';
import { createCurriculumAuthoringService } from '../services/curriculum/curriculumAuthoringService.js';
import {requireAuth} from '../middleware/auth.js';
import {curriculumTenantGuard} from '../middleware/curriculumTenantGuard.js';
import {createAssignedArtifactService} from '../services/curriculum/assignedArtifactService.js';
import {z} from 'zod';
import {schoolTeacherAllowed,studentLearningDocument} from '../services/questionBank/serializers.js';
import {checksumOf} from '../services/curriculum/chapterFrameworkSchema.js';

const router = express.Router();
const authoring = createCurriculumAuthoringService(sql);
const assigned=createAssignedArtifactService(sql);
router.use(requireAuth,curriculumTenantGuard);
router.use('/page-links',createPageLinksRouter(sql));
const scope=z.object({academicYearId:z.uuid(),versionId:z.uuid()});
for(const [path,method,identifier] of [
  ['/versions/:versionId/manifest','manifest',{}],
  ['/versions/:versionId/books/:bookId','book',{bookId:z.uuid()}],
  ['/versions/:versionId/books/:bookId/chapters/:chapterId','chapter',{bookId:z.uuid(),chapterId:z.uuid()}],
  ['/versions/:versionId/questions/:questionId/revisions/:revision','question',{questionId:z.uuid(),revision:z.coerce.number().int().positive()}],
  ['/versions/:versionId/assets/:assetId/revisions/:revision/download','asset',{assetId:z.uuid(),revision:z.coerce.number().int().positive()}],
])router.get(path,async(req,res)=>{
  const parsed=scope.extend(identifier).safeParse({...req.params,academicYearId:req.query.academic_year_id});
  if(!parsed.success)return res.status(422).json({success:false,code:'INVALID_REQUEST',error:'Provide valid resource identifiers and academic_year_id'});
  try{
    const data=await assigned[method]({...parsed.data,schoolId:Number(req.schoolId),teacherAuthorized:schoolTeacherAllowed(req.user)});
    if (method==='manifest' && data.manifest.books?.some(book => book.page_chapters)) {
      for (const book of data.manifest.books) {
        if (book.page_chapters) {
          delete book.page_chapters;
          delete book.offering;
        }
      }
      data.canonical_checksum=data.checksum;
      data.checksum=checksumOf(data.manifest);
    }
    if (method==='book' && data.document.settings?.pageLinks) {
      delete data.document.settings.pageLinks;
      data.canonical_checksum=data.checksum;
      data.checksum=checksumOf(data.document);
    }
    res.setHeader('cache-control','private, no-store');return res.json({success:true,data});
  }catch(error){return res.status(error.statusCode||500).json({success:false,code:error.code||'PUBLISHED_ARTIFACT_LOOKUP_FAILED',error:error.statusCode?error.message:'Published artifact lookup failed'});}
});

router.get('/chapters/:chapterId', async (req, res) => {
  if (!req.user?.schoolId) {
    return res.status(401).json({ success: false, error: 'Unauthorized', code: 'SCHOOL_AUTH_REQUIRED' });
  }
  if (Number(req.user.schoolId) !== Number(req.schoolId)) {
    return res.status(403).json({ success: false, error: 'School identity mismatch', code: 'SCHOOL_ID_MISMATCH' });
  }

  try {
    const row = await authoring.getPublishedChapterForSchool({
      schoolId: Number(req.schoolId),
      chapterId: req.params.chapterId,
    });
    if (!row) {
      return res.status(404).json({ success: false, error: 'Published chapter not found', code: 'PUBLISHED_CHAPTER_NOT_FOUND' });
    }
    // Evaluate after identity and assignment resolution; an upgrade changes the
    // cache identity even when the assigned document bytes are identical.
    const etag=`"${row.curriculum_version_id}:${row.chapter_id}:${row.revision}:${row.checksum}"`;
    res.setHeader('etag',etag);
    res.setHeader('cache-control','private, max-age=0, must-revalidate');
    if (req.headers['if-none-match']===etag) return res.status(304).end();
    return res.status(200).json({
      success: true,
      data: {
        chapter_id: row.chapter_id,
        curriculum_version_id: row.curriculum_version_id,
        revision: row.revision,
        checksum: schoolTeacherAllowed(req.user)?row.checksum:checksumOf(studentLearningDocument(row.document)),
        canonical_checksum:row.checksum,
        published_at: row.published_at,
        document: schoolTeacherAllowed(req.user)?row.document:studentLearningDocument(row.document),
      },
    });
  } catch {
    return res.status(500).json({ success: false, error: 'Published chapter lookup failed', code: 'PUBLISHED_CHAPTER_LOOKUP_FAILED' });
  }
});

export default router;
