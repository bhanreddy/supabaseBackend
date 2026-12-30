import { subjectCode } from '../curriculum/primaryCatalog.js';

// Editable examples, independent of book metadata. They become ordinary versioned
// elements only when the editor adds them to a placement and saves the draft.
const model = (title, text, mode, shape, a, b, c = 1, color = 'blue') => ({
  type: 'model3d',
  icon: 'star',
  title,
  text,
  mode,
  shape,
  a,
  b,
  c,
  color,
});
const match = (title, text, rows, explanation) => ({
  type: 'match',
  icon: 'quiz',
  title,
  text,
  prompts: rows.map((r) => r[0]),
  answers: rows.map((r) => r[1]),
  explanation,
});
const sequence = (title, text, steps, explanation) => ({
  type: 'sequence',
  icon: 'pencil',
  title,
  text,
  steps,
  explanation,
});
const practice = (title, text, explanation) => ({
  type: 'practice',
  icon: 'pencil',
  title,
  text,
  explanation,
});
const quiz = (title, text, options, answer, explanation) => ({
  type: 'quiz',
  icon: 'quiz',
  title,
  text,
  options,
  answer,
  explanation,
});

const library = new Map([
  [
    'math',
    [
      model(
        'Add with blocks',
        'Count the first group. Bring in the second group. How many are there now?',
        'addition',
        'cube',
        3,
        2,
      ),
      model(
        'Turn a cube',
        'Drag the cube to find a face, an edge and a corner.',
        'solid',
        'cube',
        1,
        1,
        1,
        'jade',
      ),
      model(
        'Three equal groups',
        'Count one row. Now count all the equal rows.',
        'groups',
        'cube',
        3,
        4,
        1,
        'coral',
      ),
      model(
        'Parts of a whole',
        'How many equal parts are shaded? Count all the parts.',
        'fraction',
        'cuboid',
        3,
        4,
        1,
        'jade',
      ),
      model(
        'Build a box',
        'Count the cubes in one layer. Add the other layers.',
        'volume',
        'cube',
        3,
        2,
        3,
        'gold',
      ),
    ],
  ],
  [
    'eng',
    [
      sequence(
        'Build a sentence',
        'Tap the words to make a sentence.',
        ['I', 'see', 'a', 'kite.'],
        'A sentence begins with a capital letter and ends here with a full stop.',
      ),
      match(
        'Find a rhyme',
        'Match each word with a word that sounds similar at the end.',
        [
          ['sun', 'fun'],
          ['cat', 'hat'],
          ['bee', 'tree'],
        ],
        'Say each pair aloud. Listen to the last sound.',
      ),
      quiz(
        'Choose a verb',
        'Which word tells us what the bird does in “The bird sings”?',
        ['bird', 'sings', 'The'],
        1,
        'Sings is the action word.',
      ),
    ],
  ],
  [
    'evs',
    [
      match(
        'Who lives where?',
        'Find a home for each animal.',
        [
          ['Bee', 'Hive'],
          ['Bird', 'Nest'],
          ['Rabbit', 'Burrow'],
        ],
        'Animals use different shelters to rest and care for their young.',
      ),
      sequence(
        'A seed grows',
        'Put the stages in order.',
        ['Seed', 'Sprout', 'Young plant', 'Flowering plant'],
        'A sprout grows from a seed. The young plant grows more leaves.',
      ),
      practice(
        'Look for water',
        'Name two ways you use water at home.',
        'For example, we use water to wash and to cook.',
      ),
    ],
  ],
  [
    'sci',
    [
      sequence(
        'Watch ice change',
        'Arrange these changes as ice gets warmer and the water evaporates.',
        ['Ice', 'Liquid water', 'Water vapour'],
        'Ice melts into water. Liquid water can evaporate into the air.',
      ),
      match(
        'Find the sense',
        'Match the observation to a sense.',
        [
          ['A ringing bell', 'Hearing'],
          ['A bright light', 'Sight'],
          ['A sweet scent', 'Smell'],
        ],
        'Different senses give us different clues.',
      ),
      model(
        'A ball from every side',
        'Turn this sphere. Can you find any corners?',
        'solid',
        'sphere',
        1,
        1,
        1,
        'coral',
      ),
    ],
  ],
  [
    'soc',
    [
      match(
        'Helpers in our town',
        'Match each person to a place of work.',
        [
          ['Librarian', 'Library'],
          ['Farmer', 'Farm'],
          ['Teacher', 'School'],
        ],
        'Many people help a community work together.',
      ),
      sequence(
        'Near and far',
        'Start with the smallest area.',
        ['Street', 'Town', 'State', 'Country'],
        'A street can be part of a town. A town can be part of a state.',
      ),
      practice(
        'Make a map',
        'Draw your classroom from above. Mark two things.',
        'You could draw a rectangle for the board and a small square for a desk.',
      ),
    ],
  ],
  [
    'comp',
    [
      sequence(
        'Give clear instructions',
        'Put the steps for saving a new drawing in order.',
        ['Open the drawing app', 'Draw a circle', 'Choose Save As', 'Type a name', 'Select Save'],
        'A computer follows instructions in order.',
      ),
      match(
        'Input and output',
        'Match the device with its job.',
        [
          ['Keyboard', 'Type a word'],
          ['Screen', 'Show a picture'],
          ['Speaker', 'Play a sound'],
        ],
        'A keyboard gives input. The screen and speaker give output.',
      ),
      quiz(
        'Spot the pattern',
        'Red, blue, red, blue. Which colour comes next?',
        ['Green', 'Blue', 'Red'],
        2,
        'The pair red and blue repeats.',
      ),
    ],
  ],
  [
    'tel',
    [
      match(
        'తెలుగు పదాలు',
        'Match each Telugu word with its meaning.',
        [
          ['ఇల్లు', 'House'],
          ['నీరు', 'Water'],
          ['పుస్తకం', 'Book'],
        ],
        'Read each pair to a partner.',
      ),
      sequence('వాక్యం', 'Put the words in order.', ['నేను', 'బడికి', 'వెళ్తాను.'], 'నేను బడికి వెళ్తాను.'),
      practice('ఒకటి నుంచి మూడు', 'Say the first three numbers in Telugu.', 'ఒకటి, రెండు, మూడు.'),
    ],
  ],
  [
    'hin',
    [
      match(
        'हिन्दी शब्द',
        'Match each Hindi word with its meaning.',
        [
          ['घर', 'House'],
          ['पानी', 'Water'],
          ['किताब', 'Book'],
        ],
        'Read each pair to a partner.',
      ),
      sequence('वाक्य बनाओ', 'Put the words in order.', ['यह', 'मेरा', 'घर', 'है।'], 'यह मेरा घर है।'),
      practice('एक से तीन', 'Say the first three numbers in Hindi.', 'एक, दो, तीन।'),
    ],
  ],
  [
    'art',
    [
      match(
        'Mix paints',
        'Match each pair of paints with a new colour.',
        [
          ['Blue and yellow', 'Green'],
          ['Red and yellow', 'Orange'],
          ['Red and blue', 'Purple'],
        ],
        'Try each pair on paper. Change the amount of each paint.',
      ),
      model(
        'Draw a pyramid',
        'Turn the pyramid. Draw one view, then turn it and draw a second view.',
        'solid',
        'pyramid',
        1,
        1,
        1,
        'gold',
      ),
      sequence(
        'Make a print',
        'Arrange the steps for printing a leaf.',
        ['Choose a leaf', 'Brush paint on the leaf', 'Press it onto paper', 'Lift the leaf'],
        'Look closely for the lines left by the veins.',
      ),
    ],
  ],
  [
    'pe',
    [
      match(
        'Which sport?',
        'Match the equipment to the sport.',
        [
          ['Shuttlecock', 'Badminton'],
          ['Stumps', 'Cricket'],
          ['Goalkeeper gloves', 'Football'],
        ],
        'Different games use different equipment.',
      ),
      sequence(
        'A fair relay',
        'Put one runner’s actions in order.',
        ['Wait for the baton', 'Take the baton', 'Run your part', 'Pass the baton'],
        'Each runner receives the baton before passing it on.',
      ),
      practice(
        'Clap a rhythm',
        'Clap twice, pause, then clap once. Repeat the pattern.',
        'One pattern has three claps. Two patterns have six.',
      ),
    ],
  ],
]);
const fallback = [
  practice(
    'Explain it',
    'Explain one idea from this page in your own words.',
    'Give a partner an example from the page.',
  ),
  sequence(
    'Retell the steps',
    'Put the parts of a story in order.',
    ['Beginning', 'Middle', 'End'],
    'What changes between the beginning and the end?',
  ),
];
export function subjectStarters(subject) {
  return (library.get(subjectCode(subject)) || fallback).map((e, i) => ({
    ...e,
    id: 'starter-' + (i + 1),
    hidden: false,
  }));
}
