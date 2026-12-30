import { weekEnabled, weekOpen, weekReview, decisionBody } from '../services/curriculum/weekCheck.js';
import express from 'express';
import { z } from 'zod';
import { createClassroomService } from '../services/curriculum/textbookClassroom.js';
import { voteBody, voteQuery, votesEnabled } from '../services/curriculum/classVote.js';
import { rescueAction, rescueEnabled } from '../services/curriculum/lessonRescue.js';
import { pageCode } from '../services/curriculum/pageLinks.js';

export const classroomEnabled = () => process.env.NEXMAXX_PAGE_LOOKUP_ENABLED === 'true' &&
  process.env.NEXMAXX_CLASSROOM_ENABLED === 'true';

const selection = z.strictObject({class_section_id:z.uuid(),subject_id:z.uuid()});
const confirmation = z.strictObject({
  grantId:z.uuid(),eventId:z.uuid(),confirmedAt:z.iso.datetime(),digest:z.string().regex(/^[0-9a-f]{64}$/),
  activities:z.array(z.strictObject({code:pageCode,activityId:z.uuid()})).min(1).max(100)
    .refine(items => new Set(items.map(item => item.code + ':' + item.activityId)).size === items.length)
});

export function createTextbookClassroomRouter(sql, {enabled = classroomEnabled, clock, guards = []} = {}) {
  const router = express.Router();
  const service = createClassroomService(sql,clock);
  const packages = '/published/page-links/packages';
  for (const [method,path,operation,schema] of [
    ['get',packages,'list',selection],
    ['get',packages+'/:unitId','download',selection.extend({book_id:z.uuid(),unitId:z.uuid()})],
    ['get','/lesson-rescues','rescues',selection],
    ['post','/lesson-rescues/actions','rescueAction',rescueAction],
    ['post','/class-votes','vote',voteBody],
    ['get','/class-votes','replay',voteQuery],
    ['post','/class-votes/pilot/open','openWeek',weekOpen],
    ['post','/class-votes/pilot/review','reviewWeek',weekReview],
    ['post','/class-votes/pilot/decision','decidePilot',decisionBody],
    ['get','/class-votes/pilot','pilot',selection],
    ['post','/textbook-deliveries','confirm',confirmation],
    ['get','/textbook-deliveries','history',selection.extend({offset:z.coerce.number().int().nonnegative().default(0)})],
  ]) {
    router[method](path,...guards,async (req,res) => {
      res.setHeader('Cache-Control','private, no-store');
      if (!enabled() || (path.startsWith('/class-votes/pilot/') && !weekEnabled()) || (path.startsWith('/lesson-rescues') && !rescueEnabled()) ||
          (path.startsWith('/class-votes') && !votesEnabled()) || req.schoolId!==1 || Number(req.user?.schoolId)!==req.schoolId) {
        return res.status(404).json({success:false,code:'CLASSROOM_DISABLED'});
      }
      // A delegated staff preview cannot attest what a teacher saw or access their private vote sheet.
      if (req.staffPortalAccess) return res.status(403).json({success:false,code:'DIRECT_CLASSROOM_SESSION_REQUIRED'});
      const input = schema.safeParse(method==='post' ? req.body : {...req.query,...req.params});
      if (!input.success) return res.status(422).json({success:false,code:'INVALID_CLASSROOM_REQUEST'});
      try {
        const data = await service[operation](req.user,input.data);
        res.json({success:true,data});
      } catch (error) {
        if (!error.statusCode) {
          req.log?.error({code:error.code,operation},'Classroom operation failed');
          return res.status(500).json({success:false,code:'CLASSROOM_UNAVAILABLE'});
        }
        res.status(error.statusCode).json({success:false,code:error.code,error:error.message});
      }
    });
  }
  return router;
}
