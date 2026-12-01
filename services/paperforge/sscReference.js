import { normalize, normalizeClass } from './bankSelector.js';
import { paperFormatCategory, paperFormatOptions } from './languageSections.js';

const sourceUrl = 'https://bse.cgg.gov.in/sscapi/api/circulars/view/2';
const languagePapers = {
  telugu: 'First language 01T · Second language 09T · Composite 03T (60 marks)',
  hindi: 'First language 01H · Second language 09H · Composite second part 08H (20 marks)',
  english: 'Third language 13E/14E',
};
const languagePartA = {
  telugu: '01T/02T and 09T each allocate 20 marks to comprehension and 40 to written responses. Extended responses carry 7 marks in 01T/02T and 8 marks in 09T.',
  hindi: '01H/02H and 09H each allocate 20 marks to comprehension and 40 to written responses. Extended responses carry 7 marks in 01H/02H and 8 marks in 09H.',
  english: '13E/14E allocates 32 marks to reading and visual information, 8 to contextual grammar and 20 to writing.',
};

const internal = count => ({ type: 'internal', count });
const external = count => ({ type: 'external', count });
const section = (question_type, section_type, count, marks_per_question, choice) => ({
  question_type, section_type, count, marks_per_question,
  difficulty: 'MEDIUM',
  bloom_target: section_type === 'creative_writing' || section_type === 'short_discourse' || section_type === 'poster'
    ? 'CREATION' : question_type === 'LA' ? 'ANALYSIS' : 'UNDERSTANDING',
  ...(choice && { choice }),
});
const teluguPartB = [
  section('VSA', 'sentence_usage', 2, 1),
  section('MCQ', 'vocabulary', 8, 1),
  section('MCQ', 'grammar', 10, 1),
];

function languageBlueprint(category, paperCode, name, partA, partB, partASource, partBSource) {
  return {
    id: `ts-ssc-10-${paperCode.toLowerCase().replace('/', '-')}`,
    name, paper_code: paperCode, board: 'Telangana SSC', class_level: '10',
    sources: { part_a: partASource, part_b: partBSource },
    format: {
      category, duration_minutes: 180, include_image_questions: false,
      sections: [
        ...partA.map(section => ({ ...section, paper_part: 'A' })),
        ...partB.map(section => ({ ...section, paper_part: 'B' })),
      ],
    },
  };
}

const languageBlueprints = [
  languageBlueprint('telugu', '01T/02T', 'Telugu First Language · 01T/02T', [
    section('SA', 'seen_passage', 1, 5),
    section('SA', 'verse_meaning', 1, 5, internal(1)),
    section('SA', 'unseen_prose', 1, 10),
    section('SA', 'literature', 4, 3),
    section('LA', 'literature', 3, 7, internal(3)),
    section('LA', 'creative_writing', 1, 7, internal(1)),
  ], teluguPartB, {
    url: 'https://www.telanganaboard.com/papers/tsbie-class-10-telugu-first-language-01t-02t-a-2026.pdf',
    label: 'March 2026 Part A scan',
  }, {
    url: 'https://www.scribd.com/document/1010349784/Tg-x-Telugu-Fl-Model-Paper-set-1-Part-b-Qp',
    label: 'Telugu First Language Part B model paper',
  }),
  languageBlueprint('telugu', '09T', 'Telugu Second Language · 09T', [
    section('SA', 'seen_passage', 1, 5),
    section('SA', 'verse_completion', 1, 5, internal(1)),
    section('SA', 'unseen_prose', 1, 10),
    section('SA', 'literature', 4, 4),
    section('LA', 'literature', 2, 8, internal(2)),
    section('LA', 'creative_writing', 1, 8, external(2)),
  ], teluguPartB, {
    url: 'https://www.telanganaboard.com/papers/tsbie-class-10-telugu-second-language-09t-a-mar-2026.pdf',
    label: 'March 2026 Part A scan',
  }, {
    url: 'https://static.collegedekho.com/media/uploads/2023/01/16/ts-ssc-mqp-second-language-tm.pdf',
    label: 'Telugu Second Language Part B model paper',
  }),
  languageBlueprint('hindi', '09H', 'Hindi Second Language · 09H', [
    section('VSA', 'seen_passage', 1, 5),
    section('SA', 'unseen_prose', 1, 10),
    section('VSA', 'seen_poetry', 1, 5),
    section('SA', 'literature', 4, 4),
    section('LA', 'literature', 2, 8, internal(2)),
    section('LA', 'creative_writing', 1, 8, internal(1)),
  ], [
    section('MCQ', 'vocabulary', 10, 1),
    section('MCQ', 'grammar', 10, 1),
  ], {
    url: 'https://www.telanganaboard.com/papers/tsbie-class-10-hindi-second-language-09h-a-mar-2026.pdf',
    label: 'March 2026 Part A scan',
  }, {
    url: 'https://docs.aglasem.com/view/7699df40-900f-11ed-a67b-0a5e36bc6706',
    label: 'Hindi Second Language Part B model paper and prior-paper transcriptions',
  }),
  languageBlueprint('english', '13E/14E', 'English Third Language · 13E/14E', [
    section('SA', 'seen_passage', 1, 12),
    section('SA', 'seen_poetry', 1, 12),
    section('SA', 'data_interpretation', 1, 8),
    section('SA', 'grammar', 1, 8),
    section('LA', 'creative_writing', 1, 10, internal(1)),
    section('SA', 'short_discourse', 1, 5),
    section('SA', 'poster', 1, 5),
  ], [
    section('SA', 'unseen_poetry', 1, 5),
    section('SA', 'editing', 1, 5),
    section('SA', 'fill_in_the_blanks', 1, 5),
    section('SA', 'vocabulary', 1, 5),
  ], {
    url: 'https://www.telanganaboard.com/papers/tsbie-class-10-english-third-language-13e-14e-a-2026.pdf',
    label: 'March 2026 Part A scan',
  }, {
    url: 'https://www.youtube.com/watch?v=evApswLZSgk',
    label: 'March 2024–25 Part B evidence',
  }),
];

export const paperFormatOptionsWithBoard = paperFormatOptions.map(option => ({
  ...option,
  board_blueprints: languageBlueprints.filter(blueprint => blueprint.format.category === option.id),
}));

function standardPartA(component) {
  const count = component ? 3 : 6;
  return {
    duration_minutes: component ? 75 : 150,
    sections: [
      { question_type: 'VSA', count, marks_per_question: 2, bloom_target: 'UNDERSTANDING', difficulty: 'MEDIUM' },
      { question_type: 'SA', count, marks_per_question: 4, bloom_target: 'APPLICATION', difficulty: 'MEDIUM' },
      { question_type: 'LA', count: component ? 2 : 4, marks_per_question: 6, bloom_target: 'ANALYSIS', difficulty: 'MEDIUM',
        choice: { type: 'external', count: component ? 1 : 2 } },
    ],
  };
}

export function sscReference({ board, class_level, subject }) {
  if (!/\btelangana\b/.test(normalize(board)) || normalizeClass(class_level) !== '10') return undefined;
  const name = normalize(subject);
  const category = paperFormatCategory(subject);
  const note = Object.hasOwn(languagePapers, category) ? languagePapers[category]
    : /^(general )?science$/.test(name) ? 'Physical Science and Biological Science carry 40 marks each.' : undefined;
  const component = /^(physical|biological) sciences?$|^biology$/.test(name);
  const standard = component || /^(math|maths|mathematics|social studies|social science)$/.test(name);
  if (!note && !standard) return undefined;
  return {
    session: 'Telangana SSC · March 2027', marks: component ? 40 : 80, note, source_url: sourceUrl,
    observed_part_a: languagePartA[category],
    part_a_format: standard ? standardPartA(component) : undefined,
  };
}
