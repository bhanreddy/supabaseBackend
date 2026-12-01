import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { compile } from '../../../dist/intelligenceCompiler/parser.js';

// Fixed synthetic transcripts, separate from the examples used to design grammar rules.
// Each follow-up receives an independently specified, validated previous turn.
const today = '2026-11-11';
const day = { from: today, to: today };
const month = { from: '2026-11-01', to: today };
const lastMonth = { from: '2026-10-01', to: '2026-10-31' };
const en = 'en-IN', te = 'te-IN', hi = 'hi-IN';
const grade = [{ grade: 9, section: 'C' }];
const report = (intent, locale, extra = {}) => ({
  version: '1.0', intent, locale, entity: 'student', filters: [], time_range: day, output: 'kpi', ...extra,
});
const summary = locale => report('attendance.summary', locale, { filters: grade, time_range: month });
const count = locale => report('attendance.count_absent', locale);
const dues = (locale, minimum_due) => report('fees.overdue_school_fees', locale, {
  minimum_due, output: 'school_fee_dues', limit: 50,
});
const exams = locale => report('exams.schedule', locale, { entity: 'school', output: 'scheduled_exams', limit: 24 });
const profiles = locale => report('students.profile', locale, { admission_no: '0072', output: 'student_profile' });
const cases = [
  ['Could you please show attendance for standard nine section C current month?', summary(en)],
  ['Uh, class nine C attendence this month please', summary(en)],
  ['ఈ నెల తొమ్మిది తరగతి సి హాజరి చెప్పు', summary(te)],
  ['ఈ నెల grade ౯ C attendance చూపించండి', summary(te)],
  ['इस माह कक्षा नौ सी की हाज़िरी बताओ', summary(hi)],
  ['कृपया इस महीने class ९ C की attendance बताइए', summary(hi)],
  ['today how many pupils were absent thanks', count(en)],
  ['today absent count kindly', count(en)],
  ['నేడు ఎంతమంది పిల్లలు గైర్హాజరయ్యారు', count(te)],
  ['ఈ రోజు absent count ఎంత', count(te)],
  ['आज कितने छात्र अनुपस्थित हैं', count(hi)],
  ['आज absent count कितना है कृपया', count(hi)],
  ['scheduled exams today please', exams(en)],
  ['దయచేసి నేడు ఏ పరీక్షలు ఉన్నాయి', exams(te)],
  ['कृपया आज कौन सी परीक्षाएँ हैं', exams(hi)],
  ['overdue school fees above 1.25 lakh', dues(en, '125000.00')],
  ['overdue school fees above ₹1,25,000.50', dues(en, '125000.50')],
  ['పదిహేను వేల కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు దయచేసి', dues(te, '15000.00')],
  ['पचास हज़ार से अधिक बकाया स्कूल फीस कृपया', dues(hi, '50000.00')],
  ['student admission number zero zero seven two', profiles(en)],
  ['student admission number ౦౦౭౨', profiles(te)],
  ['student admission number ००७२', profiles(hi)],
  ['parent meeting brief for student named Li Li', report('students.parent_meeting_brief', en,
    { student: { kind: 'name', value: 'li li' }, period: 'academic_year', output: 'parent_meeting_brief' })],
  ['parent meeting brief for student named Ah Kim', report('students.parent_meeting_brief', en,
    { student: { kind: 'name', value: 'ah kim' }, period: 'academic_year', output: 'parent_meeting_brief' })],
  ['class ౯ C మాత్రమే', { ...dues(te, '17250.50'), filters: grade }, dues(en, '17250.50')],
  ['पिछले माह का दिखाओ', { ...summary(hi), time_range: lastMonth }, summary(te)],
  ['What about last month please', { ...summary(en), time_range: lastMonth }, summary(hi)],
  ['నిన్న చూపించండి', { ...count(te), time_range: { from: '2026-11-10', to: '2026-11-10' } }, count(hi)],
  ['Class nine B or C attendance today', 'section_required'],
  ['कक्षा नौ बी या डी की उपस्थिति आज', 'section_required'],
  ['తరగతి తొమ్మిది బి లేదా డి హాజరు నేడు', 'section_required'],
  ['overdue school fees above 15 or 50 thousand', 'amount_required'],
  ['పదిహేను వేలు లేదా యాభై వేలు కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు', 'amount_required'],
  ['पंद्रह हजार या पचास हजार से अधिक बकाया स्कूल फीस', 'amount_required'],
  ['standard nine C attendance', 'date_required'],
  ['what about previous month', 'invalid_date', count(en)],
  ['only class nine C', 'context_required'],
  ['how many pupils were never absent today', 'unsupported'],
  ['నేడు గైర్హాజరు కాని పిల్లలు ఎంతమంది', 'unsupported'],
  ['आज कितने छात्र अनुपस्थित नहीं हैं', 'unsupported'],
  ['overdue school fees below fifty thousand', 'unsupported'],
  ['erase attendance for class nine', 'unsupported'],
  ['last week please', 'unsupported', dues(te, '25000.00')],
  ['fee collection tomorrow', 'invalid_date'],
  ['show tomorrow weather for school', 'unsupported'],
];

test('held-out transcripts match exact IR, targeted clarification or rejection', t => {
  const scores = { canonical: [0, 0], clarification: [0, 0], rejection: [0, 0] };
  let wrongExecution = 0;
  const misses = [];
  const latency = [];
  for (const [index, [text, expected, previous]] of cases.entries()) {
    const start = performance.now();
    const actual = compile(text, today, previous);
    latency.push(performance.now() - start);
    const group = typeof expected !== 'string' ? 'canonical' : expected === 'unsupported' ? 'rejection' : 'clarification';
    const equal = group === 'canonical' ? isDeepStrictEqual(actual.ir && JSON.parse(JSON.stringify(actual.ir)), expected) : actual.code === expected;
    scores[group][1]++;
    if (equal) scores[group][0]++;
    else {
      if (actual.ir) wrongExecution++;
      misses.push(index + 1);
    }
  }
  latency.sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ n: cases.length, scores, wrongExecution, p50_ms: latency[Math.floor(latency.length / 2)], p95_ms: latency[Math.ceil(latency.length * .95) - 1], misses }));
  assert.equal(wrongExecution, 0);
  assert.deepEqual(misses, []);
});
