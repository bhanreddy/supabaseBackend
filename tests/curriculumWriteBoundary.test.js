import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const master = fs.readFileSync(new URL('../../../NexsyrusSuperAdmin/SuperAdminBackend/src/services/curriculumMasterService.js', import.meta.url), 'utf8');

test('SuperAdmin master service no longer inserts curriculum master rows', () => {
  assert.equal(master.includes('INSERT INTO curriculum_master_'), false);
  assert.equal(master.includes('INSERT INTO public.curriculum_master_'), false);
  assert.match(master, /authoringClient\.createChapter/);
});
