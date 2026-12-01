import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { PLATFORM_JWT_ISSUER,PLATFORM_JWT_AUDIENCE,CURRICULUM_PERMISSIONS } from '../services/curriculum/platformPermissions.js';

test('workforce authoring middleware verifies token, session, revocation and independent permissions',async t=>{
  const secret='isolated-test-secret-with-at-least-32-bytes';
  const prior=process.env.SUPERADMIN_JWT_SECRET;process.env.SUPERADMIN_JWT_SECRET=secret;
  const state={ role:'FOUNDER',status:'ACTIVE',tokenVersion:0,session:true,overrides:[] };
  t.mock.module('../db.js',{ defaultExport:async strings=>{
    const query=strings.join('');
    if (query.includes('internal_user_sessions')) return state.session ? [{ id:'session' }] : [];
    if (query.includes('internal_user_permission_overrides')) return state.overrides;
    if (query.includes('internal_users')) return [{ id:'author',role:state.role,status:state.status,token_version:state.tokenVersion }];
    throw new Error('Unexpected auth query');
  } });
  const { requireCurriculumPermission }=await import('../services/curriculum/platformAuthorAuth.js');
  const token=(claims={},options={})=>jwt.sign({ sub:'author',sid:'session',tv:0,...claims },secret,{ issuer:PLATFORM_JWT_ISSUER,audience:PLATFORM_JWT_AUDIENCE,expiresIn:300,...options });
  const invoke=async (bearer,permission=CURRICULUM_PERMISSIONS.author)=>{
    const req={ headers:{ authorization:bearer ? `Bearer ${bearer}` : '' } };
    const result={ status:200,next:false };
    const res={ status(code){ result.status=code;return this; },json(value){ result.body=value;return this; } };
    await requireCurriculumPermission(permission)(req,res,()=>{ result.next=true; });
    return result;
  };
  try {
    assert.equal((await invoke()).status,401);
    assert.equal((await invoke(token())).next,true);
    assert.equal((await invoke(token({}, { expiresIn:-1 }))).status,401);
    assert.equal((await invoke(token({}, { issuer:'school-issuer' }))).status,401);
    state.session=false;assert.equal((await invoke(token())).status,401);state.session=true;
    state.tokenVersion=1;assert.equal((await invoke(token())).status,401);state.tokenVersion=0;
    state.status='SUSPENDED';assert.equal((await invoke(token())).status,401);state.status='ACTIVE';
    state.role='STUDENT';assert.equal((await invoke(token())).status,403);
    state.overrides=[{ permission:CURRICULUM_PERMISSIONS.read,effect:'GRANT' },{ permission:CURRICULUM_PERMISSIONS.author,effect:'GRANT' }];
    assert.equal((await invoke(token())).next,true);
    assert.equal((await invoke(token(),CURRICULUM_PERMISSIONS.publish)).status,403);
    state.overrides=[{ permission:CURRICULUM_PERMISSIONS.review,effect:'GRANT' }];
    assert.equal((await invoke(token(),CURRICULUM_PERMISSIONS.review)).next,true);
    assert.equal((await invoke(token(),CURRICULUM_PERMISSIONS.author)).status,403);
    state.role='FOUNDER';state.overrides=[{ permission:CURRICULUM_PERMISSIONS.publish,effect:'DENY' }];
    assert.equal((await invoke(token(),CURRICULUM_PERMISSIONS.publish)).status,403);
  } finally {
    if (prior===undefined) delete process.env.SUPERADMIN_JWT_SECRET;else process.env.SUPERADMIN_JWT_SECRET=prior;
  }
});
