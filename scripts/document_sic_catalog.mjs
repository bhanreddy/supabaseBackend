import { writeFile } from 'node:fs/promises';
import { capabilities } from '../dist/intelligenceCompiler/engine.js';
import { operations } from '../dist/intelligenceCompiler/planner.js';

const catalog = capabilities({ roles: ['admin'], permissions: [], today: '2026-11-11' });
const permission = (intent, op) => intent === 'school.management_report'
  ? 'attendance.view AND fees.view AND (admissions.view OR admin.manage) AND (academic_planner.risk OR academics.manage); planner enabled'
  : op.permissions.length ? op.permissions.join(op.anyPermission ? ' OR ' : ' AND ') : 'Authenticated management; caller-owned records';
const jobs = module => ['fees', 'accounts', 'admissions'].includes(module) ? 'Financial/admissions review; weekly and month-end'
  : ['exams', 'academics', 'students'].includes(module) ? 'Academic review or parent meeting; weekly/term/on demand'
    : module === 'documents' ? 'Event preparation and authorized document lookup; on demand'
      : 'Morning operations; daily or on demand';
const lines = [
  '# Verified intent and question catalog', '',
  `Updated 11 November 2026. **${catalog.intents.length} registered read operations.** This snapshot comes from the active registry and report metadata; paraphrases and query dimensions do not increase the count.`, '',
  'Regenerate after `npm run build:sic` with `node scripts/document_sic_catalog.mjs`.', '',
  'Every entry below is supported within its stated definition by local parser and Express/PGlite fixtures, including equivalent factual answers in English, Telugu and Hindi. Actual replies also pass the Expo validator and renderer. This does not establish real JWT/RLS, production performance or native-device behavior.', '',
  'Intended roles: a verified school principal with the listed current grants, or the existing school administrator management role. No independent owner role or cross-school entitlement was found. An owner with the existing school admin role follows that role; an owner label alone grants nothing.', '',
  'Each factual source includes tables, date window, eligible count, retrieval time and calculation version. See [Metric definitions](METRIC_DEFINITIONS.md) for denominators, nulls, current snapshots and truncation. See [Principal and owner responsibilities](PRINCIPAL_QUESTION_CATALOG.md) for broader questions and [Known limitations](KNOWN_LIMITATIONS.md) for blockers.', '',
];
for (const [index, intent] of catalog.intents.entries()) {
  const op = operations[intent];
  const report = catalog.reports.find(report => report.intent === intent);
  lines.push(`## ${intent}`, '', `- Job/frequency: ${jobs(op.module)}.`,
    `- Principal permission: \`${permission(intent, op)}\`.`,
    `- Source tables: ${report.tables.map(table => `\`${table}\``).join(', ')}.`,
    `- Date interpretation: ${report.periods}.`,
    `- Definition / expected answer: ${report.includes}`,
    `- Calculation: \`${op.calculation}\`, version 1.0. Maximum output: ${op.maxResults}.`,
    '- Verification: `parser.test.js`, `contract.test.js`, and the full-registry three-language HTTP/Expo fixture test. Local support only.',
    ...catalog.languages.flatMap(language => [
      `- ${language.locale}: “${language.examples[index]}”`,
      ...(report.examples?.[language.locale] ?? []).map(example => `  - Additional runnable form: “${example}”`),
    ]), '');
}
await writeFile(new URL('../docs/intelligence-compiler/INTENT_CATALOG.md', import.meta.url), lines.join('\n'));
