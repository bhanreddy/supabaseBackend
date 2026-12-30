import { classroomEnabled } from './textbookClassroomRoutes.js';
import express from 'express';
import { z } from 'zod';
import { pageCode } from '../services/curriculum/pageLinks.js';
import { lookupPage } from '../services/curriculum/pageLookup.js';

const selection = z.strictObject({
  class_section_id:z.uuid(), subject_id:z.uuid(), code:z.string().trim().toUpperCase().pipe(pageCode)
});

export function createPageLinksRouter(sql, enabled = () => process.env.NEXMAXX_PAGE_LOOKUP_ENABLED === 'true') {
  const router = express.Router();
  for (const path of ['/contexts','/resolve']) {
    router.get(path, async (req,res) => {
      res.setHeader('Cache-Control','private, no-store');
      if (!enabled() || req.schoolId !== 1) return res.status(404).json({success:false, code:'PAGE_LOOKUP_DISABLED'});
      const query = (path === '/resolve' ? selection : z.strictObject({})).safeParse(req.query);
      if (!query.success) return res.status(422).json({success:false,code:'INVALID_PAGE_QUERY',error:'Check the page code, class and subject.'});
      try {
        const data = await lookupPage(sql,req.schoolId,req.user,path === '/resolve' ? query.data : null);
        if (path === '/contexts') data.classroomEnabled = classroomEnabled();
        if (!classroomEnabled() && data.activities) {
          for (const activity of data.activities) delete activity.interactive;
        }
        res.json({success:true,data});
      } catch (error) {
        if (!error.statusCode) return res.status(500).json({success:false,code:'LOOKUP_FAILED',error:'Textbook lookup failed.'});
        res.status(error.statusCode).json({success:false,code:error.code,error:error.message});
      }
    });
  }
  return router;
}
