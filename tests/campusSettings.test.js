import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { schoolPrimaryColor } from '../utils/campus.js';

const schools = new Map();
function sql(parts, schoolId, key, value) {
  const query = parts.join('?');
  if (/FROM schools/.test(query)) return [{ name: 'School '+schoolId, primary_color: '#84353A' }];
  if (/INSERT INTO school_settings/.test(query)) {
    schools.set(schoolId, { key, value });
    return [];
  }
  if (/FROM school_settings/.test(query)) return schools.has(schoolId) ? [schools.get(schoolId)] : [];
  throw Error('Unexpected query');
}
mock.module('../db.js', { defaultExport:sql });
const pass = (_req,_res,next)=>next();
mock.module('../middleware/auth.js',{namedExports:{requireAuth:pass,requirePermission:permission=>(req,res,next)=>{
  assert.equal(permission,'admin.manage');
  return req.user.manage?next():res.sendStatus(403);
}}});
mock.module('../middleware/avatarUpload.js',{namedExports:{singleSignatureUpload:pass,handleAvatarMulterError:pass}});
mock.module('../utils/principalSignatureImage.js',{namedExports:{normalizePrincipalSignature:pass}});
mock.module('../utils/schoolAssetStorage.js',{namedExports:{uploadPrincipalSignature:pass,removePrincipalSignature:pass}});
mock.module('../utils/asyncHandler.js',{namedExports:{asyncHandler:handler=>handler}});
const {default:router}=await import('../routes/schoolSettingsRoutes.js');

test('validates optional colours',()=>{
  assert.equal(schoolPrimaryColor(' #3d12ba '),'#3d12ba');
  for(const value of ['red',{},'#33',null,'#fff;']) assert.equal(schoolPrimaryColor(value),null);
});
test('only the school manager can save a design, shared across refreshes at that school',async t=>{
  const app=express();
  app.use(express.json(),(req,_res,next)=>{
    req.user={schoolId:req.get('school'),manage:req.get('manager')==='yes'};
    req.schoolId=req.get('scope') || req.user.schoolId;
    next();
  },router);
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const request=(school,body,manager='yes',scope=school)=>fetch('http://127.0.0.1:'+server.address().port+'/',{
    method:body?'PUT':'GET',headers:{'content-type':'application/json',manager,school,scope},body:JSON.stringify(body)
  });
  const read=async id=>(await (await request(id,undefined,'no')).json()).data;
  assert.equal((await read('12')).campus_design,'modern');
  const chosen={campus_design:'heritage',school_id:17};
  assert.equal((await request('12',chosen,'no')).status,403);
  assert.equal((await request('12',chosen,'yes','17')).status,403);
  assert.equal((await request('12',{campus_design:'unknown'})).status,400);
  assert.equal((await request('12',{campus_design:'courtyard',bad:'bad'})).status,400);
  assert.equal(schools.size,0);
  assert.equal((await request('12',chosen)).status,200);
  assert.equal((await read('12')).campus_design,'heritage');
  assert.equal((await read('17')).campus_design,'modern');
  assert.equal((await read('12')).primary_color,'#84353A');
});
