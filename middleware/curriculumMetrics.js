import logger from '../utils/logger.js';
// Structured logs can be turned into Cloud Monitoring metrics without a new
// service. Labels contain bounded route patterns; payloads and actors are omitted.
export function curriculumMetrics(req,res,next){
  const started=process.hrtime.bigint();
  res.once('finish',()=>{
    logger.info({event:'curriculum.http',operation:`${req.method} ${req.route?.path||'unmatched'}`,status:res.statusCode,
      duration_ms:Number(process.hrtime.bigint()-started)/1e6,conflict:res.statusCode===409,precondition_missing:res.statusCode===428,authorization_failure:[401,403].includes(res.statusCode)},'Curriculum HTTP metrics');
  });
  next();
}
