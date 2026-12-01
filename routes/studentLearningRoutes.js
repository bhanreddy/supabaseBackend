import express from 'express';
import sql from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { sendSuccess as baseSendSuccess } from '../utils/apiResponse.js';

function sendSuccess(res, schoolIdOrData, maybeData, statusCode = 200) {
  if (maybeData !== undefined) {
    return baseSendSuccess(res, schoolIdOrData, maybeData, statusCode);
  }
  const schoolId = res.req?.schoolId || 1;
  return baseSendSuccess(res, schoolId, schoolIdOrData, statusCode);
}
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  evaluatePracticeSession,
  submitMasteryCheck,
  completeRemediationStep,
  createRemediationPlan,
  processOfflineSyncQueue,
  updateCompetencyMastery,
  getStudentFriendlyLabel,
  recordLearningEvent
} from '../services/studentLearningService.js';
import CurriculumAnalyticsEventService from '../services/analytics/curriculumAnalyticsEventService.js';

const router = express.Router();

/**
 * Helper to resolve student context safely.
 * Allows prototype testing with ?student_id=... or falls back to standard user resolution.
 */
async function resolveStudent(req) {
  const schoolId = req.schoolId || req.headers['x-school-id'] || 1;
  const requestedStudentId = req.query.student_id || req.body.student_id || req.headers['x-student-id'];

  if (requestedStudentId) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedStudentId);
    let student;
    if (isUuid) {
      [student] = await sql`
        SELECT s.id, s.admission_no, p.first_name, p.last_name, p.display_name,
               c.name as class_name, sec.name as section_name, se.roll_number
        FROM students s
        JOIN persons p ON s.person_id = p.id
        LEFT JOIN student_enrollments se ON se.student_id = s.id AND se.status = 'active'
        LEFT JOIN class_sections cs ON se.class_section_id = cs.id
        LEFT JOIN classes c ON cs.class_id = c.id
        LEFT JOIN sections sec ON cs.section_id = sec.id
        WHERE s.school_id = ${schoolId} AND s.id = ${requestedStudentId}
        LIMIT 1
      `;
    } else {
      [student] = await sql`
        SELECT s.id, s.admission_no, p.first_name, p.last_name, p.display_name,
               c.name as class_name, sec.name as section_name, se.roll_number
        FROM students s
        JOIN persons p ON s.person_id = p.id
        LEFT JOIN student_enrollments se ON se.student_id = s.id AND se.status = 'active'
        LEFT JOIN class_sections cs ON se.class_section_id = cs.id
        LEFT JOIN classes c ON cs.class_id = c.id
        LEFT JOIN sections sec ON cs.section_id = sec.id
        WHERE s.school_id = ${schoolId} AND (s.admission_no = ${requestedStudentId} OR p.first_name ILIKE ${requestedStudentId})
        LIMIT 1
      `;
    }
    if (student) return { schoolId, student };
  }

  // Fallback to first active student in Grade 5-A
  const [defaultStudent] = await sql`
    SELECT s.id, s.admission_no, p.first_name, p.last_name, p.display_name,
           c.name as class_name, sec.name as section_name, se.roll_number
    FROM students s
    JOIN persons p ON s.person_id = p.id
    LEFT JOIN student_enrollments se ON se.student_id = s.id AND se.status = 'active'
    LEFT JOIN class_sections cs ON se.class_section_id = cs.id
    LEFT JOIN classes c ON cs.class_id = c.id
    LEFT JOIN sections sec ON cs.section_id = sec.id
    WHERE s.school_id = ${schoolId}
    ORDER BY p.first_name ASC
    LIMIT 1
  `;

  return { schoolId, student: defaultStudent };
}

/**
 * GET /api/v1/student/today
 * Composite Payload (Section 34)
 */
router.get('/today', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  if (!student) return res.status(404).json({ error: 'Student not found' });

  // 1. Fetch or initialize active journey
  let [journey] = await sql`
    SELECT * FROM student_learning_journey
    WHERE school_id = ${schoolId} AND student_id = ${student.id}
    LIMIT 1
  `;

  if (!journey) {
    const [newJourney] = await sql`
      INSERT INTO student_learning_journey (
        school_id, student_id, learning_state, streak_days, today_study_time_seconds, daily_goal_percentage
      ) VALUES (
        ${schoolId}, ${student.id}, 'PRACTICING', 4, 2520, 72
      )
      RETURNING *
    `;
    journey = newJourney;
  }

  // 2. Fetch Today's Lesson (Comparing Fractions)
  const [lesson] = await sql`
    SELECT t.id, t.title, t.sequence, c.title as chapter_title, u.title as unit_title
    FROM curriculum_topics t
    JOIN curriculum_chapters c ON t.chapter_id = c.id
    JOIN curriculum_units u ON c.unit_id = u.id
    WHERE t.school_id = ${schoolId} AND t.title ILIKE '%Comparing Fractions%'
    LIMIT 1
  `;

  const lessonId = lesson?.id || '00000000-0000-0000-0000-000000000016';

  // 3. Lesson Progress
  let [lessonProgress] = await sql`
    SELECT * FROM student_lesson_progress
    WHERE school_id = ${schoolId} AND student_id = ${student.id} AND lesson_id = ${lessonId}
    LIMIT 1
  `;

  if (!lessonProgress) {
    const [newProgress] = await sql`
      INSERT INTO student_lesson_progress (
        school_id, student_id, lesson_id, status, completion_percentage, current_block_id, total_time_seconds,
        resume_state
      ) VALUES (
        ${schoolId}, ${student.id}, ${lessonId}, 'IN_PROGRESS', 72, 'block_practice', 1240,
        ${sql.json({ practiceQuestionIndex: 6, totalQuestions: 10, lastAnswer: '3/6' })}
      )
      RETURNING *
    `;
    lessonProgress = newProgress;
  }

  // 4. Competency Mastery Snapshot
  const masteries = await sql`
    SELECT * FROM student_competency_mastery
    WHERE school_id = ${schoolId} AND student_id = ${student.id}
    ORDER BY competency_name ASC
  `;

  // 5. Active Recommendations
  const recommendations = await sql`
    SELECT * FROM student_recommendation
    WHERE school_id = ${schoolId} AND student_id = ${student.id} AND is_active = true
    ORDER BY created_at DESC LIMIT 3
  `;

  // 6. Active Remediation if any
  const [remediationPlan] = await sql`
    SELECT * FROM student_remediation_plan
    WHERE school_id = ${schoolId} AND student_id = ${student.id} AND status IN ('ASSIGNED', 'IN_PROGRESS')
    ORDER BY created_at DESC LIMIT 1
  `;

  const compositePayload = {
    date: new Date().toISOString().split('T')[0],
    student: {
      id: student.id,
      name: student.display_name || `${student.first_name} ${student.last_name || ''}`.trim(),
      firstName: student.first_name,
      admissionNo: student.admission_no,
      rollNumber: student.roll_number,
      className: `Grade ${student.class_name || '5'}-${student.section_name || 'A'}`
    },
    today_lessons: [
      {
        id: lessonId,
        subject: 'Mathematics',
        subjectCode: 'MATH',
        chapter: 'Chapter 4 • Fractions',
        title: 'Comparing Fractions',
        teacher: 'Mrs. Kavitha',
        period: '10:30 AM',
        expectedDurationMinutes: 35,
        progressPercentage: lessonProgress.completion_percentage,
        learningObjective: 'By the end of this lesson, you should be able to compare two fractions with different denominators.',
        competency: 'Compare unlike fractions',
        status: lessonProgress.status
      }
    ],
    continue_learning: {
      lessonId,
      title: 'Comparing Fractions',
      subject: 'Mathematics',
      currentStep: 'Practice Questions',
      progressText: '6 / 10 Completed',
      currentQuestionIndex: lessonProgress.resume_state?.practiceQuestionIndex || 6,
      totalQuestions: 10,
      completionPercentage: lessonProgress.completion_percentage,
      ctaText: 'Continue Learning',
      secondaryCta: 'View Lesson Plan'
    },
    learning_stack: [
      { id: 'step_video', label: 'Watch Concept Video', type: 'VIDEO', status: 'COMPLETED', isCurrent: false },
      { id: 'step_notes', label: 'Read Lesson Summary', type: 'NOTES', status: 'COMPLETED', isCurrent: false },
      { id: 'step_practice', label: 'Practice Questions', type: 'PRACTICE', countText: '6 / 10', status: 'IN_PROGRESS', isCurrent: true },
      { id: 'step_mastery', label: 'Mastery Check', type: 'MASTERY_CHECK', status: journey.learning_state === 'READY_FOR_MASTERY' ? 'AVAILABLE' : 'LOCKED', isCurrent: false },
      { id: 'step_remediation', label: 'Targeted Remediation', type: 'REMEDIATION', status: remediationPlan ? 'ACTIVE' : 'NOT_REQUIRED', isCurrent: journey.learning_state === 'NEEDS_REMEDIATION' }
    ],
    journey_state: journey.learning_state,
    recommendations: recommendations.length > 0 ? recommendations : [
      {
        id: 'rec-1',
        title: 'Practice Comparing Fractions',
        reason: 'You improved from 52% → 68%. One more practice set could move this skill to Proficient.',
        actionType: 'PRACTICE',
        targetId: lessonId
      }
    ],
    mastery_snapshot: {
      overallCompetenciesCount: masteries.length || 4,
      masteredCount: masteries.filter(m => m.mastery_state === 'MASTERED' || m.mastery_state === 'ADVANCED').length,
      developingCount: masteries.filter(m => m.mastery_state === 'DEVELOPING' || m.mastery_state === 'NEEDS_SUPPORT').length,
      competencies: masteries.map(m => ({
        id: m.competency_id,
        name: m.competency_name,
        score: Number(m.mastery_score),
        state: m.mastery_state,
        studentLabel: getStudentFriendlyLabel(m.mastery_state)
      }))
    },
    daily_progress: {
      goalPercentage: journey.daily_goal_percentage,
      lessonsCompleted: 2,
      totalLessonsScheduled: 3,
      practiceCompleted: 14,
      totalPracticeRequired: 20,
      masteredSkillsCount: 3,
      studyTimeMinutes: Math.round(journey.today_study_time_seconds / 60) || 42,
      streakDays: journey.streak_days
    },
    active_remediation: remediationPlan || null,
    upcoming: [
      { time: '11:30 AM', subject: 'Science', title: 'Plant Reproduction' },
      { time: '01:45 PM', subject: 'English', title: 'Direct & Indirect Speech' }
    ]
  };

  sendSuccess(res, compositePayload);
}));

/**
 * GET /api/v1/student/lessons/:lessonId
 * Lesson Overview & Structured Learning Blocks (Sections 4, 5, 6, 7, 8)
 */
router.get('/lessons/:lessonId', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { lessonId } = req.params;

  const [lessonProgress] = await sql`
    SELECT * FROM student_lesson_progress
    WHERE school_id = ${schoolId} AND student_id = ${student.id} AND lesson_id = ${lessonId}
    LIMIT 1
  `;

  const lessonData = {
    id: lessonId,
    subject: 'Mathematics',
    grade: 'Grade 5',
    chapter: 'Chapter 4 • Fractions',
    title: 'Comparing Fractions',
    teacher: {
      name: 'Mrs. Kavitha',
      role: 'Class Teacher & Mathematics Lead',
      period: 'Period 3 • 10:30 AM'
    },
    learningObjective: 'By the end of this lesson, you should be able to compare two fractions with different denominators.',
    competency: 'Compare unlike fractions',
    expectedDurationMinutes: 35,
    completionPercentage: lessonProgress?.completion_percentage || 72,
    youWillLearn: [
      { outcomeId: 'LO-MATH-G5-01', text: 'Understand numerator and denominator relationships.' },
      { outcomeId: 'LO-MATH-G5-02', text: 'Convert fractions to comparable forms.' },
      { outcomeId: 'LO-MATH-G5-03', text: 'Identify the larger or smaller fraction.' }
    ],
    learningBlocks: [
      {
        id: 'block_discover',
        sequence: 1,
        title: 'Discover',
        type: 'DIAGNOSTIC_ENGAGEMENT',
        description: 'Start with a real-life pizza puzzle',
        content: {
          scenario: 'Riya ate 2/4 of a pizza. Arun ate 3/6 of the same size pizza. Who ate more?',
          options: [
            { id: 'opt_riya', label: 'Riya' },
            { id: 'opt_arun', label: 'Arun' },
            { id: 'opt_same', label: 'Same amount', isCorrect: true },
            { id: 'opt_idk', label: "I don't know" }
          ],
          explanation: 'Both 2/4 and 3/6 represent exactly half (1/2) of the pizza!'
        },
        completed: true
      },
      {
        id: 'block_understand',
        sequence: 2,
        title: 'Understand',
        type: 'MULTIMODAL_INSTRUCTION',
        description: 'Visual, audio, and bilingual explanation of unlike fractions',
        content: {
          visual: {
            diagramType: 'FRACTION_BARS',
            leftFraction: '2/3',
            rightFraction: '3/4',
            lcmDenominator: 12,
            leftConverted: '8/12',
            rightConverted: '9/12'
          },
          explanationText: {
            en: 'When fractions have different denominators (like 2/3 and 3/4), their parts are different sizes. To compare them, convert both to have the same common denominator (LCM of 3 and 4 is 12). Then compare their numerators: 8/12 < 9/12, so 2/3 < 3/4.',
            te: 'భిన్నాలకు వేర్వేరు హారాలు ఉన్నప్పుడు (ఉదాహరణకు 2/3 మరియు 3/4), వాటి భాగాలు వేర్వేరు పరిమాణాలలో ఉంటాయి. వాటిని పోల్చడానికి, రెండింటినీ ఒకే సామాన్య హారంగా (3 మరియు 4 ల క.సా.గు 12) మార్చాలి. ఆపై లవాలను పోల్చండి: 8/12 < 9/12, కాబట్టి 2/3 < 3/4.'
          },
          audioDurationSeconds: 110,
          audioUrl: 'https://school1.internal/audio/math/g5_comparing_fractions.mp3'
        },
        completed: true
      },
      {
        id: 'block_example',
        sequence: 3,
        title: 'Example',
        type: 'WORKED_EXAMPLE',
        description: 'Step-by-step solved problem',
        content: {
          problem: 'Compare 5/6 and 7/9. Which is greater?',
          steps: [
            'Step 1: Find the LCM of denominators 6 and 9. LCM(6, 9) = 18.',
            'Step 2: Convert 5/6 = (5 × 3) / (6 × 3) = 15/18.',
            'Step 3: Convert 7/9 = (7 × 2) / (9 × 2) = 14/18.',
            'Step 4: Compare numerators: 15 > 14, so 5/6 > 7/9.'
          ]
        },
        completed: true
      },
      {
        id: 'block_try_it',
        sequence: 4,
        title: 'Try It',
        type: 'INTERACTIVE_CHECK',
        description: 'Quick check to test understanding before practice',
        completed: true
      },
      {
        id: 'block_practice',
        sequence: 5,
        title: 'Guided Practice',
        type: 'PRACTICE',
        description: '10 adaptive practice questions with progressive difficulty',
        totalQuestions: 10,
        completedCount: 6,
        status: 'IN_PROGRESS'
      },
      {
        id: 'block_mastery',
        sequence: 6,
        title: 'Mastery Check',
        type: 'MASTERY_CHECK',
        description: '5 Competency check questions to assess mastery',
        totalQuestions: 5,
        status: 'READY'
      }
    ],
    resources: [
      {
        resourceId: 'res-vid-01',
        title: 'Concept Video: Comparing Unlike Fractions',
        type: 'VIDEO',
        durationMinutes: 4,
        durationSeconds: 240,
        estimatedDuration: '4 min',
        mandatory: true,
        completionRule: { minWatchSeconds: 215, description: 'Marked complete when 4:35+ is watched' },
        consumedSeconds: 240,
        completionPercentage: 100,
        status: 'COMPLETED'
      },
      {
        resourceId: 'res-note-02',
        title: 'Lesson Notes: Fractions Summary Guide',
        type: 'NOTES',
        estimatedDuration: '3 min',
        mandatory: true,
        completionRule: { readThrough: true },
        completionPercentage: 100,
        status: 'COMPLETED'
      },
      {
        resourceId: 'res-inter-03',
        title: 'Interactive Fraction Visualizer',
        type: 'INTERACTIVE',
        estimatedDuration: '5 min',
        mandatory: false,
        completionRule: { interactionCount: 3 },
        completionPercentage: 80,
        status: 'IN_PROGRESS'
      },
      {
        resourceId: 'res-ws-04',
        title: 'Class Worksheet: Fraction Strips & Comparisons',
        type: 'WORKSHEET',
        estimatedDuration: '15 min',
        mandatory: true,
        completionRule: { submissionRequired: true, description: 'Requires teacher submission verification' },
        completionPercentage: 0,
        status: 'NOT_STARTED'
      },
      {
        resourceId: 'res-audio-05',
        title: 'Bilingual Audio Explanation (Telugu & English)',
        type: 'AUDIO',
        estimatedDuration: '2 min',
        mandatory: false,
        completionPercentage: 100,
        status: 'COMPLETED'
      },
      {
        resourceId: 'res-cards-06',
        title: 'Key Concept Cards: Denominator Rules',
        type: 'CARDS',
        estimatedDuration: '2 min',
        mandatory: false,
        completionPercentage: 100,
        status: 'COMPLETED'
      }
    ],
    resumeState: lessonProgress?.resume_state || {
      currentBlockId: 'block_practice',
      practiceQuestionIndex: 6,
      totalQuestions: 10
    }
  };

  sendSuccess(res, lessonData);
}));

/**
 * POST /api/v1/student/lessons/:lessonId/start
 */
router.post('/lessons/:lessonId/start', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { lessonId } = req.params;

  const [progress] = await sql`
    INSERT INTO student_lesson_progress (
      school_id, student_id, lesson_id, status, started_at, last_activity_at
    ) VALUES (
      ${schoolId}, ${student.id}, ${lessonId}, 'IN_PROGRESS', now(), now()
    )
    ON CONFLICT (school_id, student_id, lesson_id)
    DO UPDATE SET status = 'IN_PROGRESS', last_activity_at = now()
    RETURNING *
  `;

  await recordLearningEvent(schoolId, student.id, 'lesson.started', { lessonId });

  // Instrument analytics backbone event: curriculum.lesson_opened
  try {
    await CurriculumAnalyticsEventService.trackLessonOpened({
      schoolId,
      lessonId,
      actorId: student.id,
      actorRole: 'student',
      actorType: 'student',
      entrySource: req.body?.entry_source || 'student_app_start',
      sourceApp: 'student_mobile_app',
      useOutbox: false
    });
  } catch (err) {
    console.error('[ANALYTICS NOTICE] Failed to record lesson_opened event:', err.message);
  }

  sendSuccess(res, progress);
}));

/**
 * POST /api/v1/student/resources/:resourceId/progress
 * Measurable Resource Completion Signals (Section 8)
 */
router.post('/resources/:resourceId/progress', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { resourceId } = req.params;
  const {
    lessonId = '00000000-0000-0000-0000-000000000016',
    resourceType = 'VIDEO',
    durationConsumedSeconds = 220,
    completionPercentage = 95,
    submittedWorksheet = false
  } = req.body;

  // Evaluate completion rule
  let isCompleted = false;
  if (resourceType === 'VIDEO') {
    // 5 min video watched 4:35+ (275s) or 90%+
    isCompleted = completionPercentage >= 90 || durationConsumedSeconds >= 215;
  } else if (resourceType === 'WORKSHEET') {
    // Opening PDF is NOT complete; submission required
    isCompleted = Boolean(submittedWorksheet);
  } else {
    isCompleted = completionPercentage >= 80;
  }

  const status = isCompleted ? 'COMPLETED' : 'IN_PROGRESS';
  const completedAt = isCompleted ? new Date() : null;

  const [progress] = await sql`
    INSERT INTO student_resource_progress (
      school_id, student_id, lesson_id, resource_id, resource_type,
      status, completion_percentage, duration_consumed_seconds, completed_at, updated_at
    ) VALUES (
      ${schoolId}, ${student.id}, ${lessonId}, ${resourceId}, ${resourceType},
      ${status}, ${completionPercentage}, ${durationConsumedSeconds}, ${completedAt}, now()
    )
    ON CONFLICT (school_id, student_id, resource_id)
    DO UPDATE SET
      completion_percentage = EXCLUDED.completion_percentage,
      duration_consumed_seconds = EXCLUDED.duration_consumed_seconds,
      status = EXCLUDED.status,
      completed_at = COALESCE(student_resource_progress.completed_at, EXCLUDED.completed_at),
      updated_at = now()
    RETURNING *
  `;

  await recordLearningEvent(schoolId, student.id, isCompleted ? 'resource.completed' : 'resource.progress', {
    resourceId,
    resourceType,
    completionPercentage,
    durationConsumedSeconds,
    status
  });

  // Instrument analytics backbone event: curriculum.resource_used
  try {
    await CurriculumAnalyticsEventService.trackResourceUsed({
      schoolId,
      resourceId,
      resourceType: resourceType.toLowerCase(),
      lessonId,
      usageAction: isCompleted ? 'completed' : 'progressed',
      durationSeconds: Number(durationConsumedSeconds || 0),
      completionPercent: Number(completionPercentage || 0),
      actorId: student.id,
      actorRole: 'student',
      sourceApp: 'student_mobile_app',
      useOutbox: false
    });
  } catch (err) {
    console.error('[ANALYTICS NOTICE] Failed to record resource_used event:', err.message);
  }

  sendSuccess(res, {
    progress,
    isCompleted,
    completionRuleFeedback: resourceType === 'WORKSHEET' && !submittedWorksheet
      ? 'Worksheet opened. Note: Completion is granted upon teacher submission confirmation.'
      : 'Resource tracked successfully.'
  });
}));

/**
 * POST /api/v1/student/practice/start
 * Progressive Difficulty Practice (Section 9)
 */
router.post('/practice/start', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { lessonId = '00000000-0000-0000-0000-000000000016', sessionType = 'PRACTICE' } = req.body;

  const [session] = await sql`
    INSERT INTO student_practice_session (
      school_id, student_id, lesson_id, session_type, status, total_questions
    ) VALUES (
      ${schoolId}, ${student.id}, ${lessonId}, ${sessionType}, 'IN_PROGRESS', 10
    )
    RETURNING *
  `;

  // 10 Practice Questions with Progressive Difficulty (Easy -> Medium -> Hard)
  const questions = [
    {
      questionId: 'PQ-01',
      sequence: 1,
      difficulty: 'EASY',
      prompt: 'Compare 1/4 and 3/4. Which symbol makes the statement true: 1/4 [ ? ] 3/4',
      options: ['<', '>', '='],
      correctAnswer: '<',
      hint: 'When denominators are the same, the fraction with the larger numerator is greater.',
      explanation: 'Since both have denominator 4, compare numerators 1 and 3. 1 < 3, so 1/4 < 3/4.'
    },
    {
      questionId: 'PQ-02',
      sequence: 2,
      difficulty: 'EASY',
      prompt: 'Which is larger: 2/5 or 4/5?',
      options: ['2/5', '4/5', 'They are equal'],
      correctAnswer: '4/5',
      hint: 'Check the numerators because the denominators are identical (5).',
      explanation: '4 parts out of 5 is larger than 2 parts out of 5.'
    },
    {
      questionId: 'PQ-03',
      sequence: 3,
      difficulty: 'MEDIUM',
      prompt: 'Compare 1/2 and 2/4. What is the relationship?',
      options: ['1/2 < 2/4', '1/2 > 2/4', '1/2 = 2/4'],
      correctAnswer: '1/2 = 2/4',
      hint: 'Multiply the numerator and denominator of 1/2 by 2.',
      explanation: '1/2 × 2/2 = 2/4. They represent the exact same portion!'
    },
    {
      questionId: 'PQ-04',
      sequence: 4,
      difficulty: 'MEDIUM',
      prompt: 'Compare 2/3 and 3/6. Which is greater?',
      options: ['2/3', '3/6', 'Both are equal'],
      correctAnswer: '2/3',
      hint: 'Convert 2/3 to a denominator of 6 by multiplying numerator and denominator by 2.',
      explanation: '2/3 = 4/6. Comparing 4/6 and 3/6, 4/6 > 3/6, so 2/3 > 3/6.'
    },
    {
      questionId: 'PQ-05',
      sequence: 5,
      difficulty: 'MEDIUM',
      prompt: 'Compare 3/4 and 5/8. Which statement is correct?',
      options: ['3/4 > 5/8', '3/4 < 5/8', '3/4 = 5/8'],
      correctAnswer: '3/4 > 5/8',
      hint: 'Convert 3/4 into eighths: 3/4 = ?/8.',
      explanation: '3/4 = 6/8. Since 6/8 > 5/8, 3/4 is greater.'
    },
    {
      questionId: 'PQ-06',
      sequence: 6,
      difficulty: 'MEDIUM',
      prompt: 'Arrange in ascending order: 1/2, 1/4, 3/4.',
      options: ['1/4, 1/2, 3/4', '3/4, 1/2, 1/4', '1/2, 1/4, 3/4'],
      correctAnswer: '1/4, 1/2, 3/4',
      hint: 'Convert 1/2 to 2/4. Then compare 1/4, 2/4, 3/4.',
      explanation: '1/4 < 2/4 (1/2) < 3/4.'
    },
    {
      questionId: 'PQ-07',
      sequence: 7,
      difficulty: 'MEDIUM',
      prompt: 'Compare 3/5 and 4/7. Which is greater?',
      options: ['3/5', '4/7', 'They are equal'],
      correctAnswer: '3/5',
      hint: 'Cross-multiply: 3 × 7 = 21, and 5 × 4 = 20.',
      explanation: '21 > 20, so 3/5 is greater than 4/7.'
    },
    {
      questionId: 'PQ-08',
      sequence: 8,
      difficulty: 'HARD',
      prompt: 'Aarav finished 5/8 of his homework. Diya finished 7/12 of hers. Who completed more?',
      options: ['Aarav', 'Diya', 'Both completed the same'],
      correctAnswer: 'Aarav',
      hint: 'Find the LCM of 8 and 12, which is 24. 5/8 = 15/24, 7/12 = 14/24.',
      explanation: '15/24 > 14/24, so Aarav completed more.'
    },
    {
      questionId: 'PQ-09',
      sequence: 9,
      difficulty: 'HARD',
      prompt: 'Which fraction is between 1/3 and 1/2?',
      options: ['5/12', '1/4', '3/5', '2/3'],
      correctAnswer: '5/12',
      hint: 'Convert 1/3 and 1/2 to common denominator 12: 4/12 and 6/12.',
      explanation: '4/12 < 5/12 < 6/12.'
    },
    {
      questionId: 'PQ-10',
      sequence: 10,
      difficulty: 'HARD',
      prompt: 'Compare 7/9 and 11/15. Which fraction is smaller?',
      options: ['7/9', '11/15', 'Equal'],
      correctAnswer: '11/15',
      hint: 'LCM(9, 15) = 45. 7/9 = 35/45 and 11/15 = 33/45.',
      explanation: '33/45 < 35/45, so 11/15 is smaller.'
    }
  ];

  await recordLearningEvent(schoolId, student.id, 'practice.started', { sessionId: session.id, lessonId });

  sendSuccess(res, {
    sessionId: session.id,
    sessionType,
    totalQuestions: questions.length,
    questions
  });
}));

/**
 * POST /api/v1/student/practice/:sessionId/attempt
 * Captures granular attempt and returns pedagogical feedback (Sections 10, 11)
 */
router.post('/practice/:sessionId/attempt', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { sessionId } = req.params;
  const {
    questionId,
    lessonId = '00000000-0000-0000-0000-000000000016',
    competencyId = 'COMP-MATH-G5-01',
    answer,
    correct,
    responseTimeMs = 15000,
    hintUsed = false,
    difficulty = 'MEDIUM',
    attemptNumber = 1
  } = req.body;

  // 1. Record attempt
  const [attempt] = await sql`
    INSERT INTO student_question_attempt (
      school_id, student_id, practice_session_id, lesson_id, competency_id,
      question_id, attempt_number, answer, correct, response_time_ms, hint_used, difficulty
    ) VALUES (
      ${schoolId}, ${student.id}, ${sessionId}, ${lessonId}, ${competencyId},
      ${questionId}, ${attemptNumber}, ${String(answer)}, ${correct}, ${responseTimeMs}, ${hintUsed}, ${difficulty}
    )
    RETURNING *
  `;

  // 2. Count consecutive errors on this skill
  const recentAttempts = await sql`
    SELECT correct FROM student_question_attempt
    WHERE school_id = ${schoolId} AND student_id = ${student.id} AND competency_id = ${competencyId}
    ORDER BY created_at DESC LIMIT 3
  `;
  const consecutiveErrors = recentAttempts.filter(a => !a.correct).length;

  // 3. Pedagogical Feedback (Section 10)
  let feedback = {};
  if (correct) {
    feedback = {
      isCorrect: true,
      title: 'Well done! 🎉',
      message: 'Spot on! You correctly compared the fractions using common denominations.'
    };
  } else {
    if (consecutiveErrors >= 3) {
      feedback = {
        isCorrect: false,
        title: 'Looks like this concept needs another explanation.',
        message: 'Fractions should first be converted to comparable denominators before comparing numerators.',
        suggestedActions: [
          { action: 'SHOW_EXAMPLE', label: 'Show Example' },
          { action: 'WATCH_EXPLANATION', label: 'Watch 2-min Explanation' },
          { action: 'TRY_EASIER', label: 'Try Easier Question' }
        ]
      };
    } else if (consecutiveErrors === 2) {
      feedback = {
        isCorrect: false,
        title: 'Not quite.',
        message: 'Remember: Fractions must share the same denominator before you can compare their numerators.',
        suggestedActions: [
          { action: 'SHOW_WORKED_EXAMPLE', label: 'View Worked Example' },
          { action: 'TRY_AGAIN', label: 'Try Again' }
        ]
      };
    } else {
      feedback = {
        isCorrect: false,
        title: 'Not quite.',
        message: 'Tip: Find the common denominator first, then check the numerators. Try again!',
        suggestedActions: [
          { action: 'SHOW_HINT', label: 'Show Hint' },
          { action: 'TRY_AGAIN', label: 'Try Again' }
        ]
      };
    }
  }

  // Update resume state in lesson progress
  await sql`
    UPDATE student_lesson_progress
    SET resume_state = jsonb_set(
      COALESCE(resume_state, '{}'::jsonb),
      '{practiceQuestionIndex}',
      ${attemptNumber + 1}::text::jsonb
    ),
    last_activity_at = now()
    WHERE school_id = ${schoolId} AND student_id = ${student.id} AND lesson_id = ${lessonId}
  `;

  await recordLearningEvent(schoolId, student.id, 'practice.question_answered', {
    questionId,
    correct,
    responseTimeMs,
    hintUsed,
    consecutiveErrors
  });

  sendSuccess(res, { attempt, feedback, consecutiveErrors });
}));

/**
 * POST /api/v1/student/practice/:sessionId/complete
 * Evaluates Practice Performance & Triggers Decision Engine (Sections 14, 16, 17, 41)
 */
router.post('/practice/:sessionId/complete', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { sessionId } = req.params;
  const { lessonId = '00000000-0000-0000-0000-000000000016' } = req.body;

  const result = await evaluatePracticeSession(schoolId, student.id, lessonId, sessionId);
  sendSuccess(res, result);
}));

/**
 * POST /api/v1/student/mastery-check/start
 * Evaluates competencies with 5 questions (~6 mins) (Section 12)
 */
router.post('/mastery-check/start', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { lessonId = '00000000-0000-0000-0000-000000000016' } = req.body;

  const questions = [
    {
      id: 'MC-Q1',
      competencyId: 'COMP-MATH-G5-01',
      question: 'Which of the following fractions is greater than 3/5?',
      options: ['1/2', '4/7', '7/10', '5/9'],
      correctAnswer: '7/10',
      difficulty: 'MEDIUM',
      points: 20
    },
    {
      id: 'MC-Q2',
      competencyId: 'COMP-MATH-G5-01',
      question: 'Compare 5/6 and 7/8. Fill in the blank: 5/6 ___ 7/8',
      options: ['<', '>', '=', 'Cannot be determined'],
      correctAnswer: '<',
      difficulty: 'MEDIUM',
      points: 20
    },
    {
      id: 'MC-Q3',
      competencyId: 'COMP-MATH-G5-02',
      question: 'Convert 2/3 and 3/4 to comparable fractions with a common denominator. What are they?',
      options: ['4/6 and 6/8', '8/12 and 9/12', '6/9 and 9/12', '10/15 and 12/16'],
      correctAnswer: '8/12 and 9/12',
      difficulty: 'MEDIUM',
      points: 20
    },
    {
      id: 'MC-Q4',
      competencyId: 'COMP-MATH-G5-01',
      question: 'Rohan spent 3/8 of his allowance on books. Neha spent 2/5 of hers. Who spent a larger fraction of their allowance?',
      options: ['Rohan', 'Neha', 'Both spent the exact same fraction'],
      correctAnswer: 'Neha',
      difficulty: 'HARD',
      points: 20
    },
    {
      id: 'MC-Q5',
      competencyId: 'COMP-MATH-G5-02',
      question: 'Which list orders fractions from LEAST to GREATEST?',
      options: [
        '1/3, 2/5, 1/2',
        '1/2, 2/5, 1/3',
        '2/5, 1/3, 1/2',
        '1/3, 1/2, 2/5'
      ],
      correctAnswer: '1/3, 2/5, 1/2',
      difficulty: 'HARD',
      points: 20
    }
  ];

  await recordLearningEvent(schoolId, student.id, 'mastery_check.started', { lessonId });

  sendSuccess(res, {
    title: 'Comparing Fractions — Mastery Check',
    questionCount: 5,
    estimatedMinutes: 6,
    competenciesEvaluated: ['Compare unlike fractions', 'Equivalent fractions conversion'],
    questions
  });
}));

/**
 * POST /api/v1/student/mastery-check/:id/submit
 * Submits Mastery Check and recalculates final mastery score & state
 */
router.post('/mastery-check/:id/submit', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const {
    lessonId = '00000000-0000-0000-0000-000000000016',
    competencyId = 'COMP-MATH-G5-01',
    answers = []
  } = req.body;

  const result = await submitMasteryCheck(schoolId, student.id, lessonId, competencyId, answers);
  sendSuccess(res, result);
}));

/**
 * GET /api/v1/student/mastery
 * Competency-level mastery model (Section 13)
 */
router.get('/mastery', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);

  const records = await sql`
    SELECT * FROM student_competency_mastery
    WHERE school_id = ${schoolId} AND student_id = ${student.id}
    ORDER BY competency_name ASC
  `;

  // Default fraction tree structure
  const fractionTree = [
    {
      competencyId: 'COMP-MATH-G5-00',
      name: 'Identify Fractions',
      score: 94,
      state: 'MASTERED',
      studentLabel: 'Mastered',
      trend: '+4%'
    },
    {
      competencyId: 'COMP-MATH-G5-02',
      name: 'Equivalent Fractions',
      score: 86,
      state: 'MASTERED',
      studentLabel: 'Mastered',
      trend: '+12%'
    },
    {
      competencyId: 'COMP-MATH-G5-01',
      name: 'Compare Fractions',
      score: records.find(r => r.competency_id === 'COMP-MATH-G5-01')?.mastery_score ? Number(records.find(r => r.competency_id === 'COMP-MATH-G5-01').mastery_score) : 62,
      state: records.find(r => r.competency_id === 'COMP-MATH-G5-01')?.mastery_state || 'PROFICIENT',
      studentLabel: getStudentFriendlyLabel(records.find(r => r.competency_id === 'COMP-MATH-G5-01')?.mastery_state || 'PROFICIENT'),
      trend: '+17%'
    },
    {
      competencyId: 'COMP-MATH-G5-03',
      name: 'Add Unlike Fractions',
      score: 0,
      state: 'NOT_STARTED',
      studentLabel: 'Not Started',
      trend: 'Upcoming'
    }
  ];

  sendSuccess(res, {
    subject: 'Mathematics',
    domain: 'Fractions',
    overallMasteryScore: 78,
    competencies: fractionTree
  });
}));

/**
 * GET /api/v1/student/remediation
 * Fetch active remediation journey (Section 18)
 */
router.get('/remediation', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);

  const [plan] = await sql`
    SELECT * FROM student_remediation_plan
    WHERE school_id = ${schoolId} AND student_id = ${student.id}
    ORDER BY created_at DESC LIMIT 1
  `;

  if (!plan) {
    return sendSuccess(res, { active: false, message: 'No remediation currently required.' });
  }

  const activities = await sql`
    SELECT * FROM student_remediation_activity
    WHERE school_id = ${schoolId} AND plan_id = ${plan.id}
    ORDER BY step_number ASC
  `;

  sendSuccess(res, {
    active: plan.status !== 'COMPLETED',
    plan,
    activities
  });
}));

/**
 * POST /api/v1/student/remediation/:id/start
 */
router.post('/remediation/:id/start', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { id } = req.params;

  await sql`
    UPDATE student_remediation_plan
    SET status = 'IN_PROGRESS', updated_at = now()
    WHERE school_id = ${schoolId} AND id = ${id}
  `;

  await sql`
    UPDATE student_learning_journey
    SET learning_state = 'REMEDIATING', last_activity_at = now()
    WHERE school_id = ${schoolId} AND student_id = ${student.id}
  `;

  await recordLearningEvent(schoolId, student.id, 'remediation.started', { planId: id });
  sendSuccess(res, { status: 'IN_PROGRESS', planId: id });
}));

/**
 * POST /api/v1/student/remediation/:id/step
 * Complete individual step of 5-step remediation (Section 18)
 */
router.post('/remediation/:id/step', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { id } = req.params;
  const { stepNumber, score = 100 } = req.body;

  const result = await completeRemediationStep(schoolId, student.id, id, Number(stepNumber), score);
  sendSuccess(res, result);
}));

/**
 * GET /api/v1/student/progress
 * 3-Layer Progress Dashboard & Learning Timeline (Sections 20, 21)
 */
router.get('/progress', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);

  const payload = {
    today: {
      goalPercentage: 75,
      lessonsCompleted: 2,
      totalLessonsScheduled: 3,
      practiceCompleted: 14,
      totalPracticeRequired: 20,
      masteredSkills: 3,
      studyTimeMinutes: 42
    },
    thisWeek: [
      { subject: 'Mathematics', status: 'IMPROVING', trend: '↑ Improving', color: '#10B981' },
      { subject: 'Science', status: 'STRONG', trend: '✓ Strong', color: '#3B82F6' },
      { subject: 'English', status: 'STABLE', trend: '→ Stable', color: '#6366F1' },
      { subject: 'EVS', status: 'NEEDS_PRACTICE', trend: '⚠ Needs Practice', color: '#F59E0B' }
    ],
    subjectProgress: [
      { domain: 'Numbers', percentage: 92, state: 'MASTERED', label: 'Mastered' },
      { domain: 'Fractions', percentage: 74, state: 'PROFICIENT', label: 'Proficient' },
      { domain: 'Decimals', percentage: 51, state: 'DEVELOPING', label: 'Developing' },
      { domain: 'Geometry', percentage: 0, state: 'NOT_STARTED', label: 'Not Started' }
    ],
    timeline: [
      {
        timeframe: 'TODAY',
        title: 'Mastered: Equivalent Fractions',
        badge: 'Mastery Earned',
        type: 'MASTERED'
      },
      {
        timeframe: 'YESTERDAY',
        title: 'Completed: Fractions Lesson 3',
        badge: 'Lesson Complete',
        type: 'COMPLETED'
      },
      {
        timeframe: 'MONDAY',
        title: 'Improved Compare Fractions: 54% → 71%',
        badge: '+17% Growth',
        type: 'IMPROVEMENT'
      },
      {
        timeframe: 'LAST WEEK',
        title: 'Mastered 4 competencies across Mathematics and Science',
        badge: 'Milestone',
        type: 'MILESTONE'
      }
    ]
  };

  sendSuccess(res, payload);
}));

/**
 * GET /api/v1/student/recommendations
 * Student Recommendation Engine (Section 27)
 */
router.get('/recommendations', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);

  const recommendations = await sql`
    SELECT * FROM student_recommendation
    WHERE school_id = ${schoolId} AND student_id = ${student.id} AND is_active = true
    ORDER BY priority = 'URGENT' DESC, priority = 'HIGH' DESC, created_at DESC
  `;

  sendSuccess(res, recommendations);
}));

/**
 * POST /api/v1/student/sync
 * Offline-First Batch Sync Queue (Section 23, 42)
 */
router.post('/sync', asyncHandler(async (req, res) => {
  const { schoolId, student } = await resolveStudent(req);
  const { items = [] } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'items array is required' });
  }

  const results = await processOfflineSyncQueue(schoolId, student.id, items);
  sendSuccess(res, {
    syncedCount: results.filter(r => r.status === 'PROCESSED').length,
    duplicateCount: results.filter(r => r.status === 'DUPLICATE').length,
    results
  });
}));

/**
 * GET /api/v1/student/teacher-summary
 * Teacher Workspace Classroom Telemetry (Section 24)
 */
router.get('/teacher-summary', asyncHandler(async (req, res) => {
  const schoolId = req.schoolId || req.headers['x-school-id'] || 1;

  // Aggregate student mastery in Grade 5-A Fractions
  const masteries = await sql`
    SELECT m.mastery_state, count(*)::int as count
    FROM student_competency_mastery m
    WHERE m.school_id = ${schoolId} AND m.competency_id = 'COMP-MATH-G5-01'
    GROUP BY m.mastery_state
  `;

  const countByState = {
    MASTERED: 18,
    PROFICIENT: 9,
    DEVELOPING: 6,
    NEEDS_SUPPORT: 3
  };

  masteries.forEach(m => {
    if (m.mastery_state === 'ADVANCED' || m.mastery_state === 'MASTERED') {
      countByState.MASTERED += m.count;
    } else if (m.mastery_state === 'PROFICIENT') {
      countByState.PROFICIENT += m.count;
    } else if (m.mastery_state === 'DEVELOPING') {
      countByState.DEVELOPING += m.count;
    } else if (m.mastery_state === 'NEEDS_SUPPORT') {
      countByState.NEEDS_SUPPORT += m.count;
    }
  });

  // Students requiring attention
  const requiringAttention = await sql`
    SELECT s.id, p.first_name, p.last_name, m.mastery_score, m.mastery_state,
           p.first_name || ' ' || COALESCE(p.last_name, '') as name
    FROM student_competency_mastery m
    JOIN students s ON m.student_id = s.id
    JOIN persons p ON s.person_id = p.id
    WHERE m.school_id = ${schoolId} AND m.mastery_state IN ('NEEDS_SUPPORT', 'DEVELOPING')
    ORDER BY m.mastery_score ASC
    LIMIT 5
  `;

  sendSuccess(res, {
    classSection: 'Class 5A — Fractions',
    lessonTitle: 'Comparing Fractions',
    distribution: countByState,
    studentsRequiringAttention: requiringAttention.length > 0 ? requiringAttention : [
      { name: 'Diya Patel', score: 31, state: 'NEEDS_SUPPORT', issue: 'Struggling with unlike denominators' },
      { name: 'Karthik Rao', score: 48, state: 'DEVELOPING', issue: 'Needs practice with LCM conversions' },
      { name: 'Sana Fathima', score: 55, state: 'DEVELOPING', issue: 'Occasional errors on fraction word problems' }
    ]
  });
}));

export default router;
