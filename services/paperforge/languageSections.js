const labels = {
  grammar: ['Grammar', 'व्याकरण', 'వ్యాకరణం'],
  vocabulary: ['Vocabulary', 'शब्दावली', 'పదజాలం'],
  sentence_usage: ['Use a word in a sentence', 'शब्द का वाक्य में प्रयोग', 'సొంత వాక్య రచన'],
  seen_passage: ['Seen prose comprehension', 'पठित गद्यांश', 'పరిచిత గద్య అవగాహన'],
  seen_poetry: ['Seen poetry comprehension', 'पठित पद्यांश', 'పరిచిత పద్య అవగాహన'],
  verse_meaning: ['Verse meaning', 'पद्य का भावार्थ', 'పద్య ప్రతిపదార్థం'],
  verse_completion: ['Verse completion', 'पद्य पूर्ति', 'పద్యపూరణ'],
  unseen_prose: ['Unseen prose comprehension', 'अपठित गद्यांश', 'అపరిచిత గద్య అవగాహన'],
  unseen_poetry: ['Unseen poetry comprehension', 'अपठित पद्यांश', 'అపరిచిత పద్య అవగాహన'],
  literature: ['Literature', 'साहित्य', 'సాహిత్యం'],
  picture_based: ['Picture-based questions', 'चित्र आधारित प्रश्न', 'చిత్ర ఆధారిత ప్రశ్నలు'],
  data_interpretation: ['Data interpretation', 'आँकड़ों की व्याख्या', 'దత్తాంశ విశ్లేషణ'],
  fill_in_the_blanks: ['Fill in the blanks', 'रिक्त स्थान भरिए', 'ఖాళీలు పూరించండి'],
  match_the_following: ['Match the following', 'मिलान कीजिए', 'జతపరచండి'],
  editing: ['Editing', 'त्रुटि-सुधार', 'దోష సవరణ'],
  translation: ['Translation', 'अनुवाद', 'అనువాదం'],
  essay: ['Essay writing', 'निबंध लेखन', 'వ్యాసరచన'],
  creative_writing: ['Major written discourse', 'रचनात्मक लेखन', 'సృజనాత్మక రచన'],
  short_discourse: ['Short written discourse', 'लघु लेखन', 'సంక్షిప్త రచన'],
  film_review: ['Film review writing', 'फ़िल्म समीक्षा लेखन', 'చలనచిత్ర సమీక్ష రచన'],
  paragraph: ['Paragraph writing', 'अनुच्छेद लेखन', 'పేరా రచన'],
  formal_letter: ['Formal letter writing', 'औपचारिक पत्र लेखन', 'ఔపచారిక లేఖా రచన'],
  informal_letter: ['Informal letter writing', 'अनौपचारिक पत्र लेखन', 'అనౌపచారిక లేఖా రచన'],
  story: ['Story writing', 'कहानी लेखन', 'కథా రచన'],
  poem: ['Poem writing', 'कविता लेखन', 'కవితా రచన'],
  dialogue: ['Dialogue writing', 'संवाद लेखन', 'సంభాషణ రచన'],
  interview: ['Interview writing', 'साक्षात्कार लेखन', 'ముఖాముఖి రచన'],
  speech: ['Speech writing', 'भाषण लेखन', 'ప్రసంగ రచన'],
  message: ['Message writing', 'संदेश लेखन', 'సందేశ రచన'],
  diary: ['Diary entry', 'डायरी लेखन', 'దినచర్య రచన'],
  notice: ['Notice writing', 'सूचना लेखन', 'సమాచార ప్రకటన రచన'],
  report: ['Report writing', 'प्रतिवेदन लेखन', 'నివేదిక రచన'],
  note_making: ['Note-making', 'टिप्पणी लेखन', 'నోట్స్ తయారీ'],
  poster: ['Poster writing', 'पोस्टर लेखन', 'పోస్టర్ రచన'],
  advertisement: ['Advertisement writing', 'विज्ञापन लेखन', 'ప్రకటన రచన'],
  slogans: ['Slogan writing', 'नारा लेखन', 'నినాద రచన'],
};

export const LANGUAGE_SECTION_TYPES = Object.keys(labels);
export const PAPER_FORMAT_CATEGORIES = ['telugu', 'hindi', 'english', 'other'];

const formatCategories = {
  telugu: { label: 'Telugu · తెలుగు', language: 'te', starter: [
    ['SA', 'seen_passage'], ['SA', 'seen_poetry'], ['VSA', 'grammar'], ['LA', 'essay'],
  ] },
  hindi: { label: 'Hindi · हिन्दी', language: 'hi', starter: [
    ['SA', 'unseen_prose'], ['SA', 'literature'], ['VSA', 'grammar'], ['LA', 'formal_letter'],
  ] },
  english: { label: 'English', language: 'en', starter: [
    ['SA', 'unseen_prose'], ['VSA', 'editing'], ['SA', 'literature'], ['LA', 'report'],
  ] },
  other: { label: 'Other subjects', starter: [['MCQ'], ['SA'], ['LA']] },
};

const legacyTypes = new Map([
  ['diction', 'vocabulary'], ['word_meaning', 'vocabulary'], ['seen_prose', 'seen_passage'],
  ['short_retrieval', 'literature'], ['line_inference', 'literature'], ['author_genre', 'literature'],
  ['literary_analysis', 'literature'], ['personal_response', 'literature'], ['independent_literary_response', 'literature'],
  ['extended_interpretation', 'literature'], ['thematic_evaluation', 'literature'],
  ['chapter_poem_writing', 'poem'], ['photo_comparison', 'picture_based'], ['photo_evidence', 'picture_based'],
]);

const sectionGroups = {
  creative_writing: ['essay', 'formal_letter', 'informal_letter', 'story', 'poem', 'dialogue', 'interview',
    'speech', 'report', 'poster', 'advertisement', 'slogans'],
  short_discourse: ['diary', 'message', 'notice'],
};

export function matchingLanguageSections(type) {
  if (!type) return [];
  return [type, ...Object.keys(sectionGroups).filter(group => sectionGroups[group].includes(type))];
}

export function matchesLanguageSection(actual, requested) {
  return !requested || actual === requested || (Object.hasOwn(sectionGroups, requested) && sectionGroups[requested].includes(actual));
}

export const languageCode = language => String(language ?? '').toLowerCase().split(/[-_]/, 1)[0];

export function sectionLabel(type, language) {
  if (!Object.hasOwn(labels, type)) return undefined;
  const code = languageCode(language);
  return labels[type][code === 'hi' ? 1 : code === 'te' ? 2 : 0];
}

export const paperFormatOptions = PAPER_FORMAT_CATEGORIES.map(id => {
  const { label, language, starter } = formatCategories[id];
  return {
    id, label,
    sections: language ? LANGUAGE_SECTION_TYPES.map(id => ({ id, label: sectionLabel(id, language) })) : [],
    starter: starter.map(([question_type, section_type]) => ({ question_type, ...(section_type && { section_type }) })),
  };
});

export function paperFormatCategory(subject) {
  const name = String(subject).normalize('NFKC');
  if (/\btelugu\b|తెలుగు/i.test(name)) return 'telugu';
  if (/\bhindi\b|हिंदी|हिन्दी/i.test(name)) return 'hindi';
  if (/\benglish\b/i.test(name)) return 'english';
  return 'other';
}

export function isLanguageSubject(subject) {
  return paperFormatCategory(subject) !== 'other';
}

/** Current packages can declare metadata.section_type. Earlier language banks
 * carry their author-assigned format in skill_tested or primary_concept. */
export function classifyLanguageSection({ declared, skill, concept, pedagogicalType }) {
  if (typeof declared === 'string' && Object.hasOwn(labels, declared)) return declared;
  if (typeof skill === 'string' && Object.hasOwn(labels, skill)) return skill;
  if (legacyTypes.has(skill)) return legacyTypes.get(skill);
  if (skill === 'language_application' || pedagogicalType === 'MCQ') {
    if (concept === 'grammar') return 'grammar';
    if (concept === 'diction' || concept === 'vocabulary') return 'vocabulary';
  }
  return undefined;
}
