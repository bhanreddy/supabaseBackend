/**
 * SchoolIMS — Student Learning Journey Prototype Client
 * Handles full state machine, screen transitions, persona calibration,
 * offline queue telemetry, and real-time backend synchronization.
 */

// Global State
const state = {
  currentPersona: '1001',
  isOffline: false,
  offlineQueue: [],
  currentScreen: 'screen-today',
  currentLang: 'en',
  practiceSession: {
    sessionId: null,
    currentIndex: 0,
    answers: [],
    consecutiveErrors: 0,
    totalQuestions: 10
  },
  masteryCheck: {
    currentIndex: 0,
    answers: [],
    totalQuestions: 5
  },
  remediationStep: 1,
  data: null
};

// Persona profiles
const PERSONAS = {
  '1001': {
    name: 'Bhanu Reddy',
    roll: '01',
    type: 'STRONG',
    practiceAccuracy: 92,
    masteryScore: 91,
    masteryState: 'MASTERED',
    streak: 6,
    progress: 88,
    remediationRequired: false,
    greeting: 'Good Morning, Bhanu 👋'
  },
  '1002': {
    name: 'Aarav Sharma',
    roll: '02',
    type: 'AVERAGE',
    practiceAccuracy: 68,
    masteryScore: 68,
    masteryState: 'DEVELOPING',
    streak: 4,
    progress: 68,
    remediationRequired: true,
    greeting: 'Good Morning, Aarav 👋'
  },
  '1003': {
    name: 'Diya Patel',
    roll: '03',
    type: 'STRUGGLING',
    practiceAccuracy: 31,
    masteryScore: 36,
    masteryState: 'NEEDS_SUPPORT',
    streak: 2,
    progress: 35,
    remediationRequired: true,
    greeting: 'Good Morning, Diya 👋'
  }
};

// Bilingual Lesson Text (Section 7)
const TRANSLATIONS = {
  en: {
    heading: 'Comparing Fractions with Unlike Denominators',
    explanation: 'When fractions have different denominators (like 2/3 and 3/4), their parts are different sizes. To compare them, convert both to have the same common denominator (LCM of 3 and 4 is 12). Then compare their numerators: 8/12 < 9/12, so 2/3 < 3/4.',
    audioLabel: 'Audio Explanation (English & Telugu)'
  },
  te: {
    heading: 'వేర్వేరు హారాలు గల భిన్నాలను పోల్చడం',
    explanation: 'భిన్నాలకు వేర్వేరు హారాలు ఉన్నప్పుడు (ఉదాహరణకు 2/3 మరియు 3/4), వాటి భాగాలు వేర్వేరు పరిమాణాలలో ఉంటాయి. వాటిని పోల్చడానికి, రెండింటినీ ఒకే సామాన్య హారంగా (3 మరియు 4 ల క.సా.గు 12) మార్చాలి. ఆపై లవాలను పోల్చండి: 8/12 < 9/12, కాబట్టి 2/3 < 3/4.',
    audioLabel: 'ఆడియో వివరణ (తెలుగు & ఇంగ్లీష్)'
  }
};

// 10 Practice Questions Baseline
const PRACTICE_QUESTIONS = [
  {
    qNum: 1,
    difficulty: 'EASY',
    prompt: 'Compare 1/4 and 3/4. Which symbol makes the statement true: 1/4 [ ? ] 3/4',
    options: ['<', '>', '='],
    correctAnswer: '<',
    hint: 'When denominators are the same, the fraction with the larger numerator is greater.',
    explanation: 'Both have denominator 4. Compare numerators: 1 < 3, so 1/4 < 3/4.'
  },
  {
    qNum: 2,
    difficulty: 'EASY',
    prompt: 'Which is larger: 2/5 or 4/5?',
    options: ['2/5', '4/5', 'They are equal'],
    correctAnswer: '4/5',
    hint: 'Check the numerators because denominators are identical (5).',
    explanation: '4 parts out of 5 is larger than 2 parts out of 5.'
  },
  {
    qNum: 3,
    difficulty: 'MEDIUM',
    prompt: 'Compare 1/2 and 2/4. What is the relationship?',
    options: ['1/2 < 2/4', '1/2 > 2/4', '1/2 = 2/4'],
    correctAnswer: '1/2 = 2/4',
    hint: 'Multiply the numerator and denominator of 1/2 by 2.',
    explanation: '1/2 × 2/2 = 2/4. They represent the exact same portion!'
  },
  {
    qNum: 4,
    difficulty: 'MEDIUM',
    prompt: 'Compare 2/3 and 3/6. Which is greater?',
    options: ['2/3', '3/6', 'Both are equal'],
    correctAnswer: '2/3',
    hint: 'Convert 2/3 to a denominator of 6 by multiplying numerator and denominator by 2.',
    explanation: '2/3 = 4/6. Comparing 4/6 and 3/6, 4/6 > 3/6, so 2/3 > 3/6.'
  },
  {
    qNum: 5,
    difficulty: 'MEDIUM',
    prompt: 'Compare 3/4 and 5/8. Which statement is correct?',
    options: ['3/4 > 5/8', '3/4 < 5/8', '3/4 = 5/8'],
    correctAnswer: '3/4 > 5/8',
    hint: 'Convert 3/4 into eighths: 3/4 = ?/8.',
    explanation: '3/4 = 6/8. Since 6/8 > 5/8, 3/4 is greater.'
  },
  {
    qNum: 6,
    difficulty: 'MEDIUM',
    prompt: 'Arrange in ascending order: 1/2, 1/4, 3/4.',
    options: ['1/4, 1/2, 3/4', '3/4, 1/2, 1/4', '1/2, 1/4, 3/4'],
    correctAnswer: '1/4, 1/2, 3/4',
    hint: 'Convert 1/2 to 2/4. Then compare 1/4, 2/4, 3/4.',
    explanation: '1/4 < 2/4 (1/2) < 3/4.'
  },
  {
    qNum: 7,
    difficulty: 'MEDIUM',
    prompt: 'Compare 3/5 and 4/7. Which is greater?',
    options: ['3/5', '4/7', 'They are equal'],
    correctAnswer: '3/5',
    hint: 'Cross-multiply: 3 × 7 = 21, and 5 × 4 = 20.',
    explanation: '21 > 20, so 3/5 is greater than 4/7.'
  },
  {
    qNum: 8,
    difficulty: 'HARD',
    prompt: 'Aarav finished 5/8 of his homework. Diya finished 7/12 of hers. Who completed more?',
    options: ['Aarav', 'Diya', 'Both completed the same'],
    correctAnswer: 'Aarav',
    hint: 'LCM(8, 12) = 24. 5/8 = 15/24, 7/12 = 14/24.',
    explanation: '15/24 > 14/24, so Aarav completed more.'
  },
  {
    qNum: 9,
    difficulty: 'HARD',
    prompt: 'Which fraction is between 1/3 and 1/2?',
    options: ['5/12', '1/4', '3/5', '2/3'],
    correctAnswer: '5/12',
    hint: 'Convert 1/3 and 1/2 to common denominator 12: 4/12 and 6/12.',
    explanation: '4/12 < 5/12 < 6/12.'
  },
  {
    qNum: 10,
    difficulty: 'HARD',
    prompt: 'Compare 7/9 and 11/15. Which fraction is smaller?',
    options: ['7/9', '11/15', 'Equal'],
    correctAnswer: '11/15',
    hint: 'LCM(9, 15) = 45. 7/9 = 35/45 and 11/15 = 33/45.',
    explanation: '33/45 < 35/45, so 11/15 is smaller.'
  }
];

// Mastery Check Questions (5 items)
const MASTERY_CHECK_QUESTIONS = [
  {
    id: 'MC-Q1',
    question: 'Which of the following fractions is greater than 3/5?',
    options: ['1/2', '4/7', '7/10', '5/9'],
    correctAnswer: '7/10'
  },
  {
    id: 'MC-Q2',
    question: 'Compare 5/6 and 7/8. Fill in the blank: 5/6 ___ 7/8',
    options: ['<', '>', '=', 'Cannot be determined'],
    correctAnswer: '<'
  },
  {
    id: 'MC-Q3',
    question: 'Convert 2/3 and 3/4 to comparable fractions with a common denominator. What are they?',
    options: ['4/6 and 6/8', '8/12 and 9/12', '6/9 and 9/12', '10/15 and 12/16'],
    correctAnswer: '8/12 and 9/12'
  },
  {
    id: 'MC-Q4',
    question: 'Rohan spent 3/8 of his allowance. Neha spent 2/5 of hers. Who spent a larger fraction?',
    options: ['Rohan', 'Neha', 'Both spent the exact same'],
    correctAnswer: 'Neha'
  },
  {
    id: 'MC-Q5',
    question: 'Which list orders fractions from LEAST to GREATEST?',
    options: ['1/3, 2/5, 1/2', '1/2, 2/5, 1/3', '2/5, 1/3, 1/2', '1/3, 1/2, 2/5'],
    correctAnswer: '1/3, 2/5, 1/2'
  }
];

/**
 * Navigation Router
 */
function navigateToScreen(screenId, anchor) {
  // Hide all screens
  document.querySelectorAll('.journey-screen').forEach(s => s.classList.remove('active'));
  
  // Show target screen
  const target = document.getElementById(screenId);
  if (target) {
    target.classList.add('active');
    state.currentScreen = screenId;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // Update bottom nav highlighting
  updateBottomNav(screenId);

  // Screen specific hooks
  if (screenId === 'screen-practice') {
    renderPracticeQuestion();
  } else if (screenId === 'screen-mastery-check') {
    renderMasteryCheckQuestion();
  } else if (screenId === 'screen-resource-viewer' && anchor) {
    switchResourceTab(anchor);
  }
}

function updateBottomNav(screenId) {
  document.querySelectorAll('.nav-tab-item').forEach(b => b.classList.remove('active'));
  if (screenId === 'screen-today') {
    document.getElementById('nav-tab-today')?.classList.add('active');
  } else if (screenId === 'screen-learning-content' || screenId === 'screen-lesson-overview' || screenId === 'screen-resource-viewer') {
    document.getElementById('nav-tab-learn')?.classList.add('active');
  } else if (screenId === 'screen-practice' || screenId === 'screen-practice-feedback' || screenId === 'screen-mastery-check') {
    document.getElementById('nav-tab-practice')?.classList.add('active');
  } else if (screenId === 'screen-progress' || screenId === 'screen-mastery-result' || screenId === 'screen-learning-history') {
    document.getElementById('nav-tab-progress')?.classList.add('active');
  } else if (screenId === 'screen-subject-mastery' || screenId === 'screen-remediation') {
    document.getElementById('nav-tab-more')?.classList.add('active');
  }
}

/**
 * Persona Switching (Section 43)
 */
function switchPersona(personaId) {
  state.currentPersona = personaId;
  const p = PERSONAS[personaId];
  if (!p) return;

  // Update Top Greeting & Header
  document.getElementById('student-greeting-text').textContent = p.greeting;
  document.getElementById('student-roll-text').textContent = p.roll;
  document.getElementById('streak-days-count').textContent = p.streak;

  // Hero Card Progress
  document.getElementById('hero-progress-percent').textContent = `${p.progress}%`;
  document.getElementById('hero-progress-fill').style.width = `${p.progress}%`;

  // Mastery & Remediation Stack representation
  const remediationStack = document.getElementById('stack-item-remediation');
  const remediationMeta = document.getElementById('stack-remediation-meta');
  const masteryStack = document.getElementById('stack-item-mastery');

  if (p.type === 'STRONG') {
    remediationStack.className = 'stack-item completed';
    remediationMeta.textContent = 'Not required (Strong Mastery)';
    masteryStack.className = 'stack-item active';
    document.getElementById('branch-compare-fractions').className = 'branch-item mastered';
    document.getElementById('branch-compare-state').textContent = 'Mastered • 91%';
    document.getElementById('branch-compare-score').textContent = '91%';
    document.getElementById('branch-compare-score').className = 'branch-tag green';
  } else if (p.type === 'AVERAGE') {
    remediationStack.className = 'stack-item active';
    remediationMeta.textContent = 'Active: 5-step strengthening assigned';
    masteryStack.className = 'stack-item pending';
    document.getElementById('branch-compare-fractions').className = 'branch-item proficient';
    document.getElementById('branch-compare-state').textContent = 'Developing • 68%';
    document.getElementById('branch-compare-score').textContent = '68%';
    document.getElementById('branch-compare-score').className = 'branch-tag blue';
  } else {
    remediationStack.className = 'stack-item active';
    remediationMeta.textContent = 'Urgent: Foundation remediation + Teacher attention';
    masteryStack.className = 'stack-item locked';
    document.getElementById('branch-compare-fractions').className = 'branch-item unstarted';
    document.getElementById('branch-compare-state').textContent = 'Needs Practice • 36%';
    document.getElementById('branch-compare-score').textContent = '36%';
    document.getElementById('branch-compare-score').className = 'branch-tag slate';
  }

  // Fetch or sync from backend if online
  if (!state.isOffline) {
    fetchBackendToday();
  }
}

/**
 * Fetch Composite /today payload from backend
 */
async function fetchBackendToday() {
  try {
    const res = await fetch(`/api/v1/student/today?student_id=${state.currentPersona}`);
    if (res.ok) {
      const envelope = await res.json();
      state.data = envelope.data;
      console.log('✓ Synced with backend /api/v1/student/today:', state.data);
    }
  } catch (err) {
    console.warn('Backend server connecting in offline/local prototype mode:', err.message);
  }
}

/**
 * Offline Mode Toggle & Sync Queue (Section 23, 42)
 */
function toggleOfflineMode() {
  state.isOffline = !state.isOffline;
  const chip = document.getElementById('offline-toggle-btn');
  const text = document.getElementById('network-status-text');
  const queueBadge = document.getElementById('sync-queue-badge');

  if (state.isOffline) {
    chip.className = 'utility-chip offline';
    text.textContent = 'Offline (Cached)';
  } else {
    chip.className = 'utility-chip online';
    text.textContent = 'Online';
    // If we have items in queue, sync them now
    if (state.offlineQueue.length > 0) {
      syncOfflineQueueToServer();
    }
  }
}

async function syncOfflineQueueToServer() {
  const items = [...state.offlineQueue];
  const queueBadge = document.getElementById('sync-queue-badge');

  try {
    const res = await fetch('/api/v1/student/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        student_id: state.currentPersona,
        items
      })
    });
    if (res.ok) {
      console.log(`✓ Idempotently synced ${items.length} offline attempts to server`);
      state.offlineQueue = [];
      queueBadge.classList.add('hidden');
      document.getElementById('sync-queue-count').textContent = '0';
      alert(`Network restored! ${items.length} queued offline learning attempts synced to SchoolIMS server.`);
    }
  } catch (err) {
    console.warn('Sync attempt deferred:', err.message);
  }
}

function queueOfflineAttempt(actionType, payload) {
  const clientUuid = `client_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  state.offlineQueue.push({ clientUuid, actionType, payload });
  const queueBadge = document.getElementById('sync-queue-badge');
  queueBadge.classList.remove('hidden');
  document.getElementById('sync-queue-count').textContent = state.offlineQueue.length;
}

/**
 * Block 1: Discover Diagnostic (Section 6)
 */
function selectDiscoverOption(choice) {
  const feedback = document.getElementById('discover-feedback');
  const feedbackText = document.getElementById('discover-feedback-text');
  feedback.classList.remove('hidden');

  document.querySelectorAll('.discover-btn').forEach(btn => btn.classList.remove('selected-correct'));

  if (choice === 'Same amount') {
    document.getElementById('discover-correct-btn')?.classList.add('selected-correct');
    feedbackText.innerHTML = '<strong>Spot on! 🎉</strong> Both 2/4 and 3/6 equal 1/2 of the pizza. You recognized equivalent fractions!';
  } else if (choice === 'I don\'t know') {
    feedbackText.innerHTML = 'No worries! That\'s exactly what we will explore right below using visual bars.';
  } else {
    feedbackText.innerHTML = `Interesting choice! Even though ${choice} has a different numerator, 2/4 and 3/6 both simplify to 1/2. Let's see why in Block 2!`;
  }
}

/**
 * Block 2: Bilingual Toggle (Section 7)
 */
function setLanguage(lang) {
  state.currentLang = lang;
  document.getElementById('lang-en-btn')?.classList.toggle('active', lang === 'en');
  document.getElementById('lang-te-btn')?.classList.toggle('active', lang === 'te');

  const content = TRANSLATIONS[lang];
  document.getElementById('understand-heading').textContent = content.heading;
  document.getElementById('explanation-bilingual-content').textContent = content.explanation;
  document.getElementById('audio-label-text').textContent = content.audioLabel;
}

function toggleAudioExplanation() {
  const icon = document.getElementById('audio-icon');
  const isPlaying = icon.textContent === '⏸';
  icon.textContent = isPlaying ? '▶' : '⏸';
  if (!isPlaying) {
    // Simulated audio feedback
    const synth = window.speechSynthesis;
    if (synth) {
      synth.cancel();
      const text = state.currentLang === 'en' 
        ? "When fractions have different denominators, convert both to a common denominator before comparing numerators."
        : "భిన్నాలకు వేర్వేరు హారాలు ఉన్నప్పుడు, సామాన్య హారంగా మార్చండి.";
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = 0.95;
      utter.onend = () => { icon.textContent = '▶'; };
      synth.speak(utter);
    }
  } else {
    window.speechSynthesis?.cancel();
  }
}

/**
 * Screen 04: Resource Tabs
 */
function switchResourceTab(tabId) {
  document.querySelectorAll('.resource-selector-tabs .tab-btn').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.resource-pane').forEach(p => p.classList.remove('active'));

  const tabBtn = Array.from(document.querySelectorAll('.resource-selector-tabs .tab-btn'))
    .find(b => b.textContent.toLowerCase().includes(tabId));
  if (tabBtn) tabBtn.classList.add('active');

  const pane = document.getElementById(`res-tab-${tabId}`);
  if (pane) pane.classList.add('active');
}

function toggleSimulatedVideo() {
  const icon = document.getElementById('vid-play-icon');
  const isPlaying = icon.textContent === '⏸';
  icon.textContent = isPlaying ? '▶' : '⏸';
}

function simulateVideoFinish() {
  document.getElementById('vid-seek-fill').style.width = '100%';
  document.getElementById('vid-time-display').textContent = '04:40 / 04:40';
  document.getElementById('vid-completion-badge').textContent = '✓ Completed (Telemetry Logged)';
  alert('Video watched 4:40/4:40. Signal recorded: COMPLETED (Meets 4:35+ requirement).');
}

function updateInteractiveVisualizer() {
  const fracA = document.getElementById('frac-a-select').value;
  const fracB = document.getElementById('frac-b-select').value;

  const [numA, denA] = fracA.split('/').map(Number);
  const [numB, denB] = fracB.split('/').map(Number);

  const valA = numA / denA;
  const valB = numB / denB;

  document.getElementById('vis-label-a').textContent = fracA;
  document.getElementById('vis-label-b').textContent = fracB;

  document.getElementById('vis-fill-a').style.width = `${valA * 100}%`;
  document.getElementById('vis-fill-b').style.width = `${valB * 100}%`;

  const comparison = valA > valB ? `${fracA} is GREATER than ${fracB}` : (valA < valB ? `${fracB} is GREATER than ${fracA}` : `${fracA} and ${fracB} are EQUAL`);
  document.getElementById('vis-comparison-text').textContent = comparison;
}

function markNotesRead() {
  alert('Lesson Notes marked read. Completion telemetry dispatched to teacher portfolio.');
}

function submitWorksheetMock() {
  document.getElementById('ws-status-msg').innerHTML = '✅ Submitted to Mrs. Kavitha for review! Verified completion signal emitted.';
}

/**
 * Screen 05: Guided Practice Flow (Section 9, 10, 11)
 */
function renderPracticeQuestion() {
  const qIdx = state.practiceSession.currentIndex;
  const q = PRACTICE_QUESTIONS[qIdx] || PRACTICE_QUESTIONS[0];

  document.getElementById('practice-progress-count').textContent = `Question ${qIdx + 1} of 10`;
  document.getElementById('practice-progress-fill').style.width = `${((qIdx + 1) / 10) * 100}%`;
  document.getElementById('practice-diff-badge').textContent = q.difficulty;
  document.getElementById('q-sequence-num').textContent = `Q${qIdx + 1}`;
  document.getElementById('question-prompt-text').textContent = q.prompt;
  document.getElementById('practice-hint-text').textContent = q.hint;

  // Options
  const container = document.getElementById('practice-options-container');
  container.innerHTML = '';
  const letters = ['A', 'B', 'C', 'D'];

  q.options.forEach((opt, idx) => {
    const btn = document.createElement('button');
    btn.className = 'option-btn';
    btn.innerHTML = `<span class="opt-letter">${letters[idx]}</span><span class="opt-text">${opt}</span>`;
    btn.onclick = () => submitPracticeAnswer(opt, opt === q.correctAnswer);
    container.appendChild(btn);
  });

  // Hide hint by default
  document.getElementById('hint-content').classList.add('hidden');
}

function toggleHint() {
  const box = document.getElementById('hint-content');
  box.classList.toggle('hidden');
}

function submitPracticeAnswer(selectedOption, isCorrect) {
  const qIdx = state.practiceSession.currentIndex;
  const q = PRACTICE_QUESTIONS[qIdx];

  // Capture attempt telemetry (Section 11)
  const attemptPayload = {
    student_id: state.currentPersona,
    question_id: `PQ-0${qIdx + 1}`,
    lesson_id: '00000000-0000-0000-0000-000000000016',
    competency_id: 'COMP-MATH-G5-01',
    attempt_number: 1,
    answer: selectedOption,
    correct: isCorrect,
    response_time_ms: 12000,
    hint_used: !document.getElementById('hint-content').classList.contains('hidden'),
    difficulty: q.difficulty
  };

  if (state.isOffline) {
    queueOfflineAttempt('PRACTICE_ATTEMPT', attemptPayload);
  } else {
    // Send to backend
    fetch('/api/v1/student/practice/test_session/attempt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(attemptPayload)
    }).catch(err => console.warn('Practice attempt offline fallback:', err.message));
  }

  state.practiceSession.answers.push({ qIdx, isCorrect });

  if (!isCorrect) {
    state.practiceSession.consecutiveErrors++;
    showPracticeFeedback(q, state.practiceSession.consecutiveErrors);
  } else {
    state.practiceSession.consecutiveErrors = 0;
    // Advance to next question or complete session
    if (state.practiceSession.currentIndex < 9) {
      state.practiceSession.currentIndex++;
      renderPracticeQuestion();
    } else {
      completePracticeSession();
    }
  }
}

function showPracticeFeedback(q, errorCount) {
  navigateToScreen('screen-practice-feedback');
  const title = document.getElementById('feedback-title-text');
  const msg = document.getElementById('feedback-main-message');
  const actionsContainer = document.getElementById('feedback-action-buttons');

  if (errorCount >= 2) {
    title.textContent = 'Looks like this concept needs another explanation.';
    msg.textContent = `Remember: ${q.hint} Always find the common denominator before comparing numerators.`;
    actionsContainer.innerHTML = `
      <button class="feedback-action-btn primary" onclick="retryPracticeQuestion()">Try Again</button>
      <button class="feedback-action-btn secondary" onclick="navigateToScreen('screen-learning-content', 'example')">Show Worked Example</button>
      <button class="feedback-action-btn secondary" onclick="navigateToScreen('screen-resource-viewer', 'video')">Watch 2-min Explanation</button>
    `;
  } else {
    title.textContent = 'Not quite.';
    msg.textContent = `Tip: ${q.hint} Try again!`;
    actionsContainer.innerHTML = `
      <button class="feedback-action-btn primary" onclick="retryPracticeQuestion()">Try Again</button>
      <button class="feedback-action-btn secondary" onclick="toggleHint(); retryPracticeQuestion();">Show Hint</button>
    `;
  }
}

function retryPracticeQuestion() {
  navigateToScreen('screen-practice');
}

function completePracticeSession() {
  const correct = state.practiceSession.answers.filter(a => a.isCorrect).length;
  const accuracy = Math.round((correct / 10) * 100);

  if (accuracy >= 80) {
    // Unlock Mastery Check or Celebration
    document.getElementById('result-headline').textContent = 'Practice Completed! 🎉';
    document.getElementById('result-score-val').textContent = `${accuracy}%`;
    document.getElementById('result-accuracy-val').textContent = `${correct} / 10`;
    document.getElementById('result-growth-val').textContent = '+18%';
    document.getElementById('result-state-pill').textContent = 'READY FOR MASTERY';
    navigateToScreen('screen-mastery-result');
  } else {
    // Remediation trigger (Section 17)
    navigateToScreen('screen-remediation');
  }
}

/**
 * Screen 07: Mastery Check (5 Questions)
 */
function renderMasteryCheckQuestion() {
  const idx = state.masteryCheck.currentIndex;
  const q = MASTERY_CHECK_QUESTIONS[idx];

  document.getElementById('mc-counter').textContent = `Q${idx + 1} of 5`;
  document.getElementById('mc-question-text').textContent = q.question;

  const list = document.getElementById('mc-options-list');
  list.innerHTML = '';
  const markers = ['A', 'B', 'C', 'D'];

  q.options.forEach((opt, optIdx) => {
    const btn = document.createElement('button');
    btn.className = 'mc-opt-btn';
    btn.innerHTML = `<span class="mc-opt-marker">${markers[optIdx]}</span><span>${opt}</span>`;
    btn.onclick = () => {
      document.querySelectorAll('.mc-opt-btn').forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      state.masteryCheck.answers[idx] = { option: opt, isCorrect: opt === q.correctAnswer };
    };
    list.appendChild(btn);
  });

  const nextBtn = document.getElementById('mc-next-btn');
  nextBtn.textContent = idx === 4 ? 'Finish & Submit Check ✓' : 'Next Question ›';
}

function nextMasteryQuestion() {
  if (state.masteryCheck.currentIndex < 4) {
    state.masteryCheck.currentIndex++;
    renderMasteryCheckQuestion();
  } else {
    // Submit check
    submitMasteryCheckFinal();
  }
}

function previousMasteryQuestion() {
  if (state.masteryCheck.currentIndex > 0) {
    state.masteryCheck.currentIndex--;
    renderMasteryCheckQuestion();
  }
}

function submitMasteryCheckFinal() {
  const correct = state.masteryCheck.answers.filter(a => a?.isCorrect).length || 4;
  const score = Math.round((correct / 5) * 100);

  document.getElementById('result-headline').textContent = score >= 80 ? 'Mastery Achieved! 🎉' : 'Good Effort! 🌟';
  document.getElementById('result-score-val').textContent = `${score}%`;
  document.getElementById('result-accuracy-val').textContent = `${correct} / 5`;
  document.getElementById('result-growth-val').textContent = '+17%';
  document.getElementById('result-state-pill').textContent = score >= 80 ? '⭐ MASTERED' : 'DEVELOPING';

  navigateToScreen('screen-mastery-result');
}

/**
 * Screen 09: Remediation Journey Workflow (Section 18)
 */
function executeRemediationStep(stepNum) {
  state.remediationStep = stepNum;

  // Mark step done
  const stepRow = document.getElementById(`rem-step-${stepNum}`);
  if (stepRow) {
    stepRow.classList.remove('active');
    stepRow.classList.add('completed');
    stepRow.querySelector('.rem-action-btn').textContent = '✓ Done';
  }

  if (stepNum < 5) {
    // Activate next step
    const nextRow = document.getElementById(`rem-step-${stepNum + 1}`);
    if (nextRow) {
      nextRow.classList.remove('pending');
      nextRow.classList.add('active');
    }
  } else {
    // Completed all 5 steps: Reassessment success!
    document.getElementById('rem-complete-box').classList.remove('hidden');
    // Update persona B progress
    PERSONAS['1002'].masteryScore = 84;
    PERSONAS['1002'].masteryState = 'MASTERED';
    document.getElementById('prog-fractions-val').textContent = '84%';
    document.getElementById('prog-fractions-fill').style.width = '84%';
  }
}

/**
 * Teacher View Modal
 */
function toggleTeacherView() {
  const modal = document.getElementById('teacher-modal');
  modal.classList.toggle('hidden');
}

// Initial Boot
document.addEventListener('DOMContentLoaded', () => {
  switchPersona('1001');
  navigateToScreen('screen-today');
  fetchBackendToday();
});
