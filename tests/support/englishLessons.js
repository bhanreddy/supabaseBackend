// Synthetic test activities. No curriculum claims, student data or production credentials.
const video = {
  id: 'watch',
  type: 'video',
  title: 'Test video player',
  icon: 'play',
  hidden: false,
  media: { url: 'https://youtu.be/M7lc1UVf-VE', format: 'auto' },
  start: 0,
};
const reading = {
  id: 'read',
  type: 'reading',
  title: 'Read with Nexy',
  icon: 'mic',
  hidden: false,
  goal: 'Pause at the full stop.',
  anchor: 'sample-line',
  printed: 'I see a red ball.',
  units: [
    { turn: 'child', text: 'I see ' },
    { turn: 'child', text: 'a red ball.' },
  ],
};
const image = {
  id: 'look',
  type: 'image',
  title: 'Look at the ball',
  icon: 'image',
  text: 'What colour is the ball?',
  url: 'builtin:ball',
  alt: 'A red ball',
  hidden: false,
};
const audio = {
  id: 'listen',
  type: 'audio',
  title: 'Listen and repeat',
  icon: 'music',
  url: 'builtin:voice',
  text: 'Red. A red ball.',
  hidden: false,
};
const quiz = {
  id: 'quiz',
  type: 'quiz',
  title: 'Pick a colour',
  icon: 'quiz',
  text: 'What colour is the ball?',
  options: ['Blue', 'Red', 'Green'],
  answer: 1,
  explanation: 'Yes! The ball is red.',
  hidden: false,
};
const story = {
  id: 'story',
  type: 'story',
  title: 'The little ball',
  icon: 'book',
  text: 'A red ball rolls past me. I run after it. I catch it with both hands!',
  hidden: false,
};
const text = {
  id: 'learn',
  type: 'text',
  title: 'A new word',
  icon: 'star',
  text: 'Roll a ball gently across the floor.',
  hidden: false,
};
const vocabulary = {
  id: 'word',
  type: 'vocabulary',
  title: 'Roll',
  icon: 'book',
  text: 'To turn over and over as you move.',
  example: 'I roll the ball to my friend.',
  hidden: false,
};
const practice = {
  id: 'try',
  type: 'practice',
  title: 'Your turn',
  icon: 'pencil',
  text: 'Can a ball roll?',
  explanation: 'Yes, it can. Try it on the floor.',
  hidden: false,
};
function lesson(title, elements, style, layout = 'cards') {
  return {
    schema: 1,
    title,
    elements,
    layout,
    first: null,
    instruction: layout === 'steps' ? 'Follow each step in order.' : 'Choose an activity.',
    accent: 'pine',
    background: 'sky',
    typography: 'rounded',
    print: { style, caption: title, cue: 'Open Scan Book in SchoolIMS' },
  };
}
export const initial = lesson('Try the player', [video], 'standalone');
export const examples = [
  lesson('Watch and read', [video, reading], 'illustrated'),
  lesson('I see a red ball', [reading], 'compact', 'page'),
  lesson('Read or watch', [reading, video], 'standalone', 'grid'),
  lesson('The colour red', [image, audio, quiz], 'workbook'),
  lesson('Catch the ball', [story, reading, quiz], 'illustrated', 'steps'),
  lesson('Can it roll?', [text, vocabulary, practice, { ...quiz, hidden: true }], 'compact', 'grid'),
];
