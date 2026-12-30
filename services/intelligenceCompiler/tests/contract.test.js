import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { operations } from '../../../dist/intelligenceCompiler/planner.js';
import { capabilities } from '../../../dist/intelligenceCompiler/engine.js';
import { compile } from '../../../dist/intelligenceCompiler/parser.js';
import { saveContext } from '../../../dist/intelligenceCompiler/conversation.js';
import { getTallies, resolveScopes } from '../../../dist/intelligenceCompiler/repository.js';
import { intent, outputFormats, replySchema } from '../../../dist/intelligenceCompiler/wireSchema.js';
import { resolveSchoolDay, resolveSchoolDays } from '../../workingDayResolver.js';

test('Copilot binds serialized conversation state as text before converting it to JSONB', async () => {
  const today = '2026-11-11';
  const { ir } = compile('count absent today', today);
  const id = '00000000-0000-4000-8000-000000000001';
  let calls = 0;
  await saveContext({ query: async (text, parameters) => {
    calls++;
    // The deployed driver infers parameter types from the statement. A JSONB-typed
    // parameter would encode this string again and violate the state object constraint.
    assert.match(text, /state = \$4::text::jsonb/);
    assert.deepEqual(JSON.parse(parameters[3]), ir);
    return [];
  } }, { schoolId: 1, userId: id }, id, ir, id);
  assert.equal(calls, 1);
});

test('Copilot binds serialized attendance targets and class filters as text', async () => {
  const range = { from: '2026-11-11', to: '2026-11-11' };
  const schoolWide = { class_id: null, section_id: null, label: 'School' };
  const tableCounts = { slot: 0, records: 0, present: 0, absent: 0, late: 0, half_day: 0 };
  const plan = [
    { slot: 2, rows: [] },
    { slot: 4, rows: [tableCounts] },
  ];
  const db = { query: async (statement, parameters) => {
    const { slot, rows } = plan.shift();
    assert.ok(statement.includes(`jsonb_to_recordset($${slot}::text::jsonb)`));
    assert.equal(JSON.parse(parameters[slot - 1])[0].slot, 0);
    return rows;
  } };
  assert.deepEqual(await resolveScopes(db, 1, [{ grade: 7 }], range), [[]]);
  assert.deepEqual(await getTallies(db, 1, range, [schoolWide]), [tableCounts]);
  assert.equal(plan.length, 0);
});

test('registry, wire formats and permission-filtered catalog cover the same operations', () => {
  assert.deepEqual([...intent.options].sort(), Object.keys(operations).sort());
  assert.deepEqual(Object.keys(outputFormats).sort(), Object.keys(operations).sort());
  for (const access of [{ roles: ['admin'], permissions: [] }, { roles: ['principal'], permissions: ['attendance.view'] }]) {
    const catalog = capabilities({ ...access, today: '2026-11-11' });
    assert.deepEqual(catalog.reports.map(report => report.intent), catalog.intents);
    for (const report of catalog.reports) {
      assert.ok(report.tables.length && report.periods && report.max_results);
      for (const [locale, samples] of Object.entries(report.examples ?? {})) {
        for (const sample of samples) assert.equal(compile(sample, '2026-11-11', undefined, locale).ir?.intent, report.intent, sample);
      }
    }
  }
});

test('backend and Expo wire schemas remain byte-identical', async t => {
  const here = await readFile(new URL('../wireSchema.ts', import.meta.url), 'utf8');
  const there = new URL('../../../../SchoolIMS-Frontend/src/features/intelligence-compiler/wireSchema.ts', import.meta.url);
  // Repositories deploy independently. The workspace test runs when both are checked out as siblings.
  let client;
  try { client = await readFile(there, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Sibling Expo worktree unavailable'); return;
  }
  assert.equal(here, client);
});

test('wire validator rejects a valid answer shape attached to a different operation', () => {
  const reply = { version: '1.0', status: 'answer', message_id: '00000000-0000-4000-8000-000000000001', locale: 'en-IN',
    text: 'Fixture', intent: 'attendance.count_absent', answer: { format: 'kpi', label: '', absent: 0, records: 0 }, visualization: null,
    source: { module: 'attendance', retrieved_at: '2026-11-11T00:00:00.000Z', date_range: { from: '2026-11-11', to: '2026-11-11' },
      record_count: 0, calculation: 'recorded_absences', calculation_version: '1.0' } };
  assert.equal(replySchema.safeParse(reply).success, true);
  assert.equal(replySchema.safeParse({ ...reply, intent: 'fees.collection_summary' }).success, false);
  assert.equal(replySchema.safeParse({ ...reply, intent: 'attendance.summary' }).success, false);
});

test('batched calendar resolves like single-day rules with leap day, overrides and bounded reads', async () => {
  const events = [
    { id: 'special', start_date: '2024-03-03', end_date: '2024-03-03', event_type: 'SPECIAL_WORKING_DAY', copy_timetable_from_day: 'friday', timetable_enabled: true },
    { id: 'holiday', start_date: '2024-02-29', end_date: '2024-02-29', event_type: 'HOLIDAY', timetable_enabled: false },
  ];
  let calls = 0;
  const batch = await resolveSchoolDays(11, '2024-02-26', '2024-03-03', async parts => {
    calls++;
    return parts.join('').includes('calendar_events') ? events : [{ timetable_mode: 'per_day' }];
  });
  assert.equal(calls, 3);
  assert.equal(batch.length, 7);
  for (const day of batch) {
    const expected = await resolveSchoolDay(11, day.date, async parts => parts.join('').includes('calendar_events')
      ? events.filter(event => event.start_date <= day.date && event.end_date >= day.date) : [{ timetable_mode: 'per_day' }]);
    assert.deepEqual(day, expected);
  }
  assert.equal(batch[3].timetableEnabled, false);
  assert.equal(batch[6].timetableDay, 'friday');
  await assert.rejects(resolveSchoolDays(11, '2024-02-26', '2024-03-04', async () => []));
});
