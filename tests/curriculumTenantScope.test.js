import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {curriculumPipelineTenantGuard} from '../middleware/curriculumPipelineTenantGuard.js';
import {curriculumTenantScope} from '../middleware/curriculumTenantScope.js';
import {validatePackage} from '../services/curriculumImport/validator.js';
import {CurriculumImportEngine} from '../services/curriculumImport/importEngine.js';
const fixture=JSON.parse(fs.readFileSync(new URL('../fixtures/curriculum/grade1_math_package.json',import.meta.url),'utf8'));
test('school 1 and school 2 use authenticated tenant scope; administrator does not bypass it',()=>{
  for(const schoolId of [1,2]){
    const req={user:{schoolId,roles:['admin'],id:'actor'},body:{school_id:schoolId},query:{}},res={status(code){this.code=code;return this;},json(data){this.data=data;}};
    let next=false;curriculumPipelineTenantGuard(req,res,()=>{next=true;});assert.equal(next,true);assert.equal(req.schoolId,schoolId);
    req.body.school_id=schoolId===1?2:1;next=false;curriculumPipelineTenantGuard(req,res,()=>{next=true;});assert.equal(next,false);assert.equal(res.code,403);
  }
  for(const schoolId of [null,undefined,0,-1,1.5,'invalid'])assert.ok(curriculumTenantScope({user:{schoolId}}).error);
});
test('validation permits two independent package tenants but rejects nested cross-tenant entities',()=>{
  for(const schoolId of [1,2]){
    const pkg=structuredClone(fixture);pkg.school_id=schoolId;
    for(const list of Object.values(pkg.entities))if(Array.isArray(list))for(const row of list)if(row.school_id!==undefined)row.school_id=schoolId;
    assert.equal(validatePackage(pkg,{schoolId}).valid,true);
    pkg.entities.resources[0].school_id=schoolId===1?2:1;
    assert.equal(validatePackage(pkg,{schoolId}).valid,false);
  }
});
test('engine rejects missing or conflicting trusted scope before database access',async()=>{
  let calls=0;const db=()=>{calls++;throw new Error('Database must not be called');};
  const engine=new CurriculumImportEngine({db});
  for(const schoolId of [undefined,0,2])await assert.rejects(()=>engine.execute({packageData:fixture,schoolId}),e=>e.errors.some(issue=>issue.code==='TENANT_VIOLATION'));
  assert.equal(calls,0);
});
