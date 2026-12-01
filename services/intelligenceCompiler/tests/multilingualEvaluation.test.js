import test from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '../../../dist/intelligenceCompiler/parser.js';

const today = '2026-11-11';
const thisMonth = { from: '2026-11-01', to: today };
const yesterday = { from: '2026-11-10', to: '2026-11-10' };
const todayRange = { from: today, to: today };

test('development examples from user request map to canonical queries in all three languages', () => {
  // 1. "How many students absent today?" and "Today absent students count please."
  const q1a = compile('How many students absent today?', today);
  const q1b = compile('Today absent students count please.', today);
  assert.equal('ir' in q1a, true);
  assert.equal('ir' in q1b, true);
  assert.equal(q1a.ir.intent, 'attendance.count_absent');
  assert.equal(q1b.ir.intent, 'attendance.count_absent');
  assert.deepEqual(q1a.ir.time_range, todayRange);
  assert.deepEqual(q1b.ir.time_range, todayRange);

  // 2. "Class eight A attendance this month" and "Show attendance for class 8 section A this month."
  const q2a = compile('Class eight A attendance this month', today);
  const q2b = compile('Show attendance for class 8 section A this month.', today);
  assert.equal('ir' in q2a, true);
  assert.equal('ir' in q2b, true);
  assert.equal(q2a.ir.intent, 'attendance.summary');
  assert.equal(q2b.ir.intent, 'attendance.summary');
  assert.deepEqual(q2a.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(q2b.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(q2a.ir.time_range, thisMonth);
  assert.deepEqual(q2b.ir.time_range, thisMonth);

  // 3. "Class 8 A attendance ఈ నెల ఎలా ఉంది?" and "ఈ నెల Class 8 A హాజరు చూపించండి."
  const q3a = compile('Class 8 A attendance ఈ నెల ఎలా ఉంది?', today);
  const q3b = compile('ఈ నెల Class 8 A హాజరు చూపించండి.', today);
  assert.equal('ir' in q3a, true);
  assert.equal('ir' in q3b, true);
  assert.equal(q3a.ir.intent, 'attendance.summary');
  assert.equal(q3b.ir.intent, 'attendance.summary');
  assert.equal(q3a.ir.locale, 'te-IN');
  assert.equal(q3b.ir.locale, 'te-IN');
  assert.deepEqual(q3a.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(q3b.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(q3a.ir.time_range, thisMonth);
  assert.deepEqual(q3b.ir.time_range, thisMonth);

  // 4. "Class 8 A की इस महीने attendance दिखाओ" and "इस महीने कक्षा आठ A की उपस्थिति बताइए."
  const q4a = compile('Class 8 A की इस महीने attendance दिखाओ', today);
  const q4b = compile('इस महीने कक्षा आठ A की उपस्थिति बताइए.', today);
  assert.equal('ir' in q4a, true);
  assert.equal('ir' in q4b, true);
  assert.equal(q4a.ir.intent, 'attendance.summary');
  assert.equal(q4b.ir.intent, 'attendance.summary');
  assert.equal(q4a.ir.locale, 'hi-IN');
  assert.equal(q4b.ir.locale, 'hi-IN');
  assert.deepEqual(q4a.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(q4b.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(q4a.ir.time_range, thisMonth);
  assert.deepEqual(q4b.ir.time_range, thisMonth);
});

test('development speech & language corpus evaluates interpretation, clarification, and rejection rates', () => {
  const corpus = {
    // A: Grammatical variations, omitted articles, filler words, stuttering
    grammatical: [
      { text: 'uh how many student absent today please', expected: 'attendance.count_absent', locale: 'en-IN' },
      { text: 'today absent count please', expected: 'attendance.count_absent', locale: 'en-IN' },
      { text: 'class class 8 attendance this month', expected: 'attendance.summary', locale: 'en-IN' },
      { text: 'show attendance for class 8 today', expected: 'attendance.summary', locale: 'en-IN' },
      { text: 'who is absent today', expected: 'attendance.list_absent', locale: 'en-IN' },
      { text: 'ఈరోజు ఎంతమంది పిల్లలు గైర్హాజరయ్యారు', expected: 'attendance.count_absent', locale: 'te-IN' },
      { text: 'ఈ నెల 8 తరగతి హాజరు చూపించండి', expected: 'attendance.summary', locale: 'te-IN' },
      { text: 'దయచేసి ఈరోజు హాజరు నమోదు కాని తరగతులు చెప్పండి', expected: 'attendance.unmarked_classes', locale: 'te-IN' },
      { text: 'आज कितने बच्चे अनुपस्थित हैं बताइए', expected: 'attendance.count_absent', locale: 'hi-IN' },
      { text: 'इस महीने कक्षा 8 की उपस्थिति बताइए', expected: 'attendance.summary', locale: 'hi-IN' },
      { text: 'कृपया आज कौन अनुपस्थित था दिखाओ', expected: 'attendance.list_absent', locale: 'hi-IN' },
    ],

    // B: Code switching / Mixed language
    codeSwitching: [
      { text: 'today absent count ఎంత?', expected: 'attendance.count_absent', locale: 'te-IN' },
      { text: 'Class 8 A attendance ఈ రోజు', expected: 'attendance.summary', locale: 'te-IN' },
      { text: 'Class 8 B attendance ఈ నెల', expected: 'attendance.summary', locale: 'te-IN' },
      { text: 'आज absent count कितना है', expected: 'attendance.count_absent', locale: 'hi-IN' },
      { text: 'Class 8 A attendance आज', expected: 'attendance.summary', locale: 'hi-IN' },
      { text: 'कक्षा 8 बी attendance इस महीने', expected: 'attendance.summary', locale: 'hi-IN' },
    ],

    // C: Speech homophones, spoken numbers and currency amounts
    speechAndNumbers: [
      { text: 'Class ate A attendance this month', expected: 'attendance.summary', locale: 'en-IN' },
      { text: 'overdue school fees above fifty thousand', expected: 'fees.overdue_school_fees', locale: 'en-IN' },
      { text: 'overdue school fees above fifteen thousand', expected: 'fees.overdue_school_fees', locale: 'en-IN' },
      { text: 'overdue school fees above 50 thousand', expected: 'fees.overdue_school_fees', locale: 'en-IN' },
      { text: 'యాభై వేల కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు', expected: 'fees.overdue_school_fees', locale: 'te-IN' },
      { text: 'పదిహేను వేల కంటే ఎక్కువ గడువు దాటిన పాఠశాల ఫీజులు', expected: 'fees.overdue_school_fees', locale: 'te-IN' },
      { text: 'पचास हजार से अधिक बकाया स्कूल फीस', expected: 'fees.overdue_school_fees', locale: 'hi-IN' },
      { text: 'पंद्रह हजार से अधिक बकाया स्कूल फीस', expected: 'fees.overdue_school_fees', locale: 'hi-IN' },
    ],

    // D: Ambiguous speech and competing interpretations (MUST clarify, never execute blindly)
    ambiguousSpeech: [
      { text: 'Class eight B or D attendance', expectedCode: 'section_required' },
      { text: 'Class 8 A or B attendance', expectedCode: 'section_required' },
      { text: 'Class 8 A/B attendance', expectedCode: 'section_required' },
      { text: 'Overdue school fees above fifteen or fifty thousand', expectedCode: 'amount_required' },
      { text: 'Overdue school fees above 15000 or 50000', expectedCode: 'amount_required' },
      { text: 'बकाया फीस', expectedCode: 'fee_needs_ledger' },
      { text: 'తాజా పరీక్ష', expectedCode: 'exam_needs_scope' },
      { text: 'సిబ్బంది గైర్హాజరు', expectedCode: 'staff_needs_status' },
    ],

    // E: Negation and directional differences (MUST reject, never invert meaning)
    negationSafety: [
      { text: 'how many students not absent today', expectedCode: 'unsupported' },
      { text: 'who was not absent yesterday', expectedCode: 'unsupported' },
      { text: 'students not absent today count', expectedCode: 'unsupported' },
      { text: 'ఈరోజు గైర్హాజరు కాని విద్యార్థులు', expectedCode: 'unsupported' },
      { text: 'आज अनुपस्थित नहीं विद्यार्थी', expectedCode: 'unsupported' },
    ],

    // F: Clean rejection of unsupported queries
    unsupportedQueries: [
      { text: 'weather forecast for tomorrow', expectedCode: 'unsupported' },
      { text: 'delete all student records', expectedCode: 'unsupported' },
      { text: 'show me lunch menu', expectedCode: 'unsupported' },
      { text: 'who won the cricket match', expectedCode: 'unsupported' },
    ],
  };

  for (const group of Object.values(corpus)) {
    for (const item of group) {
      const result = compile(item.text, today);
      if (item.expectedCode) assert.equal(result.code, item.expectedCode, item.text);
      else {
        assert.equal(result.ir?.intent, item.expected, item.text);
        assert.equal(result.ir.locale, item.locale);
      }
    }
  }
});

test('follow-up understanding preserves scope and metrics across language switches', () => {
  // Turn 1 in English: "How many students were absent yesterday?"
  const turn1 = compile('How many students were absent yesterday?', today);
  assert.equal('ir' in turn1, true);
  assert.equal(turn1.ir.intent, 'attendance.count_absent');
  assert.deepEqual(turn1.ir.time_range, yesterday);

  // Turn 2 in Telugu: "Class 8 A మాత్రమే."
  const turn2 = compile('Class 8 A మాత్రమే.', today, turn1.ir);
  assert.equal('ir' in turn2, true);
  assert.equal(turn2.ir.intent, 'attendance.count_absent');
  assert.equal(turn2.ir.locale, 'te-IN');
  assert.deepEqual(turn2.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(turn2.ir.time_range, yesterday);

  // Turn 3 in Hindi: "पिछले महीने का दिखाओ."
  const turn3 = compile('पिछले महीने का दिखाओ.', today, turn2.ir);
  assert.equal(turn3.code, 'invalid_date');
  assert.equal(turn3.locale, 'hi-IN');

  // Verify English "What about last month?" preserves scope
  const turn1En = compile('Class eight A attendance this month', today);
  const turn2En = compile('What about last month?', today, turn1En.ir);
  assert.equal('ir' in turn2En, true);
  assert.deepEqual(turn2En.ir.filters, [{ grade: 8, section: 'A' }]);
  assert.deepEqual(turn2En.ir.time_range, { from: '2026-10-01', to: '2026-10-31' });
});

test('a recognized grade without a date asks only for the date', () => {
  const result = compile('Class ate A attendance', today);
  assert.equal('code' in result, true);
  assert.equal(result.code, 'date_required');
  assert.equal(result.suggestion, undefined);
});

test('spoken dates require a year and named month; threshold units retain paise', () => {
  for (const question of ['count absent October first 2026', 'count absent ౧ అక్టోబర్ ౨౦౨౬',
    'count absent एक अक्टूबर २०२६']) {
    assert.deepEqual(compile(question, today).ir?.time_range, { from: '2026-10-01', to: '2026-10-01' });
  }
  assert.equal(compile('count absent 31 February 2026', today).code, 'invalid_date');
  assert.equal(compile('count absent 03/04/2026', today).code, 'unsupported');
  assert.equal(compile('overdue school fees above 1.5 thousand rupees', today).ir.minimum_due, '1500.00');
});

test('synthetic recognizer outcomes distinguish missing or changed speech from parser coverage', t => {
  // Reference/observed pairs are constructed, not recorded. These counts are diagnostic, not word error rates.
  const examples = [
    ['count absent today', null, 'empty'],
    ['నిన్న హాజరు సారాంశం', null, 'empty'],
    ['overdue school fees above fifteen thousand', 'overdue school fees above fifty thousand', 'changed'],
    ['class eight B attendance today', 'class eight D attendance today', 'changed'],
    ['how many students not absent today', 'how many students absent today', 'changed'],
    ['class eight A attendance today', 'class ate A attendence today', 'usable'],
    ['నేడు ఎంతమంది విద్యార్థులు గైర్హాజరయ్యారు', 'నేడు ఎంతమంది పిల్లలు గైర్హాజరయ్యారు', 'usable'],
    ['आज कितने विद्यार्थी अनुपस्थित हैं', 'आज कितने बच्चे अनुपस्थित हैं', 'usable'],
    ['fee collection today', 'today fee collections please', 'usable'],
    ['overdue library loans', 'which books are past the return date', 'usable'],
  ];
  const outcomes = { noTranscript: 0, meaningChanged: 0, usableExactIR: 0, usableRejected: 0 };
  for (const [intended, observed, label] of examples) {
    if (observed === null) { outcomes.noTranscript++; continue; }
    const parsed = compile(observed, today);
    const reference = compile(intended, today);
    if (label === 'changed') {
      assert.notDeepEqual(parsed.ir, reference.ir);
      outcomes.meaningChanged++;
    } else if (!parsed.ir) outcomes.usableRejected++;
    else {
      assert.deepEqual(parsed.ir, reference.ir);
      outcomes.usableExactIR++;
    }
  }
  t.diagnostic(JSON.stringify(outcomes));
  assert.equal(outcomes.usableExactIR + outcomes.usableRejected, 5);
});

test('conversational school reports retain the same operation and window across languages', () => {
  for (const [intent, en, te, hi] of [
    ['library.overdue_loans', 'overdue library books', 'గడువు దాటిన లైబ్రరీ పుస్తకాలు', 'लाइब्रेरी की अतिदेय किताबें'],
    ['fees.collection_summary', 'fees collected this month', 'ఈ నెల ఫీజు కలెక్షన్ ఎంత', 'इस महीने कितनी फीस जमा हुई'],
    ['staff.on_leave', 'who is on leave today', 'ఈరోజు ఎవరు సెలవులో ఉన్నారు', 'आज कौन छुट्टी पर है'],
    ['academics.teacher_workload', 'teacher periods today', 'నేడు టీచర్ల పీరియడ్లు', 'आज शिक्षकों के पीरियड'],
    ['school.morning_briefing', 'today morning briefing', 'నేడు స్కూల్ బ్రీఫింగ్', 'आज की स्कूल ब्रीफिंग दिखाओ'],
  ]) {
    const first = compile(en, today).ir;
    assert.equal(first?.intent, intent);
    for (const [text, locale] of [[te, 'te-IN'], [hi, 'hi-IN']]) {
      assert.deepEqual(compile(text, today).ir, { ...first, locale });
    }
  }
});
