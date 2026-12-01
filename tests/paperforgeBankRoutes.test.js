import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {createServer} from 'node:http';
const calls=[];
let engineEnabled = false;
process.env.SCHOOLIMS_ENABLED_MODULES = 'paperforge_banks';
const sql=async(strings,...values)=>{
 if (!strings.raw) return strings;
 const query=strings.join('?');
 if(query.includes('school_feature_overrides'))return values[0]===17?[{feature_key:'paperforge_banks'}]:[];
 if(query.includes('to_regclass'))return[{present:true}];
 if(query.includes('paperforge_school_banks'))return values[0]===17?[{bank_id:'assigned'}]:[];
 if(query.includes('pf_enabled'))return[{pf_enabled:engineEnabled}];
 throw new Error('Unexpected fixture SQL');
};
mock.module('../db.js',{defaultExport:sql});
mock.module('../middleware/auth.js',{namedExports:{requireAuth:(req,res,next)=>{
 if(req.headers.authorization!=='Bearer isolated-fixture')return res.status(401).json({error:'Unauthorized'});
 req.user={schoolId:Number(req.headers['x-fixture-school']||17),internal_id:'staff-17',roles:[req.headers['x-fixture-role']||'admin'],permissions:['academics.view']};req.schoolId=req.user.schoolId;if(req.headers['x-fixture-context'])req.activeContext={portal_type:req.headers['x-fixture-context']};next();
}}});
mock.module('../config/env.js',{defaultExport:{isProduction:false},namedExports:{isPaperForgeEnabled:()=>engineEnabled}});
mock.module('../services/paperforgeProxy.service.js',{namedExports:{
 ...Object.fromEntries(['forwardIngest','forwardIngestStatus','forwardHealth','forwardExport'].map(name=>[name,async()=>{throw new Error('External engine must not be called');}])),
 forwardGenerate: async ({schoolId,userId}) => ({ schoolId,userId }),
}});
const fixturePaper={id:'11111111-1111-4111-a111-111111111111',school_id:17,blueprint:{source:'question_bank'},questions:[]};
mock.module('../services/paperforgeService.js',{namedExports:{generateQuestionPaper:async()=>{throw new Error('Unexpected external generator');},listGeneratedPapers:async()=>[],getGeneratedPaperById:async (schoolId,id)=>schoolId===17?{...fixturePaper,...(id===fixturePaper.id?{}:{template_id:fixturePaper.id})}:null,updateGeneratedPaperQuestions:async()=>{throw new Error('Frozen paper must not be changed');}}});
mock.module('../services/paperforge/bankService.js',{namedExports:{createPaperForgeBankService:()=>({list:async (schoolId, page)=>schoolId===17?[{schoolId,...page}]:[],generate:async input=>{calls.push(input);return fixturePaper;},print:async()=>'<html>Student paper</html>',figure:async()=>({url:'https://private.example/student.png'})})}});
const {default:router}=await import('../routes/paperforge.routes.js');
test('generator routes enforce admin-only generation, isolate schools, work without AI and freeze bank papers',async()=>{
 const app=express();app.use(express.json());app.use('/paperforge',router);const server=createServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${server.address().port}/paperforge`,headers={authorization:'Bearer isolated-fixture'};
 try{
  assert.equal((await fetch(base+'/banks')).status,401);
  assert.equal((await fetch(base+'/banks',{headers:{...headers,'x-fixture-role':'student'}})).status,403);
  assert.equal((await fetch(base+'/banks',{headers:{...headers,'x-fixture-role':'parent'}})).status,403);
  const banks=await fetch(base+'/banks?limit=1&offset=2',{headers});assert.equal(banks.status,200);assert.deepEqual((await banks.json()).data,[{schoolId:17,limit:1,offset:2}]);
  assert.equal((await fetch(base+'/banks?limit=101',{headers})).status,422);
  const unassigned=await fetch(base+'/banks',{headers:{...headers,'x-fixture-school':'99'}});
  assert.equal(unassigned.status,200);assert.deepEqual((await unassigned.json()).data,[]);
  const staff={...headers,'x-fixture-role':'staff','content-type':'application/json'};
  assert.equal((await fetch(base+'/preset-format-options')).status,401);
  assert.equal((await fetch(base+'/preset-format-options',{headers:{...headers,'x-fixture-role':'student'}})).status,403);
  const formats=await fetch(base+'/preset-format-options',{headers:staff});
  assert.equal(formats.status,200);
  const formatOptions = (await formats.json()).data;
  assert.deepEqual(formatOptions.map(option=>option.id),['telugu','hindi','english','other']);
  assert.deepEqual(formatOptions.find(option => option.id === 'telugu').board_blueprints.map(preset => preset.paper_code), ['01T/02T','09T']);
  for (const body of [{ blueprint:{ source:'question_bank' } }]) {
    const denied=await fetch(base+'/generate',{method:'POST',headers:staff,body:JSON.stringify(body)});
    assert.equal(denied.status,403);assert.equal((await denied.json()).code,'PF_ADMIN_REQUIRED');
  }
  assert.equal((await fetch(base+'/generate',{method:'POST',headers:{...staff,'x-fixture-role':'admin','x-fixture-context':'staff'},body:'{"blueprint":{"source":"question_bank"}}'})).status,403);
  engineEnabled = true;
  const legacy = await fetch(base+'/generate',{method:'POST',headers:staff,body:'{}'});
  assert.equal(legacy.status,200);
  assert.deepEqual((await legacy.json()).data,{schoolId:17,userId:'staff-17'});
  engineEnabled = false;
  assert.equal((await fetch(base+`/templates/${fixturePaper.id}/generate`,{method:'POST',headers:staff,body:'{}'})).status,403);
  assert.equal((await fetch(base+`/templates/${fixturePaper.id}/return`,{method:'POST',headers:staff,body:'{}'})).status,403);
  const templatePaperId='22222222-2222-4222-a222-222222222222';
  for(const suffix of ['', '/print?teacher_key=true', `/figures/${fixturePaper.id}`]){
    assert.equal((await fetch(base+`/papers/${templatePaperId}${suffix}`,{headers:staff})).status,404);
  }
  assert.equal((await fetch(base+`/papers/${templatePaperId}`,{headers:{...headers,'x-fixture-role':'principal'}})).status,200);
  const generated=await fetch(base+'/generate',{method:'POST',headers:{...headers,'content-type':'application/json','idempotency-key':'isolated-key'},body:JSON.stringify({school_id:99,user_id:'spoof',blueprint:{source:'question_bank'}})});
  assert.equal(generated.status,200);assert.equal(calls[0].schoolId,17);assert.equal(calls[0].userId,'staff-17');
  const print=await fetch(base+`/papers/${fixturePaper.id}/print?teacher_key=false`,{headers});assert.equal(print.status,200);assert.equal(print.headers.get('cache-control'),'private, no-store');
  const frozen=await fetch(base+`/papers/${fixturePaper.id}`,{method:'PUT',headers:{...headers,'content-type':'application/json'},body:'{"questions":[]}'});assert.equal(frozen.status,409);assert.equal((await frozen.json()).code,'PF_BANK_PAPER_FROZEN');
  assert.equal((await fetch(base+'/generate',{method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}'})).status,503);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
