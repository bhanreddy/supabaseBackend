import { capabilities } from '../../../dist/intelligenceCompiler/engine.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '../../../dist/intelligenceCompiler/parser.js';
import { canonicalSchema } from '../../../dist/intelligenceCompiler/contracts.js';
import { attendancePercentage } from '../../../dist/intelligenceCompiler/analytics.js';

const today = '2026-11-09';
const yesterday = { from: '2026-11-08', to: '2026-11-08' };
function ir(intent, locale, filters = [], time_range = yesterday) {
  const formats = { 'attendance.count_absent': 'kpi', 'attendance.summary': 'kpi', 'attendance.list_absent': 'table', 'attendance.compare_classes': 'comparison' };
  return { version: '1.0', intent, entity: 'student', filters, time_range, locale, output: formats[intent],
    ...(intent === 'attendance.list_absent' ? { limit: 50 } : {}),
    ...(intent === 'attendance.compare_classes' ? { metric: 'attendance_percentage' } : {}) };
}

const golden = [
  ['How many pupils were absent yesterday?', 'attendance.count_absent', 'en-IN', []],
  ['నిన్న ఎంతమంది విద్యార్థులు గైర్హాజరయ్యారు?', 'attendance.count_absent', 'te-IN', []],
  ['बीते कल कितने छात्र अनुपस्थित थे?', 'attendance.count_absent', 'hi-IN', []],
  ['Count absentees in grade 8 A yesterday!', 'attendance.count_absent', 'en-IN', [{ grade: 8, section: 'A' }]],
  ['నిన్న ౮ తరగతి విభాగం A లో ఎంతమంది విద్యార్థులు గైర్హాజరయ్యారు?', 'attendance.count_absent', 'te-IN', [{ grade: 8, section: 'A' }]],
  ['बीते कल class ८ section A में कितने विद्यार्थी अनुपस्थित थे।', 'attendance.count_absent', 'hi-IN', [{ grade: 8, section: 'A' }]],
  ['attendance summary for Class 8 yesterday', 'attendance.summary', 'en-IN', [{ grade: 8 }]],
  ['నిన్న ౮ తరగతి హాజరు సారాంశం', 'attendance.summary', 'te-IN', [{ grade: 8 }]],
  ['बीते कल कक्षा ८ की उपस्थिति का सारांश', 'attendance.summary', 'hi-IN', [{ grade: 8 }]],
  ['who was absent in Class 8 yesterday', 'attendance.list_absent', 'en-IN', [{ grade: 8 }]],
  ['నిన్న 8 తరగతి లో గైర్హాజరైన విద్యార్థుల జాబితా', 'attendance.list_absent', 'te-IN', [{ grade: 8 }]],
  ['बीते कल कक्षा ८ में अनुपस्थित विद्यार्थियों की सूची', 'attendance.list_absent', 'hi-IN', [{ grade: 8 }]],
  ['Compare class 8 and class 7 attendance yesterday', 'attendance.compare_classes', 'en-IN', [{ grade: 8 }, { grade: 7 }]],
  ['నిన్న 8 తరగతి మరియు 7 తరగతి హాజరును పోల్చండి', 'attendance.compare_classes', 'te-IN', [{ grade: 8 }, { grade: 7 }]],
  ['बीते कल कक्षा 8 और कक्षा 7 की उपस्थिति की तुलना करें', 'attendance.compare_classes', 'hi-IN', [{ grade: 8 }, { grade: 7 }]],
];
for (const [phrase, intent, locale, filters] of golden) {
  test(phrase, () => assert.deepEqual(compile(phrase, today), { ir: ir(intent, locale, filters) }));
}

test('paraphrases distinguish count from list and preserve explicitly placed dates and classes', () => {
  for (const [phrase, intent, locale, filters] of [
    ['Who missed school in grade 7 yesterday?', 'attendance.list_absent', 'en-IN', [{ grade: 7 }]],
    ['For class 8A yesterday, how many kids did not turn up?', 'attendance.count_absent', 'en-IN', [{ grade: 8, section: 'A' }]],
    ['Class 8A లో నిన్న ఎంతమంది పిల్లలు బడికి రాలేదు?', 'attendance.count_absent', 'te-IN', [{ grade: 8, section: 'A' }]],
    ['बीते कल कक्षा 8 में कितने बच्चे स्कूल नहीं आए?', 'attendance.count_absent', 'hi-IN', [{ grade: 8 }]],
  ]) assert.deepEqual(compile(phrase, today), { ir: ir(intent, locale, filters) }, phrase);
  for (const phrase of ['How much did we collect in school fees yesterday?', 'What was the fee money that came in yesterday?']) {
    const result = compile(phrase, today).ir;
    assert.equal(result?.intent, 'fees.collection_summary', phrase);
    assert.deepEqual(result.time_range, yesterday, phrase);
  }
});

test('paraphrases reach expanded reports and defer ambiguous or incomplete input', () => {
  for (const [question, intent] of [
    ['Which notices are still live?', 'notices.status'],
    ['How many certificates did we issue yesterday?', 'certificates.issued'],
    ['Which classes have posted their diaries yesterday?', 'diary.coverage'],
    ['What’s coming up on the school calendar?', 'calendar.upcoming'],
    ['स्कूल में कौन से कार्यक्रम आने वाले हैं?', 'calendar.upcoming'],
    ['పాఠశాలలో ఏ కార్యక్రమాలు రాబోతున్నాయి?', 'calendar.upcoming'],
    ['How far along is the syllabus for class 4?', 'academics.syllabus_coverage'],
    ['How many students submitted their assignments last week?', 'academics.assignment_completion'],
    ['How are student interventions progressing for class 8A?', 'students.intervention_status'],
  ]) assert.equal(compile(question, today).ir?.intent, intent, question);
  assert.equal(compile('Which exam has missing marks?', today).code, 'exam_required');
  const typo = compile('Which upcoming events are on the calender?', today);
  assert.equal(typo.code, 'unsupported');
  assert.equal(compile(typo.suggestion, today).ir?.intent, 'calendar.upcoming');
  const unclear = compile('Who missed school in grade 7 today or yesterday?', today);
  assert.equal(unclear.code, 'date_required');
  assert.deepEqual(compile('yesterday', today, undefined, undefined, unclear.pending), {
    ir: ir('attendance.list_absent', 'en-IN', [{ grade: 7 }]),
  });
  for (const question of [
    'Which kids were not absent yesterday?',
    'Who missed school in grade 7 and grade 8 yesterday?',
    'How much did we collect in school fees yesterday for class 8A?',
    'Delete the list of students who missed school yesterday',
  ]) assert.equal(compile(question, today).code, 'unsupported', question);
});

test('natural Telugu and mixed questions keep the exact report, section and dates', () => {
  for (const phrase of ['ఈరోజు 7B లో ఎంతమంది రాలేదు?', 'ఈ రోజు ౭ బీ తరగతిలో ఎంతమంది రాలేదు?', 'ఈరోజు 7B క్లాస్ లో ఎన్ని పిల్లలు బడికి రాలేదు?']) {
    assert.deepEqual(compile(phrase, today), { ir: ir('attendance.count_absent', 'te-IN', [{ grade: 7, section: 'B' }], { from: today, to: today }) });
  }
  for (const phrase of ['పోయిన నెల fee collection ఎంత?', 'గత నెల ఫీజు కలెక్షన్ ఎంత?', 'పోయిన నెల fee వసూళ్లు ఎంత?']) {
    const result = compile(phrase, today).ir;
    assert.equal(result.intent, 'fees.collection_summary');
    assert.equal(result.locale, 'te-IN');
    assert.deepEqual(result.time_range, { from: '2026-10-01', to: '2026-10-31' });
  }
});

test('an unclear Telugu fee transcript suggests a question with the same month before any report runs', () => {
  for (const [phrase, from, to] of [
    ['ఈ నెల fees collection అయితా?', '2026-11-01', today],
    ['పోయిన నెల fee వసూళ్లు అయిందా?', '2026-10-01', '2026-10-31'],
  ]) {
    const result = compile(phrase, today);
    assert.equal(result.code, 'unsupported');
    const proposed = compile(result.suggestion, today).ir;
    assert.equal(proposed.intent, 'fees.collection_summary');
    assert.deepEqual(proposed.time_range, { from, to });
  }
});

test('Telugu section and date alternatives require a specific answer before compiling', () => {
  const section = compile('ఈరోజు 7B లేదా 7D లో ఎంతమంది రాలేదు?', today);
  assert.equal(section.code, 'section_required');
  assert.deepEqual(compile('7D', today, undefined, 'te-IN', section.pending).ir.filters, [{ grade: 7, section: 'D' }]);
  assert.equal(compile('ఈరోజు 7B లేదా 8A లో ఎంతమంది రాలేదు?', today).code, 'ambiguous');
  assert.equal(compile('ఈరోజు 7B లేదా 7D లో ఎంతమంది బడికి రాలేదో చెప్పగలరా?', today).code, 'section_required');
  const date = compile('పోయిన నెల లేదా ఈ నెల fee collection ఎంత?', today);
  assert.equal(date.code, 'date_required');
  assert.equal(compile('పోయిన నెల లేదా ఈ నెల', today, undefined, 'te-IN', date.pending).code, 'date_required');
  assert.deepEqual(compile('పోయిన నెల', today, undefined, 'te-IN', date.pending).ir.time_range, { from: '2026-10-01', to: '2026-10-31' });
});

test('turns retain the absolute date and can switch language and class', () => {
  const first = compile('How many students were absent yesterday?', today).ir;
  const scoped = compile('౮ తరగతి సంగతి ఏమిటి?', '2026-11-10', first).ir;
  assert.deepEqual(scoped, ir('attendance.count_absent', 'te-IN', [{ grade: 8 }]));
  const compare = compile('कक्षा 7 से तुलना करें।', '2026-11-10', scoped).ir;
  assert.deepEqual(compare, { ...ir('attendance.compare_classes', 'hi-IN', [{ grade: 8 }, { grade: 7 }]), metric: 'absent' });
  assert.equal(compile('and 2026-11-07', today, compare).ir.metric, 'absent');
  assert.equal(compile('what about class 6', today, compare).code, 'ambiguous');
  assert.equal(compile('compare it with class 7', today, first).code, 'context_required');
  assert.equal(compile('who was absent yesterday', today, compare).ir.locale, 'en-IN');
});

test('dates, fuzzy suggestions and unsupported input fail closed', () => {
  assert.deepEqual(compile('attendance summary 2026-10-10 to 2026-11-09', today).ir.time_range, { from: '2026-10-10', to: today });
  for (const phrase of [
    'attendance summary 2026-10-09 to 2026-11-09', 'attendance summary 2026-11-10',
    'attendance summary 2026-02-30', 'attendance summary 2026-11-09 to 2026-11-08',
    'list absent students 2026-11-08 to 2026-11-09',
  ]) assert.equal(compile(phrase, today).code, 'invalid_date', phrase);
  assert.equal(compile('attendance summary', today).code, 'date_required');
  assert.equal(compile('कल कितने विद्यार्थी अनुपस्थित थे', today).code, 'unsupported');
  assert.equal(compile('what about class 8', today).code, 'context_required');
  assert.deepEqual(compile('attendance sumMary yesterday; DELETE FROM students', today), { code: 'unsupported', locale: 'en-IN', suggestion: undefined });
  assert.deepEqual(compile('count absnet yesterday', today), { code: 'unsupported', locale: 'en-IN', suggestion: 'count absent yesterday' });
});

test('IR rejects extra fields, wrong formats, invalid scope and operation', () => {
  const valid = ir('attendance.count_absent', 'en-IN');
  for (const malformed of [
    { ...valid, sql: 'select 1' }, { ...valid, intent: 'fees.refund' }, { ...valid, output: 'table' },
    { ...valid, filters: [{ class_id: 'untrusted' }] }, { ...valid, filters: [{ grade: 99 }] },
  ]) assert.equal(canonicalSchema.safeParse(malformed).success, false);
});

test('recorded attendance matches exact half-day weighting, including ties', () => {
  assert.equal(attendancePercentage({ records: 0, present: 0, half_day: 0 }), null);
  assert.equal(attendancePercentage({ records: 3, present: 1, half_day: 1 }), 50);
  assert.equal(attendancePercentage({ records: 32, present: 0, half_day: 1 }), 1.56);
  assert.equal(attendancePercentage({ records: 32, present: 1, half_day: 0 }), 3.13);
  assert.equal(attendancePercentage({ records: 5, present: 0, half_day: 0 }), 0);
});

test('fee questions share an exact canonical representation across languages', () => {
  for (const [text, locale] of [
    ['fee collection summary yesterday', 'en-IN'],
    ['నిన్న ఫీజు వసూళ్ల సారాంశం', 'te-IN'],
    ['बीते कल फीस संग्रह का सारांश', 'hi-IN'],
  ]) {
    const expected = { version: '1.0', intent: 'fees.collection_summary', entity: 'fee_transaction',
      filters: [], time_range: yesterday, locale, output: 'financial_summary' };
    assert.deepEqual(compile(text, today), { ir: expected });
    assert.deepEqual(compile('and 2026-11-07', today, expected).ir.time_range, { from: '2026-11-07', to: '2026-11-07' });
    assert.equal(compile('what about class 8', today, expected).code, 'unsupported');
  }
  assert.equal(compile('fee collection summary', today).code, 'date_required');
  assert.equal(compile('fee collection 2026-10-01 to 2026-11-09', today).code, 'invalid_date');
});

test('every advertised example compiles to one registered operation in each language', () => {
  const result = capabilities({ today, roles: ['admin'], permissions: [] });
  for (const language of result.languages) {
    assert.equal(language.examples.length, result.intents.length);
    assert.deepEqual(language.examples.map(example => compile(example, today, undefined, language.locale).ir?.intent), result.intents);
  }
});

test('growth intent is equivalent across languages and disallows implicit date follow-ups', () => {
  for (const [text, locale] of [
    ['quarterly admission application growth', 'en-IN'],
    ['త్రైమాసిక ప్రవేశ దరఖాస్తుల వృద్ధి', 'te-IN'],
    ['तिमाही प्रवेश आवेदन वृद्धि', 'hi-IN'],
  ]) {
    const result = compile(text, today);
    assert.deepEqual(result.ir, { version: '1.0', intent: 'admissions.application_growth',
      entity: 'school', filters: [], period: 'quarter', time_range: { from: today, to: today },
      locale, output: 'application_growth' });
    assert.equal(compile('and yesterday', today, result.ir).code, 'context_required');
  }
});

test('attendance and fee trends retain period and class across equivalent localized commands', () => {
  for (const text of [
    'quarterly attendance trend for Class 8 A',
    'త్రైమాసిక Class 8 A హాజరు పోలిక',
    'तिमाही Class 8 A की उपस्थिति तुलना',
  ]) {
    const result = compile(text, today);
    assert.equal(result.ir.intent, 'attendance.period_trend');
    assert.equal(result.ir.period, 'quarter');
    assert.deepEqual(result.ir.filters, [{ grade: 8, section: 'A' }]);
    assert.deepEqual(compile('What about Class 7?', today, result.ir).ir.filters, [{ grade: 7 }]);
  }
  assert.equal(compile('monthly fee collection trend', today).ir.period, 'month');
  assert.equal(compile('constructor attendance trend', today).code, 'unsupported');
});

test('relative calendar ranges honor school dates, month boundaries and single-day constraints', () => {
  const phrases = ['daily attendance last week', 'గత వారం రోజువారీ హాజరు', 'पिछले हफ्ते दिनवार उपस्थिति'];
  for (const text of phrases) {
    const result = compile(text, '2026-11-09');
    assert.deepEqual(result.ir.time_range, { from: '2026-11-02', to: '2026-11-08' });
  }
  assert.deepEqual(compile('fee collections by payment method last month', '2026-01-03').ir.time_range,
    { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(compile('daily attendance this week', '2026-11-12').ir.time_range,
    { from: '2026-11-09', to: '2026-11-12' });
  assert.equal(compile('list absent students last month', '2026-01-03').code, 'invalid_date');
});

test('exam schedule and morning transport compile exact equivalents and retain date-only follow-ups', () => {
  const today = '2025-10-01';
  for (const [intent, samples, range, output, limit] of [
    ['exams.schedule', ['Scheduled exams tomorrow', 'రేపు షెడ్యూల్ చేసిన పరీక్షలు', 'आने वाले कल निर्धारित परीक्षाएँ'],
      { from: '2025-10-02', to: '2025-10-02' }, 'scheduled_exams', 24],
    ['transport.morning_trip_exceptions', ['Morning bus departure exceptions today', 'ఈరోజు ఉదయం బయలుదేరని బస్సులు', 'आज सुबह किन बसों का प्रस्थान दर्ज नहीं है'],
      { from: today, to: today }, 'morning_trip_exceptions', 20],
  ]) {
    samples.forEach((sample, index) => {
      const locale = ['en-IN', 'te-IN', 'hi-IN'][index];
      const parsed = compile(sample, today);
      assert.deepEqual(parsed, { ir: { version: '1.0', intent, entity: 'school', filters: [], time_range: range, locale, output, limit } });
      assert.equal(compile('and yesterday', today, parsed.ir).ir.time_range.from, '2025-09-30');
    });
  }
  assert.equal(compile('morning bus departure exceptions tomorrow', today).code, 'invalid_date');
});

test('repeated absence wording, mixed scripts and narrowing preserve the threshold and calendar window', () => {
  const today = '2025-10-13';
  for (const [sample, locale] of [
    ['Which students in Class 8 A missed at least three working days this month?', 'en-IN'],
    ['ఈ నెల Class ౮ A లో కనీసం ౩ పని రోజులు గైర్హాజరైన విద్యార్థులు', 'te-IN'],
    ['इस महीने Class ८ A में कम से कम ३ कार्य दिवस अनुपस्थित विद्यार्थी', 'hi-IN'],
  ]) {
    const result = compile(sample, today);
    assert.deepEqual(result.ir, { version: '1.0', intent: 'attendance.repeated_absences', entity: 'student',
      filters: [{ grade: 8, section: 'A' }], minimum: 3, output: 'repeated_absences', limit: 50,
      time_range: { from: '2025-10-01', to: today }, locale });
    assert.deepEqual(compile('Only Class 7', today, result.ir).ir.filters, [{ grade: 7 }]);
    assert.equal(compile('and last month', today, result.ir).ir.minimum, 3);
  }
  const count = compile('how many students were absent in Class 8 A yesterday', today).ir;
  assert.deepEqual(compile('show the students behind that total', today, count).ir,
    { ...count, intent: 'attendance.list_absent', output: 'table', limit: 50 });
  assert.equal(compile('show the students behind that total', today).code, 'context_required');
});

test('latest common published exam comparison compiles across languages and requires distinct sections', () => {
  const today = '2025-10-13';
  for (const [sample, locale] of [
    ['Compare Class 8 A and 8 B in the latest published maths exam', 'en-IN'],
    ['Class ౮ A మరియు Class ౮ B తాజా ప్రచురిత గణితం పరీక్ష పోలిక', 'te-IN'],
    ['Class ८ A और कक्षा ८ B की नवीनतम प्रकाशित गणित परीक्षा की तुलना', 'hi-IN'],
  ]) {
    const ir = compile(sample, today).ir;
    assert.deepEqual(ir, { version: '1.0', intent: 'exams.compare_sections', entity: 'class_section',
      filters: [{ grade: 8, section: 'A' }, { grade: 8, section: 'B' }], subject: 'mathematics',
      time_range: { from: today, to: today }, locale, output: 'exam_cohort_comparison' });
    assert.equal(compile('and yesterday', today, ir).ir.subject, 'mathematics');
  }
  assert.equal(compile('compare Class 8 A and Class 8 A in the latest published maths exam', today).code, 'ambiguous');
  assert.equal(compile('compare Class 8 A and Class 8 in the latest published maths exam', today).code, 'section_required');
});

test('management reports default to the last complete month and retain dates for a year-over-year follow-up', () => {
  const today = '2026-03-08';
  for (const [question, locale] of [
    ['Monthly management report', 'en-IN'], ['నెలవారీ యాజమాన్య నివేదిక', 'te-IN'], ['मासिक प्रबंधन रिपोर्ट', 'hi-IN'],
  ]) {
    const { ir } = compile(question, today);
    assert.deepEqual(ir, { version: '1.0', intent: 'school.management_report', entity: 'school', filters: [],
      output: 'management_report', compare_last_year: false, time_range: { from: '2026-02-01', to: '2026-02-28' }, locale });
    const comparison = compile('compare with last year', today, ir).ir;
    assert.deepEqual(comparison.time_range, ir.time_range);
    assert.equal(comparison.compare_last_year, true);
  }
});

test('parent term briefs compile across languages and validate names and admission references separately', () => {
  const today = '2025-10-13';
  for (const [sample, locale] of [
    ['Parent meeting brief for admission number ADM-141 this term', 'en-IN'],
    ['ఈ టర్మ్ అడ్మిషన్ నంబర్ ADM-141 తల్లిదండ్రుల సమావేశ నివేదిక', 'te-IN'],
    ['इस सत्र में प्रवेश संख्या ADM-141 के लिए अभिभावक बैठक विवरण', 'hi-IN'],
  ]) {
    assert.deepEqual(compile(sample, today).ir, { version: '1.0', intent: 'students.parent_meeting_brief',
      entity: 'student', filters: [], student: { kind: 'admission', value: 'adm-141' }, period: 'this_term',
      time_range: { from: today, to: today }, locale, output: 'parent_meeting_brief' });
  }
  assert.deepEqual(compile('Parent meeting brief for student named Alpha Singh', today).ir.student,
    { kind: 'name', value: 'alpha singh' });
  assert.equal(compile('Parent meeting brief for admission number ADM-141 last term', today).ir.period, 'last_term');
});

test('approved expense categories and exact route references compile without exposing internal IDs', () => {
  const today = '2025-10-02';
  for (const [question, locale] of [
    ['Approved expenses by category yesterday', 'en-IN'],
    ['నిన్న ఆమోదించిన ఖర్చులు', 'te-IN'],
    ['बीते कल स्वीकृत खर्च', 'hi-IN'],
  ]) {
    assert.deepEqual(compile(question, today).ir, { version: '1.0', intent: 'accounts.approved_expenses',
      entity: 'school', filters: [], time_range: { from: '2025-10-01', to: '2025-10-01' }, locale,
      output: 'approved_expenses', limit: 20 });
  }
  for (const question of ['Transport capacity for Route 4', 'రవాణా సామర్థ్యం మార్గం Route ౪', 'परिवहन क्षमता मार्ग Route ४']) {
    assert.equal(compile(question, today).ir.route_reference, 'route 4');
  }
});

test('approved plan gaps preserve the current snapshot on class narrowing across three locales', () => {
  const today = '2025-10-02';
  for (const [question, locale] of [
    ['Which subjects in Class 8 are behind the approved teaching plan and by how much?', 'en-IN'],
    ['Class ౮ లో ఆమోదిత బోధన ప్రణాళిక కంటే వెనుకబడిన విషయాలు', 'te-IN'],
    ['कक्षा ८ में स्वीकृत शिक्षण योजना से पीछे चल रहे विषय', 'hi-IN'],
  ]) {
    const { ir } = compile(question, today);
    assert.deepEqual(ir, { version: '1.0', intent: 'academics.plans_behind', entity: 'class_section',
      filters: [{ grade: 8 }], time_range: { from: today, to: today }, locale, output: 'plans_behind', limit: 24 });
    assert.deepEqual(compile('only Class 8 A', today, ir).ir.filters, [{ grade: 8, section: 'A' }]);
    assert.equal(compile('and yesterday', today, ir).code, 'unsupported');
  }
});

test('ambiguous principal shorthand asks for the missing detail before executing a report', () => {
  for (const [phrases, code] of [
    [['Latest exam', 'తాజా పరీక్ష', 'नवीनतम परीक्षा'], 'exam_needs_scope'],
    [['Fees due', 'బకాయి ఫీజులు', 'बकाया फीस'], 'fee_needs_ledger'],
    [['Staff missing', 'సిబ్బంది గైర్హాజరు', 'कर्मचारी गायब'], 'staff_needs_status'],
  ]) {
    for (const phrase of phrases) assert.equal(compile(phrase, '2025-10-02').code, code);
  }
});

test('uncovered-period questions compile exact tomorrow windows in all three languages', () => {
  const today = '2025-10-01';
  for (const [question, locale] of [
    ['Which periods still need cover tomorrow?', 'en-IN'],
    ['రేపు ప్రత్యామ్నాయ ఉపాధ్యాయుడు అవసరమైన పీరియడ్లు', 'te-IN'],
    ['आने वाले कल किन पीरियडों के लिए वैकल्पिक शिक्षक चाहिए', 'hi-IN'],
  ]) {
    assert.deepEqual(compile(question, today).ir, { version: '1.0', intent: 'academics.uncovered_periods',
      entity: 'school', filters: [], time_range: { from: '2025-10-02', to: '2025-10-02' }, locale,
      output: 'uncovered_periods', limit: 24 });
  }
});

test('partial registers and exact fee dimensions compile identically and survive follow-ups', () => {
  for (const [index, phrase] of [
    'Please which classes have incomplete attendance today?',
    'దయచేసి ఈరోజు హాజరు నమోదు అసంపూర్తిగా ఉన్న తరగతులు',
    'कृपया आज किन कक्षाओं की उपस्थिति अधूरी है',
  ].entries()) {
    assert.deepEqual(compile(phrase, today), { ir: { version: '1.0', intent: 'attendance.unmarked_classes',
      entity: 'class_section', filters: [], time_range: { from: today, to: today }, locale: ['en-IN', 'te-IN', 'hi-IN'][index],
      output: 'unmarked_classes', limit: 30, register_mode: 'incomplete' } });
    assert.equal(compile('yesterday', today, compile(phrase, today).ir).ir.register_mode, 'incomplete');
  }
  for (const [index, phrase] of [
    'Overdue school fees above ₹5,000.01 for Class 8 A',
    'Class ౮ A లో ౫౦౦౦.౦౧ కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు',
    'Class ८ A में ५०००.०१ से अधिक बकाया स्कूल फीस',
  ].entries()) {
    const expected = { version: '1.0', intent: 'fees.overdue_school_fees', entity: 'student', filters: [{ grade: 8, section: 'A' }],
      time_range: { from: today, to: today }, locale: ['en-IN', 'te-IN', 'hi-IN'][index], output: 'school_fee_dues', limit: 50, minimum_due: '5000.01' };
    assert.deepEqual(compile(phrase, today), { ir: expected });
    assert.equal(compile('Only Class 7', today, expected).ir.minimum_due, '5000.01');
    assert.equal(compile('yesterday', today, expected).code, 'unsupported');
  }
  for (const [index, phrase] of [
    'What did we collect this month by ledger and payment method?',
    'ఈ నెల లెడ్జర్ మరియు చెల్లింపు పద్ధతి వారీగా ఫీజు వసూళ్లు',
    'इस महीने खाते और भुगतान विधि के अनुसार फीस संग्रह',
  ].entries()) {
    const expected = { version: '1.0', intent: 'fees.payment_methods', entity: 'fee_transaction', filters: [],
      time_range: { from: '2026-11-01', to: today }, locale: ['en-IN', 'te-IN', 'hi-IN'][index], output: 'fee_payment_methods', by_ledger: true };
    assert.deepEqual(compile(phrase, today), { ir: expected });
    assert.equal(compile('last month', today, expected).ir.by_ledger, true);
  }
  for (const input of ['overdue school fees above -1', 'overdue school fees above 1e6', 'overdue school fees above 12,34', 'overdue school fees above 1000000000']) {
    assert.equal('ir' in compile(input, today), false, input);
  }
});

test('mixed-language requested attendance and polite wording preserve exact meaning', () => {
  for (const [phrase, locale] of [
    ['Class 8 A attendance ఈ నెల ఎలా ఉంది?', 'te-IN'],
    ['Class 8 A की इस महीने attendance दिखाओ', 'hi-IN'],
  ]) assert.deepEqual(compile(phrase, today), { ir: ir('attendance.summary', locale, [{ grade: 8, section: 'A' }], { from: '2026-11-01', to: today }) });
  for (const phrase of ['admission applications by stage', 'pending approvals by type']) {
    const previous = compile(phrase, today).ir;
    assert.equal(compile('last month', today, previous).code, 'unsupported');
  }
});

test('weekly workload uses the full school week without changing attendance date semantics', () => {
  for (const [index, phrase] of ['Which teachers have the highest workload this week?',
    'ఈ వారం ఉపాధ్యాయుల పీరియడ్ల సంఖ్య', 'इस हफ्ते शिक्षकों के निर्धारित पीरियड'].entries()) {
    assert.deepEqual(compile(phrase, '2026-11-11'), { ir: { version: '1.0', intent: 'academics.teacher_workload', entity: 'school',
      filters: [], time_range: { from: '2026-11-09', to: '2026-11-15' }, locale: ['en-IN', 'te-IN', 'hi-IN'][index], output: 'teacher_workload', limit: 50 } });
  }
  const current = compile('teacher workload this week', '2026-11-11').ir;
  assert.deepEqual(compile('last week', '2026-11-11', current).ir.time_range, { from: '2026-11-02', to: '2026-11-08' });
  assert.deepEqual(compile('attendance summary this week', '2026-11-11').ir.time_range, { from: '2026-11-09', to: '2026-11-11' });
  assert.deepEqual(compile('teacher workload last week', '2024-03-04').ir.time_range, { from: '2024-02-26', to: '2024-03-03' });
  assert.equal(compile('teacher workload this month', '2026-11-11').code, 'invalid_date');
  assert.equal(compile('teacher workload 2026-11-16', '2026-11-11').code, 'invalid_date');
});

test('overdue library loans compile to one current-snapshot operation in every locale', () => {
  for (const [index, phrase] of ['Which library loans are overdue?', 'గడువు దాటిన గ్రంథాలయ పుస్తకాల రుణాలు', 'पुस्तकालय की अतिदेय पुस्तकें'].entries()) {
    const expected = { version: '1.0', intent: 'library.overdue_loans', entity: 'school', filters: [],
      time_range: { from: today, to: today }, locale: ['en-IN', 'te-IN', 'hi-IN'][index], output: 'overdue_library_loans', limit: 20 };
    assert.deepEqual(compile(phrase, today), { ir: expected });
    assert.equal(compile('last month', today, expected).code, 'unsupported');
  }
});

test('management date follow-up retains the year-over-year comparison basis', () => {
  const first = compile('management report last month', today).ir;
  const comparison = compile('compare with last year', today, first).ir;
  const changed = compile('and this month', today, comparison).ir;
  assert.equal(changed.compare_last_year, true);
  assert.deepEqual(changed.time_range, { from: '2026-11-01', to: today });
});

test('confirmed enrollment comparisons compile identical calendar windows and preserve the metric on date follow-ups', () => {
  for (const [index, phrase] of ['Compare confirmed enrollments this month with last year',
    'ఈ నెల విద్యార్థులుగా మారిన ప్రవేశాలను గత సంవత్సరంతో పోల్చండి',
    'इस महीने हुए पुष्ट नामांकन की पिछले वर्ष से तुलना करें'].entries()) {
    const expected = { version: '1.0', intent: 'admissions.enrollment_comparison', entity: 'school', filters: [],
      time_range: { from: '2026-11-01', to: today }, locale: ['en-IN', 'te-IN', 'hi-IN'][index], output: 'enrollment_comparison' };
    assert.deepEqual(compile(phrase, today), { ir: expected });
    assert.equal(compile('last month', today, expected).ir.intent, expected.intent);
    assert.equal(compile('only Class 8 A', today, expected).code, 'ambiguous');
  }
});
