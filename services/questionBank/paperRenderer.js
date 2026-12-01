import { studentQuestion } from './serializers.js';
import { languageCode } from '../paperforge/languageSections.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const english = {
  section: 'Section', part: 'Part', minutes: 'minutes', marks: 'marks', or: 'OR', answer: 'Answer',
  key: 'Teacher key · Restricted', accepted: 'Accepted alternatives', explanation: 'Explanation',
  internal: 'Answer one alternative for each question marked OR.',
  external: (count, total) => `Answer any ${count} of the ${total} questions in this section.`,
  rubric: (source, exam) => `Source rubric is out of ${source}. Convert points earned proportionally to ${exam} exam marks.`,
};
const translations = {
  hi: {
    section: 'खंड', part: 'भाग', minutes: 'मिनट', marks: 'अंक', or: 'अथवा', answer: 'उत्तर',
    key: 'उत्तरमाला · केवल शिक्षकों के लिए', accepted: 'स्वीकार्य वैकल्पिक उत्तर', explanation: 'व्याख्या',
    internal: 'जहाँ ‘अथवा’ दिया है, वहाँ दोनों विकल्पों में से किसी एक का उत्तर लिखिए।',
    external: (count, total) => `इस खंड के ${total} प्रश्नों में से किन्हीं ${count} के उत्तर लिखिए।`,
    rubric: (source, exam) => `मूल अंक योजना ${source} अंकों की है। प्राप्त अंकों को अनुपात में ${exam} अंकों में बदलिए।`,
  },
  te: {
    section: 'విభాగం', part: 'భాగం', minutes: 'నిమిషాలు', marks: 'మార్కులు', or: 'లేదా', answer: 'సమాధానం',
    key: 'జవాబుల సూచిక · ఉపాధ్యాయులకు మాత్రమే', accepted: 'ఆమోదయోగ్యమైన ప్రత్యామ్నాయ జవాబులు', explanation: 'వివరణ',
    internal: '‘లేదా’ ఉన్న ప్రతి ప్రశ్నలో ఏదో ఒకదానికి జవాబు రాయండి.',
    external: (count, total) => `ఈ విభాగంలోని ${total} ప్రశ్నలలో ఏవైనా ${count} ప్రశ్నలకు జవాబులు రాయండి.`,
    rubric: (source, exam) => `మూల మూల్యాంకన పద్ధతి ${source} మార్కులకు ఉంది. సాధించిన మార్కులను దామాషా ప్రకారం ${exam} మార్కులకు మార్చండి.`,
  },
};

function safeMediaUrl(value) {
  const pngPrefix = 'data:image/png;base64,';
  if (value.startsWith(pngPrefix) && !/[^A-Za-z0-9+/=]/.test(value.slice(pngPrefix.length))) return value;
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Use authorized print media');
  }
  return escape(url.href);
}

export function paperAssets(question, teacherKey = false) {
  const assets = question.assets || [];
  const teacherPairs = new Set(assets.filter(a => a.role === 'teacher' && a.pairId).map(a => a.pairId));
  return teacherKey
    ? assets.filter(a => a.role === 'teacher' || !a.pairId || !teacherPairs.has(a.pairId))
    : assets.filter(a => a.role === 'student');
}

const styles = `
  @page { size: A4; margin: 7mm 9mm; }
  @page :first { margin-top: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; color: #101010; font: 10.5pt/1.26 Arial, 'DejaVu Sans', sans-serif; }
  html:lang(hi) body { font-family: 'Noto Sans Devanagari', 'Devanagari Sangam MN', 'Nirmala UI', Mangal, sans-serif; line-height: 1.4; }
  html:lang(te) body { font-family: 'Noto Sans Telugu', 'Telugu Sangam MN', 'Nirmala UI', Gautami, sans-serif; line-height: 1.4; }
  main { margin: auto; }
  main.three-digit { --number-width: 8mm; }
  main.choice-numbers { --number-width: 10mm; }
  .paper-header { text-align: center; margin-bottom: 2.4mm; }
  .school { font-size: 14pt; font-weight: 700; margin: 0 0 0.7mm; overflow-wrap: anywhere; }
  h1 { font-size: 12pt; line-height: 1.2; margin: 0 0 0.9mm; overflow-wrap: anywhere; }
  .exam-details, .key-label { margin: 0.5mm 0 0; font-size: 9pt; }
  .key-label { font-weight: 700; }
  .part-heading { font-size: 12pt; text-align: center; margin: 3mm 0 2mm; break-after: avoid; }
  .section-heading { font-size: 10.5pt; margin: 2.5mm 0 1.6mm; padding-bottom: 0.6mm; border-bottom: 0.25mm solid #888; break-after: avoid; }
  .choice-rule, .choice-divider { font-size: 9pt; margin: 0 0 1.2mm; break-after: avoid; }
  .choice-divider { font-weight: 700; text-align: center; }
  article { margin: 0 0 2.1mm; }
  .stem, .options li, figure { break-inside: avoid; page-break-inside: avoid; }
  .with-options .stem { break-after: avoid; }
  .beside-figure { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 30%); align-items: start; gap: 3mm; }
  .beside-figure figure { margin: 0; }
  .stem { display: grid; grid-template-columns: var(--number-width, 5.5mm) minmax(0, 1fr) max-content; column-gap: 1mm; align-items: baseline; margin: 0; }
  .prompt { white-space: pre-wrap; overflow-wrap: anywhere; }
  .marks { font-size: 9pt; white-space: nowrap; }
  .options { list-style: none; padding: 0; margin: 0.9mm 0 0 calc(var(--number-width, 5.5mm) + 1mm); display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.45mm 4mm; overflow-wrap: anywhere; }
  .options.with-figures { grid-template-columns: minmax(0, 1fr); }
  figure { margin: 0.9mm 0; text-align: center; }
  img { display: block; max-width: 100%; height: auto; object-fit: contain; margin: 0 auto; }
  figcaption { font-size: 8pt; line-height: 1.2; margin-top: 0.6mm; }
  .key { border-left: 0.35mm solid #777; padding-left: 2mm; margin: 1mm 0 0 calc(var(--number-width, 5.5mm) + 1mm); }
  .key p { margin: 0.7mm 0; white-space: pre-wrap; orphans: 2; widows: 2; }
  @media screen { body { background: #eee; padding: 12px; } main { background: white; padding: 7mm 9mm; max-width: 210mm; box-shadow: 0 1px 6px #999; } }
  @media print { .paper-header { padding-top: 7mm; break-after: avoid; } }
`;

/** Callers authorize the snapshot and resolve its exact immutable media before rendering. */
export function renderQuestionPaper({ title = 'Question paper', questions, teacherKey = false, media = new Map(), exam }) {
  const language = languageCode(exam?.language);
  const copy = Object.hasOwn(translations, language) ? translations[language] : english;
  const examDetails = exam ? [exam.classLevel, exam.subject, exam.duration && `${exam.duration} ${copy.minutes}`, exam.marks && `${exam.marks} ${copy.marks}`].filter(Boolean) : [];
  const examTitle = exam?.title?.trim() || title;
  const heading = `<header class="paper-header">
    ${exam?.schoolName ? `<p class="school">${escape(exam.schoolName)}</p>` : ''}
    <h1>${escape(examTitle)}</h1>
    ${examDetails.length ? `<p class="exam-details">${examDetails.map(escape).join(' · ')}</p>` : ''}
    ${teacherKey ? `<p class="key-label">${copy.key}</p>` : ''}
  </header>`;
  const sections = exam?.sections || [];
  const partHeadings = new Map();
  for (const [index, section] of sections.entries()) {
    if (!section.paper_part || section.paper_part === sections[index - 1]?.paper_part) continue;
    let marks = 0;
    for (let next = index; sections[next]?.paper_part === section.paper_part; next++) {
      marks += sections[next].count * sections[next].marks_per_question;
    }
    partHeadings.set(index, `<h2 class="part-heading">${copy.part} ${escape(section.paper_part)} · ${Number(marks.toFixed(8))} ${copy.marks}</h2>`);
  }

  const items = questions.map((original, index) => {
    const question = teacherKey ? original : studentQuestion(original);
    const number = `${original.question_number ?? index + 1}${original.choice_option ? `(${original.choice_option})` : ''}`;
    const marks = exam ? original.marks ?? original.default_marks : original.default_marks ?? original.marks;
    const assets = paperAssets(question, teacherKey).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (assets.some(a => a.placement === 'subpart')) {
      throw Object.assign(new Error('Resolve structured subpart placement before printing'), { statusCode: 422, code: 'ASSET_SUBPART_UNSUPPORTED' });
    }
    const hasOptions = Boolean(question.options?.length);
    const besideStem = assets.length === 1 && !hasOptions && assets[0].placement === 'below_question'
      && assets[0].printWidthMm <= assets[0].printHeightMm;
    const figure = asset => {
      const url = media.get(`${asset.assetId}:${asset.revision}:${asset.checksum}`);
      if (!url) throw Object.assign(new Error('A required figure is unavailable'), { statusCode: 422, code: 'PAPER_FIGURE_UNAVAILABLE' });
      const width = Number(asset.printWidthMm), height = Number(asset.printHeightMm);
      const maximumHeight = asset.placement === 'option' ? 38 : besideStem ? 52 : 42;
      const shrink = Math.min(Math.max(width, height) >= 55 ? 0.8 : 1, 118 / width, maximumHeight / height);
      // A standalone figure can flow onto the next page, so keep its question reference with it.
      const reference = besideStem || asset.placement === 'option' ? '' : `<strong>Q${escape(number)}.</strong> `;
      return `<figure class="${asset.role}"><img src="${safeMediaUrl(url)}" alt="${escape(asset.alt)}" style="width:${(width * shrink).toFixed(2)}mm;aspect-ratio:${width}/${height}"><figcaption>${reference}${escape(asset.alt)}</figcaption></figure>`;
    };
    const above = assets.filter(a => a.placement === 'above_question').map(figure).join('');
    const below = assets.filter(a => a.placement === 'below_question').map(figure).join('');
    const optionAssets = assets.filter(a => a.placement === 'option');
    const options = Array.isArray(question.options) ? `<ol class="options${optionAssets.length ? ' with-figures' : ''}">${question.options.map((option, i) => {
      const id = typeof option === 'string' ? String.fromCharCode(65 + i) : option.id;
      return `<li><b>${escape(id)}.</b> ${escape(typeof option === 'string' ? option : option.text)}${optionAssets.filter(a => a.optionId === id).map(figure).join('')}</li>`;
    }).join('')}</ol>` : '';
    const key = teacherKey ? `<div class="key">
      <p><strong>${copy.answer}</strong> ${escape(Array.isArray(question.correct_answer) ? question.correct_answer.join(', ') : question.correct_answer)}</p>
      ${question.rubric?.criteria?.length && question.default_marks > 0 && Number(marks) !== Number(question.default_marks)
        ? `<p>${escape(copy.rubric(question.default_marks, marks))}</p>` : ''}
      ${question.accepted_alternatives?.length ? `<p>${copy.accepted}: ${question.accepted_alternatives.map(escape).join('; ')}</p>` : ''}
      ${(question.rubric?.criteria || []).map(c => `<p>${escape(c.criterion)} <b>[${escape(c.marks)}]</b></p>`).join('')}
      ${question.rubric?.partial_credit ? `<p>${escape(question.rubric.partial_credit)}</p>` : ''}
      ${question.solution ? `<p>${copy.explanation}: ${escape(question.solution)}</p>` : ''}
    </div>` : '';
    const section = sections[original.section];
    const choiceInstruction = section?.choice?.type === 'external'
      ? copy.external(section.count, section.count + section.choice.count)
      : section?.choice?.type === 'internal' ? copy.internal : '';
    const sectionHeading = section && questions[index - 1]?.section !== original.section
      ? `${partHeadings.get(original.section) || ''}<h2 class="section-heading">${copy.section} ${String.fromCharCode(65 + original.section)} · ${escape(section.section_label || section.question_type)} (${Number((section.count * section.marks_per_question).toFixed(8))} ${copy.marks})</h2>${choiceInstruction ? `<p class="choice-rule">${escape(choiceInstruction)}</p>` : ''}` : '';
    const divider = original.choice_option === 'b' ? `<p class="choice-divider">${copy.or}</p>` : '';
    const layout = besideStem ? ' class="beside-figure"' : hasOptions ? ' class="with-options"' : '';
    return `${sectionHeading}${divider}<article data-code="${escape(question.code)}"><div${layout}>${above}<p class="stem"><b>${escape(number)}.</b><span class="prompt">${escape(question.question_text)}</span>${marks == null ? '' : `<span class="marks">[${escape(marks)}]</span>`}</p>${options}${below}</div>${key}</article>`;
  }).join('');

  return `<!doctype html><html lang="${escape(exam?.language || 'en')}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https: http://127.0.0.1:* http://localhost:*; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; form-action 'none'">
    <title>${escape(examTitle)}${teacherKey ? ' · Teacher key' : ''}</title><style>${styles}</style></head><body><main${questions.some(question => question.choice_option) ? ' class="choice-numbers"' : questions.length >= 100 ? ' class="three-digit"' : ''}>${heading}${items}</main></body></html>`;
}
