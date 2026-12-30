import { relativeDateRange, type RelativeDate } from './periods.js';
import { admissionRef, pendingSchema, canonicalSchema, day, documentTerms, version } from './contracts.js';
import type { CalendarPeriod, CanonicalQuery, Clarification, DateRange, Locale, PendingQuestion, Scope } from './contracts.js';
import { operations } from './planner.js';
import { extendedIntents } from './wireSchema.js';
import { en } from './language/en.js';
import { hi } from './language/hi.js';
import { te } from './language/te.js';
import type { Command, LanguagePack } from './language/types.js';

export const packs = [en, te, hi] as const;
const digitSets = ['०१२३४५६७८९', '౦౧౨౩౪౫౬౭౮౯'];
const digit = new Map(digitSets.flatMap(set => [...set].map((char, index) => [char, String(index)] as const)));
const safeJoins = /(?<=[\p{Script=Telugu}\p{Script=Devanagari}])[\u200c\u200d](?=[\p{Script=Telugu}\p{Script=Devanagari}])/gu;

export function normalize(text: string): string {
  return text.normalize('NFKC').replace(safeJoins, '').toLowerCase()
    .replace(/[०-९౦-౯]/gu, char => digit.get(char) ?? char)
    .trim().replace(/[?.।॥！!]+$/u, '').trim().replace(/\s+/gu, ' ');
}

function language(text: string, fallback: Locale): Locale {
  const te = /\p{Script=Telugu}/u.test(text);
  const hi = /\p{Script=Devanagari}/u.test(text);
  if (te === hi) return fallback;
  return te ? 'te-IN' : 'hi-IN';
}

type DateExpression = RelativeDate | DateRange;
type Uncertainty = 'section_required' | 'date_required' | 'amount_required' | 'ambiguous';
type Candidate = { uncertainty?: Uncertainty; command: Command; scopes: Scope[]; date?: DateExpression; terms?: string; period?: CalendarPeriod; minimum?: number; amount?: string };
type Part = { uncertainty?: Uncertainty; end: number; scope?: Scope; date?: DateExpression; terms?: string; period?: CalendarPeriod; minimum?: number; amount?: string };

const aliases = new Map(packs.map(pack => [pack, new Map(Object.entries(pack.aliases).map(([alias, word]) => [normalize(alias), normalize(word)]))]));
const grammar = packs.flatMap(pack => Object.entries(pack.rules).flatMap(([command, rules]) =>
  rules.map(rule => {
    const symbols = normalize(rule).split(' ').map(word => aliases.get(pack)!.get(word) ?? word);
    return { pack, command: command as Command, symbols, lookup: symbols.some(word => ['$terms', '$admission', '$subject'].includes(word)) };
  })));

const gradeWords: Record<string, number> = {
  one: 1, '1st': 1, first: 1, 'ఒకటి': 1, '1వ': 1, 'ఒకటవ': 1, 'एक': 1, '1वीं': 1, 'पहला': 1, 'पहली': 1,
  two: 2, '2nd': 2, second: 2, 'రెండు': 2, '2వ': 2, 'రెండవ': 2, 'दो': 2, '2वीं': 2, 'दूसरा': 2, 'दूसरी': 2,
  three: 3, '3rd': 3, third: 3, 'మూడు': 3, '3వ': 3, 'మూడవ': 3, 'तीन': 3, '3वीं': 3, 'तीसरा': 3, 'तीसरी': 3,
  four: 4, '4th': 4, fourth: 4, 'నాలుగు': 4, '4వ': 4, 'నాల్గవ': 4, 'నాలుగవ': 4, 'चार': 4, '4वीं': 4, 'चौथा': 4, 'चौथी': 4,
  five: 5, '5th': 5, fifth: 5, 'ఐదు': 5, '5వ': 5, 'ఐదవ': 5, 'पांच': 5, 'पाँच': 5, '5वीं': 5, 'पांचवीं': 5, 'पाँचवीं': 5,
  six: 6, '6th': 6, sixth: 6, 'ఆరు': 6, '6వ': 6, 'ఆరవ': 6, 'छह': 6, 'छः': 6, '6वीं': 6, 'छठा': 6, 'छठी': 6,
  seven: 7, '7th': 7, seventh: 7, 'ఏడు': 7, '7వ': 7, 'ఏడవ': 7, 'सात': 7, '7वीं': 7, 'सातवां': 7, 'सातवीं': 7,
  eight: 8, ate: 8, '8th': 8, eighth: 8, 'ఎనిమిది': 8, '8వ': 8, 'ఎనిమిదవ': 8, 'आठ': 8, '8वीं': 8, 'आठवां': 8, 'आठवीं': 8,
  nine: 9, '9th': 9, ninth: 9, 'తొమ్మిది': 9, '9వ': 9, 'తొమ్మిదవ': 9, 'नौ': 9, '9वीं': 9, 'नौवां': 9, 'नौवीं': 9,
  ten: 10, '10th': 10, tenth: 10, 'పది': 10, '10వ': 10, 'పదవ': 10, 'दस': 10, '10वीं': 10, 'दसवां': 10, 'दसवीं': 10,
  eleven: 11, '11th': 11, eleventh: 11, 'పదకొండు': 11, '11వ': 11, 'పదకొండవ': 11, 'ग्यारह': 11, '11वीं': 11, 'ग्यारहवां': 11, 'ग्यारहवीं': 11,
  twelve: 12, '12th': 12, twelfth: 12, 'పన్నెండు': 12, '12వ': 12, 'పన్నెండవ': 12, 'बारह': 12, '12वीं': 12, 'बारहवां': 12, 'बारहवीं': 12,
};
const sectionCharMap: Record<string, string> = {
  'ఏ': 'a', 'ఎ': 'a', 'ए': 'a',
  'బి': 'b', 'బీ': 'b', 'बी': 'b', 'ब': 'b',
  'సి': 'c', 'సీ': 'c', 'सी': 'c', 'स': 'c',
  'డి': 'd', 'డీ': 'd', 'डी': 'd', 'ड': 'd',
};

function parseGrade(token: string): { grade: number; section?: string } | null {
  if (!token) return null;
  const mapped = Object.hasOwn(gradeWords, token) ? gradeWords[token] : undefined;
  if (mapped !== undefined) return { grade: mapped };
  const match = /^(1[0-2]|[1-9])([a-z])?$/i.exec(token);
  if (match) return { grade: Number(match[1]), section: match[2]?.toUpperCase() };
  return null;
}

function simpleScopeAt(tokens: string[], start: number, pack: LanguagePack): Part[] {
  const classWords = [...pack.scopeWords, 'class', 'grade', 'std', 'standard'];
  const sectionWords = [...pack.sectionWords, 'section', 'sec'];
  const first = tokens[start] ?? '';
  const second = tokens[start + 1] ?? '';
  const third = tokens[start + 2] ?? '';

  // Order 1: classWord + grade (e.g. "class 8", "class eight", "class 8 a", "class 8 section a")
  if (classWords.includes(first)) {
    const parsed = parseGrade(second);
    if (parsed) {
      const { grade } = parsed;
      if (parsed.section) {
        return [{ end: start + 2, scope: { grade, section: parsed.section } }];
      }
      const end = start + 2;
      const scope = { grade };
      const sectionStart = sectionWords.includes(tokens[end] ?? '') ? end + 1 : end;
      const rawLetter = tokens[sectionStart] ?? '';
      const letter = (Object.hasOwn(sectionCharMap, rawLetter) ? sectionCharMap[rawLetter]! : rawLetter).toLowerCase();
      return [
        { end, scope },
        ...(/^[a-z]$/.test(letter) ? [{ end: sectionStart + 1, scope: { grade, section: letter.toUpperCase() } }] : []),
      ];
    }
  }

  // Order 2: grade + classWord (e.g. "8 class", "8th class", "8 తరగతి", "8 వ తరగతి")
  // Or: grade + section + classWord (e.g. "8 a class", "8 a తరగతి")
  const parsedFirst = parseGrade(first);
  if (parsedFirst) {
    const { grade } = parsedFirst;
    if (parsedFirst.section && classWords.includes(second)) {
      return [{ end: start + 2, scope: { grade, section: parsedFirst.section } }];
    }
    const rawSecondLetter = (Object.hasOwn(sectionCharMap, second) ? sectionCharMap[second]! : second).toLowerCase();
    if (/^[a-z]$/.test(rawSecondLetter) && classWords.includes(third)) {
      return [{ end: start + 3, scope: { grade, section: rawSecondLetter.toUpperCase() } }];
    }
    if (classWords.includes(second)) {
      const end = start + 2;
      const scope = { grade };
      const sectionStart = sectionWords.includes(tokens[end] ?? '') ? end + 1 : end;
      const rawLetter = tokens[sectionStart] ?? '';
      const letter = (Object.hasOwn(sectionCharMap, rawLetter) ? sectionCharMap[rawLetter]! : rawLetter).toLowerCase();
      return [
        { end, scope },
        ...(/^[a-z]$/.test(letter) ? [{ end: sectionStart + 1, scope: { grade, section: letter.toUpperCase() } }] : []),
      ];
    }
  }

  return [];
}

const alternatives = new Set(['or', 'and', '/', 'లేదా', 'या']);
function bareScopeAt(tokens: string[], start: number, pack: LanguagePack): Part[] {
  const fallback = /^([1-9]|1[0-2])([a-z])$/.exec(tokens[start] ?? '');
  const precise = simpleScopeAt(tokens, start, pack);
  const separatedGrade = pack === te && /^(?:[1-9]|1[0-2])$/.test(tokens[start] ?? '') ? Number(tokens[start]) : null;
  const separatedSection = tokens[start + 1] ?? '';
  const letter = Object.hasOwn(sectionCharMap, separatedSection) ? sectionCharMap[separatedSection]! : separatedSection;
  if (!precise.length && separatedGrade !== null && /^[a-z]$/.test(letter)) {
    return [{ end: start + 2, scope: { grade: separatedGrade, section: letter.toUpperCase() } }];
  }
  return !precise.length && fallback ? [{ end: start + 1, scope: {
    grade: Number(fallback[1]), section: fallback[2]!.toUpperCase(),
  } }] : precise;
}

function scopeAt(tokens: string[], start: number, pack: LanguagePack): Part[] {
  return bareScopeAt(tokens, start, pack).flatMap(part => {
    if (!part.scope?.section || !alternatives.has(tokens[part.end] ?? '')) return [part];
    const next = part.end + 1;
    const second = tokens[next] ?? '';
    const shorthand: Part[] = /^[a-z]$/.test(sectionCharMap[second] ?? second)
      ? [{ ...part, end: next + 1, uncertainty: 'section_required' }] : [];
    const spelledOut = tokens[part.end] === 'and' ? [] : bareScopeAt(tokens, next, pack).map((other): Part => ({
      ...part, end: other.end, uncertainty: other.scope?.grade === part.scope?.grade && other.scope?.section
        ? 'section_required' : 'ambiguous',
    }));
    return [part, ...shorthand, ...spelledOut];
  });
}

const datePhrases = new Map<LanguagePack, { words: string[]; date: RelativeDate }[]>(packs.map(pack =>
  [pack, Object.entries({ ...en.dates, ...pack.dates }).map(([phrase, date]) => ({ words: phrase.split(' '), date }))]));
const monthNumbers = new Map([
  'january february march april may june july august september october november december',
  'జనవరి ఫిబ్రవరి మార్చి ఏప్రిల్ మే జూన్ జూలై ఆగస్టు సెప్టెంబర్ అక్టోబర్ నవంబర్ డిసెంబర్',
  'जनवरी फरवरी मार्च अप्रैल मई जून जुलाई अगस्त सितंबर अक्टूबर नवंबर दिसंबर',
].flatMap(names => names.split(' ').map((name, i) => [name, String(i + 1).padStart(2, '0')] as const)));

const dateShape = /^\d{4}-\d{2}-\d{2}$/;
function singleDateAt(tokens: string[], start: number, pack: LanguagePack): Part[] {
  const relative = datePhrases.get(pack)!.flatMap(({ words, date }) => {
    return words.every((word, index) => word === tokens[start + index]) ? [{ end: start + words.length, date }] : [];
  });
  const from = tokens[start] ?? '';
  const to = tokens[start + 2] ?? '';
  // A named month and explicit year make the day/month order unambiguous.
  const second = tokens[start + 1] ?? '';
  const month = monthNumbers.get(from) ?? monthNumbers.get(second);
  if (month && /^\d{4}$/.test(to)) {
    const ordinal = monthNumbers.has(from) ? second : from;
    const dayMatch = /^(\d{1,2})(?:st|nd|rd|th)?$/.exec(ordinal);
    const dayValue = dayMatch?.[1] ?? (Object.hasOwn(gradeWords, ordinal) && ordinal !== 'ate' ? gradeWords[ordinal] : undefined);
    if (dayValue !== undefined) {
      const value = `${to}-${month}-${String(dayValue).padStart(2, '0')}`;
      return [{ end: start + 3, date: { from: value, to: value } }];
    }
  }
  if (!dateShape.test(from)) return relative;
  return [
    { end: start + 1, date: { from, to: from } },
    ...(tokens[start + 1] === pack.rangeSeparator && dateShape.test(to) ? [{ end: start + 3, date: { from, to } }] : []),
  ];
}

function dateAt(tokens: string[], start: number, pack: LanguagePack): Part[] {
  return singleDateAt(tokens, start, pack).flatMap(part => {
    const connector = tokens[part.end];
    if (!connector || connector === 'and' || !alternatives.has(connector)) return [part];
    return [part, ...singleDateAt(tokens, part.end + 1, pack).map((other): Part => ({
      end: other.end, uncertainty: 'date_required',
    }))];
  });
}

function searchTermsAt(tokens: string[], offset: number): Part[] {
  const terms = documentTerms.safeParse(tokens.slice(offset).join(' '));
  return terms.success ? [{ end: tokens.length, terms: terms.data }] : [];
}

const spokenAmounts: Record<string, string> = {
  'fifty thousand': '50000.00', 'fifteen thousand': '15000.00', 'ten thousand': '10000.00',
  'twenty thousand': '20000.00', 'five thousand': '5000.00', 'one lakh': '100000.00',
  'యాభై వేలు': '50000.00', 'ఐభై వేలు': '50000.00', 'పదిహేను వేలు': '15000.00',
  'పది వేలు': '10000.00', 'ఇరవై వేలు': '20000.00', 'ఐదు వేలు': '5000.00', 'లక్ష': '100000.00',
  'యాభై వేల': '50000.00', 'ఐభై వేల': '50000.00', 'పదిహేను వేల': '15000.00',
  'పది వేల': '10000.00', 'ఇరవై వేల': '20000.00', 'ఐదు వేల': '5000.00',
  'పచాస్ హజార్': '50000.00', 'पचास हजार': '50000.00', 'पचास हज़ार': '50000.00',
  'पंद्रह हजार': '15000.00', 'पंद्रह हज़ार': '15000.00', 'दस हजार': '10000.00',
  'बीस हजार': '20000.00', 'पाँच हजार': '5000.00', 'पांच हजार': '5000.00', 'एक लाख': '100000.00',
};

function amountValueAt(tokens: string[], offset: number): Part[] {
  const token = tokens[offset] ?? '';
  const next = tokens[offset + 1] ?? '';
  if (/^₹?(?:\d{1,9}|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d{1,2})?$/.test(token)) {
    const [whole, fraction = ''] = token.replace(/[₹,]/g, '').split('.');
    const factor = ['thousand', 'k', 'వేల', 'వేలు', 'हजार', 'हज़ार'].includes(next) ? 1000n
      : ['lakh', 'లక్ష', 'लाख'].includes(next) ? 100000n : 1n;
    const paise = (BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'))) * factor;
    return [{ end: offset + (factor === 1n ? 1 : 2), amount: `${paise / 100n}.${String(paise % 100n).padStart(2, '0')}` }];
  }
  const two = `${token} ${next}`.trim();
  if (next && Object.hasOwn(spokenAmounts, two)) return [{ end: offset + 2, amount: spokenAmounts[two] }];
  if (Object.hasOwn(spokenAmounts, token)) return [{ end: offset + 1, amount: spokenAmounts[token] }];
  return [];
}

const currencyUnits = new Set(['rupee', 'rupees', 'रुपये', 'रुपए', 'रुपया', 'రూపాయలు', 'రూపాయల']);
function simpleAmountAt(tokens: string[], offset: number): Part[] {
  return amountValueAt(tokens, offset).map(part =>
    currencyUnits.has(tokens[part.end] ?? '') ? { ...part, end: part.end + 1 } : part);
}

function amountAt(tokens: string[], offset: number): Part[] {
  const amounts = simpleAmountAt(tokens, offset);
  // Both sides must be recognized amounts. A shared scale occurs in "fifteen or fifty thousand".
  for (const split of [offset + 1, offset + 2]) {
    if (!alternatives.has(tokens[split] ?? '')) continue;
    const right = simpleAmountAt(tokens, split + 1)[0];
    if (!right) continue;
    const left = amounts.some(part => part.end === split)
      || (split === offset + 1 && Object.hasOwn(spokenAmounts, `${tokens[offset]} ${tokens[split + 2]}`));
    if (left) return [...amounts, { end: right.end, uncertainty: 'amount_required' }];
  }
  return amounts;
}

const digitWords = new Map(['zero one two three four five six seven eight nine',
  'సున్నా ఒకటి రెండు మూడు నాలుగు ఐదు ఆరు ఏడు ఎనిమిది తొమ్మిది',
  'शून्य एक दो तीन चार पांच छह सात आठ नौ'].flatMap(words =>
  words.split(' ').map((word, index) => [word, String(index)] as const)));
digitWords.set('पाँच', '5');
digitWords.set('जीरो', '0');
function admissionAt(tokens: string[], start: number): Part[] {
  let digits = '';
  let end = start;
  while (end < tokens.length && digitWords.has(tokens[end]!)) digits += digitWords.get(tokens[end++]!);
  if (end > start + 1) return [{ end, terms: digits }];
  const token = tokens[start];
  return admissionRef.safeParse(token).success ? [{ end: start + 1, terms: token }] : [];
}

const minimumWords: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  రెండు: 2, మూడు: 3, నాలుగు: 4, ఐదు: 5, ఆరు: 6, ఏడు: 7, ఎనిమిది: 8, తొమ్మిది: 9, పది: 10,
  दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, सात: 7, आठ: 8, नौ: 9, दस: 10,
};

function candidates(text: string, speechCleanup = false): Candidate[] {
  const raw = text.split(' ');
  if (raw.length > 40) return [];
  const dates = new Map<LanguagePack, Map<number, Part[]>>(packs.map(pack => [pack, new Map()]));
  const normalized = new Map(packs.map(pack => [pack, raw.map(word => aliases.get(pack)!.get(word) ?? word)]));
  return grammar.flatMap(({ pack, command, symbols, lookup }) => {
    if (speechCleanup && lookup) return [];
    const tokens = normalized.get(pack)!;
    const cache = dates.get(pack)!;
    function matchedDate(offset: number) {
      let options = cache.get(offset);
      if (!options) { options = dateAt(tokens, offset, pack); cache.set(offset, options); }
      return options;
    }
    function parse(index: number, offset: number, scopes: Scope[], date?: DateExpression, terms?: string, period?: CalendarPeriod, minimum?: number, amount?: string, uncertainty?: Uncertainty): Candidate[] {
      if (index === symbols.length) return offset === tokens.length ? [{ command, scopes, date, terms, period, minimum, amount, uncertainty }] : [];
      const symbol = symbols[index];
      const token = tokens[offset] ?? '';
      const periodAtOffset = Object.hasOwn(pack.periods, token) ? pack.periods[token] : undefined;
      const parts = symbol === '$scope' ? scopeAt(tokens, offset, pack)
        : symbol === '$peer' ? scopeAt(['class', ...tokens.slice(offset)], 0, pack).map(part => ({ ...part, end: offset + part.end - 1 }))
        : symbol === '$date' ? matchedDate(offset)
          : symbol === '$period' && periodAtOffset ? [{ end: offset + 1, period: periodAtOffset }]
          : symbol === '$amount' ? amountAt(tokens, offset)
          : symbol === '$minimum'
            ? (/^(?:[2-9]|[12][0-9]|3[01])$/.test(token)
                ? [{ end: offset + 1, minimum: Number(token) }]
                : Object.hasOwn(minimumWords, token) ? [{ end: offset + 1, minimum: minimumWords[token] }] : [])
          : symbol === '$subject' ? Array.from({ length: Math.min(5, raw.length - offset) }, (_, index) => {
            const end = offset + index + 1;
            const subject = documentTerms.safeParse(raw.slice(offset, end).join(' '));
            return subject.success ? [{ end, terms: /^(maths?|mathematics|గణితం|गणित)$/.test(subject.data) ? 'mathematics' : subject.data }] : [];
          }).flat()
          : symbol === '$terms' ? searchTermsAt(raw, offset)
            : symbol === '$admission' ? admissionAt(raw, offset)
              : symbol === tokens[offset] ? [{ end: offset + 1 }] : [];
      return (parts as Part[]).flatMap(part =>
        parse(index + 1, part.end, part.scope ? [...scopes, part.scope] : scopes, part.date ?? date, part.terms ?? terms, part.period ?? period, part.minimum ?? minimum, part.amount ?? amount, part.uncertainty ?? uncertainty));
    }
    return parse(0, 0, []);
  });
}

const fillerWords = ('kids pupils missing missing out turn turned up skipped bunked received brought money came roll roster ' +
  'next upcoming notices diary submission submitted pending collections shop collected compare period due enough ' +
  'lo entha evaru ee roju ninna fees kitna tha aaj kal bacche nahi aaye kitne pichle mahine iss hafte ' +
  'పిల్లలు రాలేదు రాలేదో వచ్చారు ఎంత ఎంతమంది ఎన్ని ఈరోజు నిన్న ఈనెల పోయినవారం వసూలైంది ' +
  'बच्चे कितने आए नहीं आज कल इस महीने जमा हुआ बाकी कितना').split(/\s+/u);
const safeWords = new Set([
  ...fillerWords,
  ...packs.flatMap(pack => [
    ...Object.keys(pack.aliases), ...Object.values(pack.aliases), ...Object.keys(pack.dates), ...Object.keys(pack.periods),
    ...Object.values(pack.rules).flat(),
  ]).flatMap(phrase => normalize(phrase).match(/[\p{L}\p{M}]+/gu) ?? []),
]);

function longestSlots(tokens: string[], find: (tokens: string[], at: number, pack: LanguagePack) => Part[]) {
  const result: { start: number; part: Part }[] = [];
  for (let start = 0; start < tokens.length; start++) {
    const parts = packs.flatMap(pack => find(tokens, start, pack)).sort((a, b) => b.end - a.end);
    const best = parts[0];
    if (!best) continue;
    if (parts.some(part => part.end === best.end && JSON.stringify(part) !== JSON.stringify(best))) return null;
    result.push({ start, part: best });
    start = best.end - 1;
  }
  return result;
}

const reportSynonyms = ([
  [/(?:did not|didn['’]t) (?:turn up|come(?: to school)?)|missed school|were away|were out/gu, 'absent'],
  [/గైర్హాజరయ్యారు|గైర్హాజరు|బడికి రాలేదు|రాలేదో|రాలేదు|स्कूल नहीं आए|नहीं आए|अनुपस्थित थे|अनुपस्थित/gu, 'absent'],
  [/how much did we collect (?:in )?(?:school )?fees|how much (?:school )?fees did we collect|(?:what was the |how much )?fee money (?:that )?came in|(?:school )?fees collected/gu, 'fee collection'],
  [/स्कूल की फीस कितनी जमा हुई|పాఠశాల ఫీజులు ఎంత వచ్చాయి|స్కూల్ ఫీజులు ఎంత వచ్చాయి/gu, 'fee collection'],
  [/what['’]s coming up on the school calendar|what is coming up on the school calendar|which upcoming events are on the calendar|what school events are coming up/gu, 'upcoming school events'],
  [/स्कूल में कौन से कार्यक्रम आने वाले हैं|स्कूल के आने वाले कार्यक्रम|పాఠశాలలో ఏ కార్యక్రమాలు రాబోతున్నాయి|స్కూల్లో ఏ కార్యక్రమాలు రాబోతున్నాయి/gu, 'upcoming school events'],
  [/which notices are active|which notices are still live/gu, 'active notices'],
  [/how many certificates did we issue|how many certificates were issued/gu, 'issued certificates'],
  [/which classes (?:have )?posted (?:their |the )?diar(?:y|ies)/gu, 'which classes posted diary'],
  [/which exam has missing marks|which exams have missing marks/gu, 'missing marks'],
  [/how far along is (?:the )?syllabus|how much of (?:the )?syllabus is (?:done|complete)/gu, 'syllabus coverage'],
  [/how many students (?:have )?submitted (?:their |the )?assignments/gu, 'assignment completion'],
  [/how are student interventions progressing/gu, 'student intervention status'],
  [/ఎంత మంది|ఎంతమంది|ఎన్ని|कितने/gu, 'how many'],
  [/ఎవరెవరు|ఎవరు|कौन-कौन|कौन/gu, 'who'],
  [/(?:pupils?|kids|children|students?|పిల్లలు|విద్యార్థులు|बच्चे|विद्यार्थी|छात्र)/gu, 'student'],
] as const).map(([pattern, value]) => [new RegExp(`(?<![\\p{L}\\p{M}])(?:${pattern.source})(?![\\p{L}\\p{M}])`, 'gu'), value] as const);
const phraseWords = (text: string) => text.match(/[\p{L}\p{M}'’-]+/gu) ?? [];
const phraseGlue = new Set(['a', 'the', 'were', 'was', 'are', 'is', 'ఉన్నారు', 'లో', 'కి', 'में', 'थे', 'हैं']);
const slotGlue = new Set(['in', 'for', 'on', 'during', 'లో', 'కి', 'में', 'को']);
function replaceReportSynonyms(phrase: string) {
  for (const [pattern, value] of reportSynonyms) {
    phrase = phrase.replace(pattern, value);
  }
  return phrase;
}

function reportPhrase(words: string[]) {
  const phrase = replaceReportSynonyms(words.join(' '));
  const tokens = phraseWords(phrase).filter(word => !phraseGlue.has(word));
  // Hindi and Telugu can place the question word and the absence verb on either side of the subject.
  if (tokens.includes('absent') && tokens.every(word => ['who', 'how', 'many', 'student', 'absent'].includes(word))) {
    if (tokens.includes('who') && !tokens.includes('how') && !tokens.includes('many')) return 'who absent';
    if (tokens.includes('how') && tokens.includes('many') && !tokens.includes('who')) return 'how many student absent';
  }
  return tokens.join(' ');
}

const reportPhrases = new Map<string, Map<Command, Set<string>>>();
for (const { command, symbols } of grammar) {
  if (!Object.hasOwn(operations, command) || symbols.some(word => word.startsWith('$') && !['$scope', '$date'].includes(word))) continue;
  const slots = symbols.filter(word => word.startsWith('$'));
  if (new Set(slots).size !== slots.length) continue;
  const phrase = reportPhrase(symbols.filter((word, index) => !word.startsWith('$')
    && !(slotGlue.has(word) && symbols[index + 1]?.startsWith('$'))));
  if (!phrase) continue;
  const commands = reportPhrases.get(phrase) ?? new Map<Command, Set<string>>();
  const forms = commands.get(command) ?? new Set<string>();
  forms.add(slots.sort().join(' '));
  commands.set(command, forms);
  reportPhrases.set(phrase, commands);
}

function paraphraseCandidates(text: string): Candidate[] {
  // Keep particles inside known expressions (such as "fee money came in") before detaching dates.
  const tokens = replaceReportSynonyms(text).replace(/,(?=\s)/gu, '').split(' ');
  const dates = longestSlots(tokens, dateAt);
  const scopes = longestSlots(tokens, scopeAt);
  if (!dates || !scopes || dates.length > 1 || scopes.length > 1) return [];
  const date = dates[0];
  const scope = scopes[0];
  if (date && scope && date.start < scope.part.end && scope.start < date.part.end) return [];
  const remaining = [...tokens];
  for (const slot of [...dates, ...scopes]) {
    for (let index = slot.start; index < slot.part.end; index++) remaining[index] = '';
    if (slotGlue.has(tokens[slot.start - 1] ?? '')) remaining[slot.start - 1] = '';
  }
  // A paraphrase has to account for the whole question. Unknown words, IDs and operators must survive matching.
  const words = remaining.filter(Boolean);
  if (words.some(word => !/^[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*$/u.test(word))) return [];
  const phrase = reportPhrase(words);
  const form = [date && '$date', scope && '$scope'].filter(Boolean).join(' ');
  const dated = scope ? '$date $scope' : '$date';
  return [...(reportPhrases.get(phrase) ?? [])].flatMap(([command, forms]) => {
    if (!forms.has(form) && (date || !forms.has(dated))) return [];
    return [{ command, scopes: scope?.part.scope ? [scope.part.scope] : [], date: date?.part.date,
      uncertainty: date?.part.uncertainty && scope?.part.uncertainty ? 'ambiguous' : date?.part.uncertainty ?? scope?.part.uncertainty }];
  });
}

export function safeLanguageInput(text: string) {
  if (/@|https?:|\b(?:admission (?:no|number|id)|phone|aadhaar|student named|password|roll number)\b/iu.test(text)) return null;
  const normalized = normalize(text).replace(/[,;،]/gu, ' ');
  const tokens = normalized.trim().split(/\s+/u);
  const dates = longestSlots(tokens, dateAt);
  const scopes = longestSlots(tokens, scopeAt);
  if (!dates || !scopes || dates.length > 1 || scopes.length > 1 || [...dates, ...scopes].some(item => item.part.uncertainty)) return null;
  const explicitDate = dates[0];
  const explicitScope = scopes[0];
  if (explicitDate && explicitScope && explicitDate.start < explicitScope.part.end && explicitScope.start < explicitDate.part.end) return null;
  const masked = [...tokens];
  for (const item of [explicitDate, explicitScope]) {
    if (!item) continue;
    for (let i = item.start; i < item.part.end; i++) masked[i] = i === item.start ? (item === explicitDate ? '[date]' : '[class]') : '';
  }
  // Unknown words, names and unrecognized numbers never leave the server.
  const words = masked.filter(Boolean).map(word => /^\[(?:class|date)\]$/.test(word)
    ? word : /^[\p{L}\p{M}]+$/u.test(word) && safeWords.has(word) ? word : '[masked]');
  if (words.filter(word => !word.startsWith('[')).length < 2
    || masked.some(word => !word.startsWith('[') && /\d/u.test(word))) return null;
  const date = explicitDate?.part.date;
  return { maskedText: words.join(' '), date, scope: explicitScope?.part.scope };
}

// Restrict suggestions to the grammar vocabulary. A suggestion never executes.
const corrections = ['absent', 'attendance', 'students', 'yesterday', 'compare', 'calendar'];
function oneEdit(left: string, right: string): boolean {
  if (left === right || Math.abs(left.length - right.length) > 1) return false;
  const offset = [...left].findIndex((char, index) => char !== right[index]);
  if (offset < 0) return true;
  const a = left.slice(offset);
  const b = right.slice(offset);
  return a.slice(1) === b || a === b.slice(1) || a.slice(1) === b.slice(1)
    || (a[0] === b[1] && a[1] === b[0] && a.slice(2) === b.slice(2));
}

function suggest(text: string, locale: Locale): string | undefined {
  if (locale === 'te-IN') {
    const tokens = text.split(' ');
    const feeQuestion = singleDateAt(tokens, 0, te).find(({ end }) =>
      /^(?:fees? collection|ఫీజు కలెక్షన్|fees? వసూళ్లు) (?:అయితా|అయిందా)$/u.test(tokens.slice(end).join(' ')));
    if (feeQuestion) return `${tokens.slice(0, feeQuestion.end).join(' ')} ఎంత ఫీజు వసూలైంది?`;
  }
  if (!/^[a-z0-9 -]+$/.test(text)) return;
  const words = text.split(' ');
  if (words.length > 15) return;
  const suggestions = new Set(words.flatMap((word, index) => {
    if (corrections.includes(word) || !/^[a-z]{4,12}$/.test(word)) return [];
    return corrections.filter(target => oneEdit(word, target)).map(target =>
      words.map((part, i) => i === index ? target : part).join(' ')).filter(phrase =>
      candidates(phrase, true).length || paraphraseCandidates(phrase).length === 1);
  }));
  return suggestions.size === 1 ? [...suggestions][0] : undefined;
}

export type ParseResult = { ir: CanonicalQuery } | { code: Clarification; locale: Locale; suggestion?: string; pending?: PendingQuestion };

const reportIntents = new Set<string>(extendedIntents);
const monthReports = new Set(['certificates.issued', 'academics.assignment_completion']);

function compileExtended(candidate: Candidate, today: string, locale: Locale, previous?: CanonicalQuery): ParseResult | undefined {
  const follow = candidate.command === 'follow_date' || candidate.command === 'follow_class';
  const prior = follow && previous?.output === 'operations_report' ? previous : undefined;
  const intent = prior?.intent ?? candidate.command;
  if (!reportIntents.has(intent)) return;
  const { date, terms, scopes } = candidate;
  const shift = (days: number) => new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10);
  const time_range = typeof date === 'string' ? relativeDateRange(today, date) : date ?? prior?.time_range ?? (
    intent === 'calendar.upcoming' ? { from: today, to: shift(6) }
      : monthReports.has(intent) ? relativeDateRange(today, 'this_month') : { from: today, to: today });
  if (intent === 'calendar.upcoming' ? time_range.from < today : time_range.to > today) return { code: 'invalid_date', locale };
  if (intent === 'diary.coverage' && time_range.from < shift(-14)) return { code: 'invalid_date', locale };
  if (date && !monthReports.has(intent) && intent !== 'calendar.upcoming' && intent !== 'diary.coverage') return { code: 'invalid_date', locale };
  if (intent === 'exams.missing_marks' && !terms) return { code: 'exam_required', locale,
    pending: { awaiting: 'exam_required', intent, locale, filters: [] } };
  if (intent === 'academics.syllabus_coverage' && scopes.some(scope => scope.section)) return { code: 'unsupported', locale };
  const parsed = canonicalSchema.safeParse({ version, intent, entity: 'school', output: 'operations_report', locale, time_range,
    filters: scopes.length ? scopes : prior?.filters ?? [], ...(terms ? { reference: terms } : {}) });
  return parsed.success ? { ir: parsed.data } : { code: 'unsupported', locale };
}

const snapshotIntents = new Set<CanonicalQuery['intent']>([
  'fees.class_defaulters', 'admissions.enquiries_summary', 'staff.pending_leave', 'complaints.pending_summary', 'administration.attention_items',
  'admissions.document_review', 'library.overdue_loans',
  'academics.plans_behind',
  'fees.overdue_school_fees', 'school.overview', 'transport.summary',
  'administration.pending_approvals', 'academics.progress', 'notifications.unread',
  'admissions.stage_summary', 'transport.route_capacity', 'administration.approvals_breakdown',
]);

const questionsNeedingDetail = new Map<string, Clarification>([
  ...['latest exam', 'తాజా పరీక్ష', 'नवीनतम परीक्षा'].map(question => [question, 'exam_needs_scope'] as const),
  ...['fees due', 'బకాయి ఫీజులు', 'बकाया फीस'].map(question => [question, 'fee_needs_ledger'] as const),
  ...['staff missing', 'సిబ్బంది గైర్హాజరు', 'कर्मचारी गायब'].map(question => [question, 'staff_needs_status'] as const),
]);

function requestSlot(code: PendingQuestion['awaiting'], candidate: Candidate, today: string, locale: Locale): ParseResult {
  const { command, date, scopes } = candidate;
  const parsed = pendingSchema.safeParse({
    awaiting: code, intent: command === 'fees_above' ? 'fees.overdue_school_fees' : command, locale,
    filters: code === 'section_required' ? scopes.map(({ grade }) => ({ grade })) : scopes,
    time_range: typeof date === 'string' ? relativeDateRange(today, date) : date,
  });
  return parsed.success ? { code, locale, pending: parsed.data } : { code, locale };
}

function completeSlot(pending: PendingQuestion, input: string): Candidate | undefined {
  const tokens = input.split(' ');
  const base = { command: pending.intent, scopes: pending.filters, date: pending.time_range };
  if (pending.awaiting === 'date_required') {
    const dates = packs.flatMap(pack => singleDateAt(tokens, 0, pack));
    const match = dates.find(part => part.end === tokens.length);
    return match ? { ...base, date: match.date } : undefined;
  }
  if (pending.awaiting === 'amount_required') {
    const part = simpleAmountAt(tokens, 0).find(part => part.end === tokens.length);
    return part ? { ...base, command: 'fees_above', amount: part.amount } : undefined;
  }
  const letter = input.replace(/^(?:section|sec|సెక్షన్|విభాగం|सेक्शन|अनुभाग) /u, '');
  const section = sectionCharMap[letter] ?? letter;
  if (!pending.filters[0]) return;
  if (typeof section === 'string' && /^[a-z]$/.test(section)) {
    return { ...base, scopes: [{ ...pending.filters[0], section: section.toUpperCase() }] };
  }
  const full = packs.flatMap(pack => bareScopeAt(tokens, 0, pack)).find(part =>
    part.end === tokens.length && part.scope?.grade === pending.filters[0]?.grade && part.scope?.section);
  return full?.scope ? { ...base, scopes: [full.scope] } : undefined;
}

export function compile(text: string, today: string, previous?: CanonicalQuery, preferred?: Locale, pending?: PendingQuestion): ParseResult {
  const literal = normalize(text).replace(/,(?= by class$)/u, '').replace(/^(?:(?:could you please|can you please|could you|can you|please|kindly|tell me|show me|give me|దయచేసి|कृपया|ప్లీజ్)[, ]+)+/u, '');
  const locale = language(text, preferred ?? (/[a-z]/i.test(text) ? 'en-IN' : previous?.locale ?? 'en-IN'));
  // Match literal lookup slots first. Dictation cleanup must never change a name, ID or search term.
  const input = literal.replace(/(?:^|\s)(?:uh|um|ah|er),?(?=\s|$)/gu, ' ')
    .replace(/\s+(?:please|kindly|thank you|thanks|దయచేసి|कृपया|ప్లీజ్)$/u, '')
    .replace(/(^|\s)(class|grade|section|attendance|students|count|తరగతి|హాజరు|कक्षा|उपस्थिति)(?:\s+\2)+(?=\s|$)/gu, '$1$2')
    .replace(/(?:^|\s)([a-z])\/([a-z])(?=\s|$)/g, ' $1 / $2').replace(/\s+/g, ' ').trim();
  let matches = candidates(literal);
  if (!matches.length && input !== literal) matches = candidates(input, true);
  if (!matches.length) matches = paraphraseCandidates(input);
  const unique = [...new Map(matches.map(candidate => [JSON.stringify(candidate), candidate])).values()];
  const only = unique.length === 1 ? unique[0] : undefined;
  const completed = pending?.awaiting === 'date_required' && only?.command === 'follow_date'
    ? { command: pending.intent, scopes: pending.filters, date: only.date, uncertainty: only.uncertainty } as Candidate
    : pending && completeSlot(pending, input);
  const examName = pending?.awaiting === 'exam_required' && !unique.length ? documentTerms.safeParse(literal) : undefined;
  const candidate = completed ?? unique[0] ?? (examName?.success
    ? { command: 'exams.missing_marks', scopes: [], terms: examName.data } as Candidate : undefined);
  if (unique.length > 1) return { code: 'ambiguous', locale };
  if (!candidate) {
    const code = questionsNeedingDetail.get(input);
    return code ? { code, locale } : { code: 'unsupported', locale, suggestion: suggest(input, locale) };
  }
  if (candidate.command === 'follow_compare_date') {
    if (previous?.intent !== 'fees.collection_summary' || !candidate.date) return { code: 'context_required', locale };
    const comparison_range = typeof candidate.date === 'string' ? relativeDateRange(today, candidate.date) : candidate.date;
    const merged = canonicalSchema.safeParse({ ...previous, comparison_range, locale });
    return merged.success && comparison_range.to <= today ? { ir: merged.data } : { code: 'invalid_date', locale };
  }
  if (candidate.uncertainty === 'ambiguous') return { code: 'ambiguous', locale };
  if (candidate.uncertainty) return requestSlot(candidate.uncertainty, candidate, today, locale);
  const extended = compileExtended(candidate, today, locale, previous);
  if (extended) return extended;
  const { date, scopes, terms, period } = candidate;
  const command = candidate.command === 'incomplete_registers' ? 'attendance.unmarked_classes'
    : candidate.command === 'fees_above' ? 'fees.overdue_school_fees'
      : candidate.command === 'fees_by_ledger_method' ? 'fees.payment_methods' : candidate.command;
  if (command === 'attendance.period_trend' || command === 'fees.period_trend') {
    return { ir: canonicalSchema.parse({
      version, intent: command, entity: command === 'attendance.period_trend' ? 'student' : 'fee_transaction',
      filters: scopes, period, time_range: { from: today, to: today }, locale,
      output: command === 'attendance.period_trend' ? 'attendance_trend' : 'fee_trend',
    }) };
  }
  if (command === 'monthly_admission_growth' || command === 'quarterly_admission_growth') {
    return { ir: canonicalSchema.parse({
      version, intent: 'admissions.application_growth', entity: 'school', filters: [],
      period: command === 'monthly_admission_growth' ? 'month' : 'quarter',
      time_range: { from: today, to: today }, locale, output: 'application_growth',
    }) };
  }
  if (command === 'students.parent_meeting_brief' || command === 'parent_by_name'
    || command === 'parent_this_term' || command === 'parent_last_term') {
    return { ir: canonicalSchema.parse({
      version, intent: 'students.parent_meeting_brief', entity: 'student', filters: [],
      student: { kind: command === 'parent_by_name' ? 'name' : 'admission', value: terms },
      period: command === 'parent_this_term' ? 'this_term' : command === 'parent_last_term' ? 'last_term' : 'academic_year',
      time_range: { from: today, to: today }, locale, output: 'parent_meeting_brief',
    }) };
  }
  if (command === 'students.profile') {
    return { ir: canonicalSchema.parse({
      version, intent: command, entity: 'student', filters: [], admission_no: terms,
      time_range: { from: today, to: today }, locale, output: 'student_profile',
    }) };
  }
  if (command === 'documents.search_events') {
    return { ir: canonicalSchema.parse({
      version, intent: command, entity: 'event_document', filters: [], terms,
      time_range: { from: today, to: today }, locale, output: 'document_matches', limit: 20,
    }) };
  }
  if (command === 'follow_absent_list') {
    if (previous?.intent !== 'attendance.count_absent' && previous?.intent !== 'attendance.list_absent') {
      return { code: 'context_required', locale };
    }
    return { ir: canonicalSchema.parse({ ...previous, intent: 'attendance.list_absent', output: 'table', limit: 50, locale }) };
  }
  if (command === 'follow_last_year' && previous?.intent !== 'school.management_report') return { code: 'context_required', locale };
  if (command === 'school.management_report' || command === 'follow_last_year'
    || (previous?.intent === 'school.management_report' && command === 'follow_date')) {
    const time_range = command === 'follow_last_year' ? previous!.time_range
      : typeof date === 'string' ? relativeDateRange(today, date) : date ?? relativeDateRange(today, 'last_month');
    const result = canonicalSchema.safeParse({ version, intent: 'school.management_report', entity: 'school', filters: [],
      time_range, locale, output: 'management_report', compare_last_year: command === 'follow_last_year' || (command === 'follow_date' && previous?.intent === 'school.management_report' && previous.compare_last_year) });
    return result.success && time_range.to <= today ? { ir: result.data } : { code: 'invalid_date', locale };
  }
  const follow = command === 'follow_class' || command === 'follow_date' || command === 'follow_compare';
  if (command === 'exams.compare_sections' || (follow && previous?.intent === 'exams.compare_sections')) {
    if (follow && command !== 'follow_date') return { code: 'unsupported', locale };
    const asOf = typeof date === 'string' ? relativeDateRange(today, date) : date ?? { from: today, to: today };
    if (!day.safeParse(asOf.from).success || asOf.from !== asOf.to || asOf.to > today) return { code: 'invalid_date', locale };
    const filters = previous?.intent === 'exams.compare_sections' && follow ? previous.filters : scopes;
    if (filters.some(scope => !scope.section)) return { code: 'section_required', locale };
    const result = canonicalSchema.safeParse({ version, intent: 'exams.compare_sections', entity: 'class_section',
      filters, subject: terms ?? (previous?.intent === 'exams.compare_sections' ? previous.subject : undefined),
      time_range: asOf, locale, output: 'exam_cohort_comparison' });
    return result.success ? { ir: result.data } : { code: 'ambiguous', locale };
  }
  if (follow && (!previous || previous.intent === 'documents.search_events' || previous.intent === 'students.profile' || previous.intent === 'students.parent_meeting_brief' || previous.intent === 'admissions.application_growth' || previous.intent === 'attendance.student_summary')) return { code: 'context_required', locale };
  if (follow && (previous?.intent === 'attendance.period_trend' || previous?.intent === 'fees.period_trend')) {
    if (command === 'follow_class' && previous.intent === 'attendance.period_trend') {
      return { ir: canonicalSchema.parse({ ...previous, filters: scopes, locale }) };
    }
    return { code: 'unsupported', locale };
  }
  if (previous?.intent === 'attendance.compare_classes' && (command === 'follow_class' || command === 'follow_compare')) {
    return { code: 'ambiguous', locale };
  }
  if ((previous?.intent === 'fees.collection_summary' || previous?.intent === 'fees.payment_methods') && (command === 'follow_class' || command === 'follow_compare')) {
    return { code: 'unsupported', locale };
  }
  if (((previous?.intent === 'academics.timetable' || previous?.intent === 'attendance.warning_summary' || previous?.intent === 'attendance.daily_trend' || previous?.intent === 'exams.section_performance') && command === 'follow_compare')
    || (previous?.intent === 'fees.overdue_school_fees' && (command === 'follow_date' || command === 'follow_compare'))
    || (previous?.intent === 'attendance.absent_with_overdue_school_fees' && command === 'follow_compare')) {
    return { code: 'unsupported', locale };
  }
  if (command === 'follow_compare' && previous?.intent === 'attendance.repeated_absences') return { code: 'unsupported', locale };
  if (command === 'follow_compare' && previous && !['attendance.count_absent', 'attendance.list_absent', 'attendance.summary'].includes(previous.intent)) return { code: 'unsupported', locale };
  if (command === 'follow_compare' && !previous?.filters[0]) return { code: 'context_required', locale };

  if (follow && previous?.intent === 'academics.plans_behind' && command !== 'follow_class') return { code: 'unsupported', locale };
  if (follow && previous && snapshotIntents.has(previous.intent) && command === 'follow_date') return { code: 'unsupported', locale };
  if (follow && previous?.intent === 'transport.route_capacity') return { code: 'unsupported', locale };
  if (follow && command !== 'follow_date' && (previous?.intent === 'academics.uncovered_periods' || previous?.intent === 'accounts.approved_expenses' || previous?.intent === 'exams.schedule'
    || previous?.intent === 'transport.morning_trip_exceptions' || previous?.intent === 'school.morning_briefing' || previous?.intent === 'school.management_report')) {
    return { code: 'unsupported', locale };
  }
  if (previous?.output === 'module_summary' && (command !== 'follow_date' || snapshotIntents.has(previous.intent)) && follow) {
    return { code: 'unsupported', locale };
  }
  const intent = command === 'follow_compare' ? 'attendance.compare_classes'
    : command === 'follow_date' || command === 'follow_class' ? previous!.intent : command;
  const filters = command === 'follow_compare' ? [previous!.filters[0]!, ...scopes]
    : command === 'follow_date' ? previous!.filters : scopes;
  const snapshot = snapshotIntents.has(intent);
  if (follow && snapshot && previous?.time_range.to !== today) return { code: 'unsupported', locale };
  let time_range = snapshot ? { from: today, to: today }
    : typeof date === 'string' ? relativeDateRange(today, date)
      : date ?? (follow ? previous?.time_range : undefined);
  if (!time_range) return requestSlot('date_required', candidate, today, locale);
  const metric = command === 'follow_date' && previous?.intent === 'attendance.compare_classes' ? previous.metric
    : command === 'follow_compare' && (previous?.intent === 'attendance.count_absent' || previous?.intent === 'attendance.list_absent')
      ? 'absent' : 'attendance_percentage';
  if ((previous?.intent === 'academics.teacher_workload' || previous?.intent === 'attendance.class_breakdown') && follow && command !== 'follow_date') {
    return { code: 'unsupported', locale };
  }
  const sectionReport = intent === 'academics.timetable' || intent === 'exams.section_performance';
  if (sectionReport && !filters[0]?.section) {
    return requestSlot('section_required', { command: intent, scopes: filters, date: time_range }, today, locale);
  }
  // Workload plans the complete Monday–Sunday week; attendance's week remains week-to-date.
  const weekStart = relativeDateRange(today, 'this_week').from;
  const weekEnd = new Date(Date.parse(weekStart) + 6 * 86400000).toISOString().slice(0, 10);
  if (intent === 'academics.teacher_workload' && date === 'this_week') time_range = { from: weekStart, to: weekEnd };
  const { from, to } = time_range;
  if (intent === 'academics.teacher_workload' && Date.parse(to) - Date.parse(from) >= 7 * 86400000) return { code: 'invalid_date', locale };
  const latest = intent === 'academics.teacher_workload' ? weekEnd : intent === 'academics.uncovered_periods' || intent === 'staff.on_leave' || intent === 'academics.timetable' || intent === 'exams.schedule'
    ? relativeDateRange(today, 'tomorrow').to : today;
  if (!day.safeParse(from).success || !day.safeParse(to).success || to > latest || from > to
    || Date.parse(to) - Date.parse(from) >= 31 * 86_400_000
    || ((intent === 'attendance.list_absent' || intent === 'attendance.count_absent' || sectionReport || intent === 'academics.uncovered_periods' || intent === 'transport.morning_trip_exceptions' || intent === 'attendance.absent_with_overdue_school_fees' || intent === 'attendance.unmarked_classes' || intent === 'staff.on_leave' || intent === 'school.morning_briefing' || metric === 'absent') && from !== to)) {
    return { code: 'invalid_date', locale };
  }

  if (intent === 'attendance.repeated_absences') {
    return { ir: canonicalSchema.parse({
      version, intent, entity: 'student', filters, time_range, locale,
      minimum: candidate.minimum ?? (previous?.intent === intent ? previous.minimum : undefined),
      output: 'repeated_absences', limit: 50,
    }) };
  }
  if (intent === 'academics.plans_behind') {
    return { ir: canonicalSchema.parse({
      version, intent, entity: 'class_section', filters, time_range, locale, output: 'plans_behind', limit: 24,
    }) };
  }
  const moduleSummary = operations[intent].method === 'moduleSummary';
  const operational = intent === 'fees.class_defaulters' ? { output: 'class_fee_defaulters' }
    : intent === 'admissions.enquiries_summary' ? { output: 'admission_enquiries' }
    : intent === 'staff.pending_leave' ? { output: 'staff_pending_leave', limit: 25 }
    : intent === 'complaints.pending_summary' ? { output: 'pending_complaints', limit: 25 }
    : intent === 'administration.attention_items' ? { output: 'attention_items' }
    : intent === 'admissions.enrollment_comparison' ? { output: 'enrollment_comparison' } : intent === 'library.overdue_loans' ? { output: 'overdue_library_loans', limit: 20 } : intent === 'academics.uncovered_periods' ? { output: 'uncovered_periods', limit: 24 }
    : intent === 'accounts.approved_expenses' ? { output: 'approved_expenses', limit: 20 }
    : intent === 'exams.schedule' ? { output: 'scheduled_exams', limit: 24 }
    : intent === 'transport.morning_trip_exceptions' ? { output: 'morning_trip_exceptions', limit: 20 } : null;
  const dimensions = intent === 'attendance.unmarked_classes'
    ? { register_mode: candidate.command === 'incomplete_registers' ? 'incomplete' : follow && previous?.intent === intent ? previous.register_mode : undefined }
    : intent === 'fees.overdue_school_fees'
      ? { minimum_due: candidate.amount ?? (follow && previous?.intent === intent ? previous.minimum_due : undefined) }
      : intent === 'fees.payment_methods'
        ? { by_ledger: candidate.command === 'fees_by_ledger_method' ? true : follow && previous?.intent === intent ? previous.by_ledger : undefined } : {};
  const format = operational ?? (intent === 'attendance.daily_trend' ? { output: 'daily_attendance' }
    : intent === 'fees.payment_methods' ? { output: 'fee_payment_methods' }
    : intent === 'attendance.class_breakdown' ? { output: 'class_attendance', limit: 20 }
    : intent === 'attendance.student_summary' ? { output: 'student_attendance', admission_no: terms }
    : intent === 'academics.teacher_workload' ? { output: 'teacher_workload', limit: 50 }
    : intent === 'exams.section_performance' ? { output: 'exam_performance', limit: 24 }
    : intent === 'attendance.unmarked_classes' ? { output: 'unmarked_classes', limit: 30 }
    : intent === 'staff.on_leave' ? { output: 'staff_leave_list', limit: 25 }
    : intent === 'admissions.stage_summary' ? { output: 'admission_stages', limit: 10 }
    : intent === 'transport.route_capacity' ? { output: 'route_capacity', limit: 20, route_reference: terms }
    : intent === 'administration.approvals_breakdown' ? { output: 'approvals_breakdown', limit: 10 }
    : intent === 'school.morning_briefing' ? { output: 'morning_briefing' }
    : moduleSummary ? { output: 'module_summary' } : intent === 'attendance.warning_summary' ? { output: 'attendance_warnings' } : intent === 'academics.timetable' ? { output: 'timetable', limit: 24 } : intent === 'fees.overdue_school_fees' || intent === 'attendance.absent_with_overdue_school_fees'
    ? { output: 'school_fee_dues', limit: 50 }
    : intent === 'fees.collection_summary' ? { output: 'financial_summary' } : intent === 'attendance.list_absent' ? { output: 'table', limit: 50 }
    : intent === 'attendance.compare_classes' ? { output: 'comparison', metric } : { output: 'kpi' });
  const ir = canonicalSchema.safeParse({ version, intent, entity: intent === 'staff.pending_leave' ? 'staff' : operational || moduleSummary || intent === 'academics.teacher_workload' || intent === 'admissions.stage_summary' || intent === 'transport.route_capacity' || intent === 'administration.approvals_breakdown' || intent === 'school.morning_briefing' ? 'school' : intent === 'staff.on_leave' ? 'staff' : (intent === 'attendance.unmarked_classes' || sectionReport) ? 'class_section' : (intent === 'fees.collection_summary' || intent === 'fees.payment_methods') ? 'fee_transaction' : 'student', filters, time_range, locale, ...format, ...dimensions });
  return ir.success ? { ir: ir.data } : { code: 'ambiguous', locale };
}
