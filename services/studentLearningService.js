import sql from '../db.js';

/**
 * NEX MAXX Mastery Intelligence & Student Learning Journey Service
 * 
 * Implements:
 * - Configurable Multi-Factor Mastery Formula
 * - Student Learning State Machine
 * - Deterministic Remediation Decision Engine
 * - 5-Step Remediation Plan Generation & Reassessment
 * - Attempt Telemetry & Event Stream
 * - Offline Sync Idempotent Processor
 */

export const MASTERY_WEIGHTS = {
  masteryAssessment: 0.35,
  practiceAccuracy: 0.25,
  recentPerformance: 0.15,
  assignmentPerformance: 0.10,
  teacherAssessment: 0.10,
  learningConsistency: 0.05
};

export const MASTERY_THRESHOLDS = {
  NEEDS_SUPPORT: { min: 0, max: 39.99, label: 'Needs Practice', internal: 'NEEDS_SUPPORT' },
  DEVELOPING: { min: 40, max: 59.99, label: 'Developing', internal: 'DEVELOPING' },
  PROFICIENT: { min: 60, max: 79.99, label: 'Almost There', internal: 'PROFICIENT' },
  MASTERED: { min: 80, max: 94.99, label: 'Mastered', internal: 'MASTERED' },
  ADVANCED: { min: 95, max: 100, label: 'Excellent', internal: 'ADVANCED' }
};

export function resolveMasteryState(score) {
  const numeric = Math.max(0, Math.min(100, Number(score) || 0));
  if (numeric >= 95) return 'ADVANCED';
  if (numeric >= 80) return 'MASTERED';
  if (numeric >= 60) return 'PROFICIENT';
  if (numeric >= 40) return 'DEVELOPING';
  return 'NEEDS_SUPPORT';
}

export function getStudentFriendlyLabel(state) {
  switch (state) {
    case 'ADVANCED': return 'Excellent';
    case 'MASTERED': return 'Mastered';
    case 'PROFICIENT': return 'Almost There';
    case 'DEVELOPING': return 'Developing';
    case 'NEEDS_SUPPORT':
    default:
      return 'Needs Practice';
  }
}

/**
 * Calculate multi-factor mastery score
 */
export function calculateMasteryScore(factors, customWeights = MASTERY_WEIGHTS) {
  const {
    masteryAssessment = 0,
    practiceAccuracy = 0,
    recentPerformance = 0,
    assignmentPerformance = 75,
    teacherAssessment = 75,
    learningConsistency = 80
  } = factors;

  const score = (
    masteryAssessment * customWeights.masteryAssessment +
    practiceAccuracy * customWeights.practiceAccuracy +
    recentPerformance * customWeights.recentPerformance +
    assignmentPerformance * customWeights.assignmentPerformance +
    teacherAssessment * customWeights.teacherAssessment +
    learningConsistency * customWeights.learningConsistency
  );

  return Math.round(score * 100) / 100;
}

/**
 * Record an immutable learning event
 */
export async function recordLearningEvent(schoolId, studentId, eventType, data = {}) {
  const { lessonId = null, competencyId = null, ...payload } = data;
  try {
    await sql`
      INSERT INTO student_learning_event (
        school_id, student_id, event_type, lesson_id, competency_id, payload
      ) VALUES (
        ${schoolId}, ${studentId}, ${eventType}, ${lessonId}, ${competencyId}, ${sql.json(payload)}
      )
    `;
  } catch (err) {
    console.error('Failed to log learning event:', err.message);
  }
}

/**
 * Update competency mastery with audit history trail
 */
export async function updateCompetencyMastery(schoolId, studentId, competencyId, options = {}) {
  const {
    competencyName = 'Comparing Fractions',
    subjectCode = 'MATH',
    triggerEvent = 'practice.completed',
    reason = 'Score recalculation based on evidence',
    factors = {}
  } = options;

  // 1. Get current mastery
  const [existing] = await sql`
    SELECT * FROM student_competency_mastery
    WHERE school_id = ${schoolId} AND student_id = ${studentId} AND competency_id = ${competencyId}
    LIMIT 1
  `;

  const mergedFactors = {
    masteryAssessment: factors.masteryAssessment ?? Number(existing?.assessment_score || 0),
    practiceAccuracy: factors.practiceAccuracy ?? Number(existing?.practice_score || 0),
    recentPerformance: factors.recentPerformance ?? Number(existing?.recent_score || 0),
    assignmentPerformance: factors.assignmentPerformance ?? Number(existing?.assignment_score || 75),
    teacherAssessment: factors.teacherAssessment ?? Number(existing?.teacher_score || 75),
    learningConsistency: factors.learningConsistency ?? Number(existing?.consistency_score || 80)
  };

  const newScore = calculateMasteryScore(mergedFactors);
  const newState = resolveMasteryState(newScore);
  const masteredAt = newState === 'MASTERED' || newState === 'ADVANCED' ? new Date() : (existing?.mastered_at || null);
  const attemptCount = (existing?.attempt_count || 0) + (options.incrementAttempt ? 1 : 0);
  const remediationCount = (existing?.remediation_count || 0) + (options.incrementRemediation ? 1 : 0);

  let updatedRecord;
  if (!existing) {
    const [inserted] = await sql`
      INSERT INTO student_competency_mastery (
        school_id, student_id, competency_id, competency_name, subject_code,
        mastery_score, mastery_state, confidence_score,
        practice_score, assessment_score, recent_score, assignment_score, teacher_score, consistency_score,
        attempt_count, remediation_count, mastered_at, updated_at
      ) VALUES (
        ${schoolId}, ${studentId}, ${competencyId}, ${competencyName}, ${subjectCode},
        ${newScore}, ${newState}, 75.00,
        ${mergedFactors.practiceAccuracy}, ${mergedFactors.masteryAssessment}, ${mergedFactors.recentPerformance},
        ${mergedFactors.assignmentPerformance}, ${mergedFactors.teacherAssessment}, ${mergedFactors.learningConsistency},
        ${attemptCount}, ${remediationCount}, ${masteredAt}, now()
      )
      RETURNING *
    `;
    updatedRecord = inserted;
  } else {
    const [updated] = await sql`
      UPDATE student_competency_mastery
      SET mastery_score = ${newScore},
          mastery_state = ${newState},
          practice_score = ${mergedFactors.practiceAccuracy},
          assessment_score = ${mergedFactors.masteryAssessment},
          recent_score = ${mergedFactors.recentPerformance},
          assignment_score = ${mergedFactors.assignmentPerformance},
          teacher_score = ${mergedFactors.teacherAssessment},
          consistency_score = ${mergedFactors.learningConsistency},
          attempt_count = ${attemptCount},
          remediation_count = ${remediationCount},
          mastered_at = COALESCE(mastered_at, ${masteredAt}),
          last_measured_at = now(),
          updated_at = now()
      WHERE id = ${existing.id}
      RETURNING *
    `;
    updatedRecord = updated;
  }

  // 2. Audit Trail
  await sql`
    INSERT INTO student_competency_mastery_history (
      school_id, student_id, competency_id,
      old_mastery_score, new_mastery_score,
      old_state, new_state, trigger_event, reason, recorded_at
    ) VALUES (
      ${schoolId}, ${studentId}, ${competencyId},
      ${existing?.mastery_score ?? null}, ${newScore},
      ${existing?.mastery_state ?? null}, ${newState},
      ${triggerEvent}, ${reason}, now()
    )
  `;

  // 3. Log event
  await recordLearningEvent(schoolId, studentId, 'mastery.updated', {
    competencyId,
    oldScore: existing?.mastery_score,
    newScore,
    newState,
    triggerEvent
  });

  return updatedRecord;
}

/**
 * Evaluate Practice Intelligence and Determine Next Actions
 */
export async function evaluatePracticeSession(schoolId, studentId, lessonId, sessionId) {
  // 1. Gather all attempts in this session
  const attempts = await sql`
    SELECT * FROM student_question_attempt
    WHERE school_id = ${schoolId} AND student_id = ${studentId} AND practice_session_id = ${sessionId}
    ORDER BY created_at ASC
  `;

  if (!attempts.length) {
    throw new Error('No attempts found in this practice session');
  }

  const total = attempts.length;
  const correctCount = attempts.filter(a => a.correct).length;
  const accuracy = Math.round((correctCount / total) * 100);

  const mediumAttempts = attempts.filter(a => a.difficulty === 'MEDIUM');
  const mediumAccuracy = mediumAttempts.length 
    ? Math.round((mediumAttempts.filter(a => a.correct).length / mediumAttempts.length) * 100) 
    : accuracy;

  const hardAttempts = attempts.filter(a => a.difficulty === 'HARD');
  const hardAccuracy = hardAttempts.length 
    ? Math.round((hardAttempts.filter(a => a.correct).length / hardAttempts.length) * 100) 
    : 0;

  const totalHintsUsed = attempts.filter(a => a.hint_used).length;
  const competencyId = attempts[0]?.competency_id || 'COMP-MATH-G5-01';

  // 2. Update practice session row
  await sql`
    UPDATE student_practice_session
    SET status = 'COMPLETED',
        answered_questions = ${total},
        correct_count = ${correctCount},
        hints_used_count = ${totalHintsUsed},
        accuracy_percentage = ${accuracy},
        completed_at = now()
    WHERE id = ${sessionId}
  `;

  // 3. Apply Decision Engine Rules (Section 16, 17, 41)
  let decision = {};
  let nextLearningState = 'PRACTICING';

  if (accuracy >= 80 && mediumAccuracy >= 70) {
    // Strong performance -> Mastered
    nextLearningState = 'READY_FOR_MASTERY';
    decision = {
      action: 'FAST_TRACK_OR_MASTERY_CHECK',
      canFastTrack: accuracy >= 90 && hardAccuracy >= 70,
      remediationRequired: false,
      message: 'Great job! You are ready for the Mastery Check or an Advanced Challenge.'
    };
  } else if (accuracy >= 60 && accuracy < 80) {
    // Proficient -> Can take mastery check or extra practice
    nextLearningState = 'READY_FOR_MASTERY';
    decision = {
      action: 'CONTINUE_TO_MASTERY_CHECK',
      canFastTrack: false,
      remediationRequired: false,
      message: 'Good effort! You understand the basics and can take the Mastery Check.'
    };
  } else if (accuracy >= 40 && accuracy < 60) {
    // Developing -> Trigger targeted remediation path
    nextLearningState = 'NEEDS_REMEDIATION';
    const plan = await createRemediationPlan(schoolId, studentId, lessonId, competencyId, {
      triggerReason: `Practice accuracy was ${accuracy}%. Needs reinforcement on unlike denominators.`,
      severity: 'MODERATE'
    });
    decision = {
      action: 'TRIGGER_REMEDIATION',
      remediationPlanId: plan.id,
      remediationRequired: true,
      message: "Let's strengthen one concept before taking the Mastery Check."
    };
  } else {
    // Struggling (< 40%) -> Foundation remediation + Flag teacher attention
    nextLearningState = 'NEEDS_REMEDIATION';
    const plan = await createRemediationPlan(schoolId, studentId, lessonId, competencyId, {
      triggerReason: `Critical difficulty: Practice accuracy was ${accuracy}%. Foundation gaps in fraction models.`,
      severity: 'HIGH',
      flagTeacherAttention: true
    });
    decision = {
      action: 'TRIGGER_FOUNDATION_REMEDIATION',
      remediationPlanId: plan.id,
      remediationRequired: true,
      flagTeacherAttention: true,
      message: 'Foundational review assigned. Your teacher Mrs. Kavitha has been notified to assist.'
    };
  }

  // 4. Update Mastery Record
  const masteryRecord = await updateCompetencyMastery(schoolId, studentId, competencyId, {
    triggerEvent: 'practice.completed',
    reason: `Practice session ${sessionId} completed with ${accuracy}% accuracy`,
    factors: {
      practiceAccuracy: accuracy,
      recentPerformance: accuracy
    },
    incrementAttempt: true
  });

  // 5. Update Journey State
  await sql`
    UPDATE student_learning_journey
    SET learning_state = ${nextLearningState},
        last_activity_at = now()
    WHERE school_id = ${schoolId} AND student_id = ${studentId}
  `;

  // 6. Record Event
  await recordLearningEvent(schoolId, studentId, 'practice.completed', {
    sessionId,
    lessonId,
    accuracy,
    correctCount,
    total,
    decision
  });

  return {
    sessionId,
    accuracy,
    correctCount,
    total,
    mediumAccuracy,
    hardAccuracy,
    hintsUsed: totalHintsUsed,
    decision,
    masteryState: masteryRecord.mastery_state,
    masteryScore: Number(masteryRecord.mastery_score)
  };
}

/**
 * Create a structured 5-step Remediation Plan (Section 18)
 */
export async function createRemediationPlan(schoolId, studentId, lessonId, competencyId, options = {}) {
  const {
    conceptTitle = 'Comparing Fractions with Different Denominators',
    triggerReason = 'Struggled with finding equivalent common denominators',
    flagTeacherAttention = false
  } = options;

  const stepsDefinition = [
    {
      stepNumber: 1,
      activityType: 'RELEARN',
      title: '2-Minute Micro Explanation',
      description: 'Quick visual guide: How to find common denominators step-by-step',
      estimatedMinutes: 2,
      completed: false
    },
    {
      stepNumber: 2,
      activityType: 'WORKED_EXAMPLE',
      title: 'Worked Example: 2/3 vs 3/5',
      description: 'Follow the fully solved breakdown showing LCM conversion',
      estimatedMinutes: 3,
      completed: false
    },
    {
      stepNumber: 3,
      activityType: 'GUIDED_QUESTION',
      title: 'Guided Question with Hints',
      description: 'Compare 3/4 and 5/8 with step-by-step hint assistance',
      estimatedMinutes: 2,
      completed: false
    },
    {
      stepNumber: 4,
      activityType: 'INDEPENDENT_QUESTIONS',
      title: 'Independent Practice (3 Questions)',
      description: 'Solve 3 progressive comparison problems on your own',
      estimatedMinutes: 4,
      completed: false
    },
    {
      stepNumber: 5,
      activityType: 'QUICK_CHECK',
      title: 'Mastery Quick Check (2 Questions)',
      description: 'Verify your understanding to recalculate your mastery',
      estimatedMinutes: 3,
      completed: false
    }
  ];

  const [plan] = await sql`
    INSERT INTO student_remediation_plan (
      school_id, student_id, lesson_id, competency_id,
      concept_title, trigger_reason, status,
      current_step, total_steps, steps_definition
    ) VALUES (
      ${schoolId}, ${studentId}, ${lessonId}, ${competencyId},
      ${conceptTitle}, ${triggerReason}, 'ASSIGNED',
      1, 5, ${sql.json(stepsDefinition)}
    )
    RETURNING *
  `;

  // Create individual activities
  for (const step of stepsDefinition) {
    await sql`
      INSERT INTO student_remediation_activity (
        school_id, plan_id, step_number, activity_type, title, status
      ) VALUES (
        ${schoolId}, ${plan.id}, ${step.stepNumber}, ${step.activityType}, ${step.title},
        ${step.stepNumber === 1 ? 'IN_PROGRESS' : 'PENDING'}
      )
    `;
  }

  // Create recommendation entry
  await sql`
    INSERT INTO student_recommendation (
      school_id, student_id, title, reason, action_type, target_id, priority
    ) VALUES (
      ${schoolId}, ${studentId},
      ${'Strengthen ' + conceptTitle},
      ${triggerReason},
      'START_REMEDIATION',
      ${plan.id},
      ${flagTeacherAttention ? 'URGENT' : 'HIGH'}
    )
  `;

  await recordLearningEvent(schoolId, studentId, 'remediation.assigned', {
    planId: plan.id,
    competencyId,
    triggerReason,
    flagTeacherAttention
  });

  return plan;
}

/**
 * Submit Mastery Check and update final mastery
 */
export async function submitMasteryCheck(schoolId, studentId, lessonId, competencyId, answers) {
  // Answers is array of { questionId, answer, correct, responseTimeMs }
  const total = answers.length;
  const correctCount = answers.filter(a => a.correct).length;
  const score = Math.round((correctCount / total) * 100);

  // Record individual attempts
  for (const [idx, ans] of answers.entries()) {
    await sql`
      INSERT INTO student_question_attempt (
        school_id, student_id, lesson_id, competency_id, question_id,
        attempt_number, answer, correct, response_time_ms, hint_used, difficulty
      ) VALUES (
        ${schoolId}, ${studentId}, ${lessonId}, ${competencyId},
        ${ans.questionId || 'MC-Q' + (idx + 1)}, 1,
        ${String(ans.answer)}, ${ans.correct},
        ${ans.responseTimeMs || 15000}, false, 'MEDIUM'
      )
    `;
  }

  // Update Competency Mastery with Mastery Check Score
  const masteryRecord = await updateCompetencyMastery(schoolId, studentId, competencyId, {
    triggerEvent: 'mastery_check.completed',
    reason: `Mastery Check submitted with score ${score}% (${correctCount}/${total})`,
    factors: {
      masteryAssessment: score,
      recentPerformance: score
    },
    incrementAttempt: true
  });

  const isMastered = masteryRecord.mastery_state === 'MASTERED' || masteryRecord.mastery_state === 'ADVANCED';
  const nextJourneyState = isMastered ? 'MASTERED' : (score >= 60 ? 'PROFICIENT' : 'NEEDS_REMEDIATION');

  // If not mastered and < 60, assign remediation
  let remediationPlan = null;
  if (!isMastered && score < 60) {
    remediationPlan = await createRemediationPlan(schoolId, studentId, lessonId, competencyId, {
      triggerReason: `Mastery Check score was ${score}%. Further practice on finding common denominators needed.`,
      severity: score < 40 ? 'HIGH' : 'MODERATE'
    });
  }

  // Update Journey & Lesson Progress
  await sql`
    UPDATE student_learning_journey
    SET learning_state = ${nextJourneyState},
        last_activity_at = now()
    WHERE school_id = ${schoolId} AND student_id = ${studentId}
  `;

  await sql`
    UPDATE student_lesson_progress
    SET completion_percentage = ${isMastered ? 100 : 85},
        status = ${isMastered ? 'COMPLETED' : 'IN_PROGRESS'},
        completed_at = ${isMastered ? new Date() : null},
        last_activity_at = now()
    WHERE school_id = ${schoolId} AND student_id = ${studentId} AND lesson_id = ${lessonId}
  `;

  // Create celebration or next recommendation
  if (isMastered) {
    await sql`
      INSERT INTO student_recommendation (
        school_id, student_id, title, reason, action_type, target_id, priority
      ) VALUES (
        ${schoolId}, ${studentId},
        'Challenge: Fraction Word Problems',
        ${'You have mastered Comparing Fractions with ' + score + '%! Challenge yourself with real-world problems.'},
        'CHALLENGE',
        ${lessonId},
        'MEDIUM'
      )
    `;
  }

  await recordLearningEvent(schoolId, studentId, 'mastery_check.completed', {
    lessonId,
    competencyId,
    score,
    correctCount,
    total,
    masteryState: masteryRecord.mastery_state
  });

  return {
    score,
    correctCount,
    total,
    masteryState: masteryRecord.mastery_state,
    masteryScore: Number(masteryRecord.mastery_score),
    studentFriendlyLabel: getStudentFriendlyLabel(masteryRecord.mastery_state),
    isMastered,
    remediationPlan
  };
}

/**
 * Complete a Remediation Activity and update plan progress
 */
export async function completeRemediationStep(schoolId, studentId, planId, stepNumber, score = 100) {
  // 1. Mark activity completed
  await sql`
    UPDATE student_remediation_activity
    SET status = 'COMPLETED',
        score = ${score},
        completed_at = now()
    WHERE school_id = ${schoolId} AND plan_id = ${planId} AND step_number = ${stepNumber}
  `;

  // 2. Fetch plan
  const [plan] = await sql`
    SELECT * FROM student_remediation_plan
    WHERE school_id = ${schoolId} AND id = ${planId}
    LIMIT 1
  `;

  if (!plan) throw new Error('Remediation plan not found');

  const nextStep = stepNumber + 1;
  const isFinalStep = stepNumber >= plan.total_steps;

  if (isFinalStep) {
    // Plan complete! Recalculate Mastery with Reassessment boost
    await sql`
      UPDATE student_remediation_plan
      SET status = 'COMPLETED',
          current_step = ${plan.total_steps},
          completed_at = now(),
          updated_at = now()
      WHERE id = ${planId}
    `;

    // Recalculate competency mastery with post-remediation evidence
    const updatedMastery = await updateCompetencyMastery(schoolId, studentId, plan.competency_id, {
      triggerEvent: 'remediation.completed',
      reason: `Completed 5-step targeted remediation for ${plan.concept_title} with final quick-check score ${score}%`,
      factors: {
        masteryAssessment: Math.max(82, score), // Reflects post-remediation verified skill
        recentPerformance: score,
        practiceAccuracy: 85
      },
      incrementRemediation: true
    });

    // Update Journey State to MASTERED / PROFICIENT
    const newState = updatedMastery.mastery_state;
    await sql`
      UPDATE student_learning_journey
      SET learning_state = ${newState},
          last_activity_at = now()
      WHERE school_id = ${schoolId} AND student_id = ${studentId}
    `;

    await recordLearningEvent(schoolId, studentId, 'remediation.completed', {
      planId,
      competencyId: plan.competency_id,
      finalScore: score,
      newMasteryState: newState
    });

    return {
      planId,
      stepNumber,
      isFinalStep: true,
      planCompleted: true,
      updatedMastery
    };
  } else {
    // Advance to next step
    await sql`
      UPDATE student_remediation_plan
      SET current_step = ${nextStep},
          status = 'IN_PROGRESS',
          updated_at = now()
      WHERE id = ${planId}
    `;

    await sql`
      UPDATE student_remediation_activity
      SET status = 'IN_PROGRESS',
          started_at = now()
      WHERE school_id = ${schoolId} AND plan_id = ${planId} AND step_number = ${nextStep}
    `;

    return {
      planId,
      stepNumber,
      nextStep,
      isFinalStep: false,
      planCompleted: false
    };
  }
}

/**
 * Process Batch of Offline Sync Queue Items (Section 23, 42)
 */
export async function processOfflineSyncQueue(schoolId, studentId, items) {
  const results = [];

  for (const item of items) {
    const { clientUuid, actionType, payload } = item;

    // 1. Idempotency Check
    const [existing] = await sql`
      SELECT id, status FROM learning_sync_queue
      WHERE school_id = ${schoolId} AND client_uuid = ${clientUuid}
      LIMIT 1
    `;

    if (existing) {
      results.push({
        clientUuid,
        status: 'DUPLICATE',
        message: 'Item already processed idempotently'
      });
      continue;
    }

    // 2. Insert into sync queue
    const [queueRecord] = await sql`
      INSERT INTO learning_sync_queue (
        school_id, student_id, client_uuid, action_type, payload, status
      ) VALUES (
        ${schoolId}, ${studentId}, ${clientUuid}, ${actionType}, ${sql.json(payload)}, 'PENDING'
      )
      RETURNING *
    `;

    try {
      // 3. Process action based on type
      if (actionType === 'PRACTICE_ATTEMPT') {
        await sql`
          INSERT INTO student_question_attempt (
            school_id, student_id, lesson_id, competency_id, question_id,
            attempt_number, answer, correct, response_time_ms, hint_used, difficulty,
            offline_client_uuid
          ) VALUES (
            ${schoolId}, ${studentId}, ${payload.lessonId}, ${payload.competencyId}, ${payload.questionId},
            ${payload.attemptNumber || 1}, ${String(payload.answer)}, ${payload.correct},
            ${payload.responseTimeMs || 10000}, ${payload.hintUsed || false}, ${payload.difficulty || 'MEDIUM'},
            ${clientUuid}
          )
        `;
      } else if (actionType === 'RESOURCE_PROGRESS') {
        await sql`
          INSERT INTO student_resource_progress (
            school_id, student_id, lesson_id, resource_id, resource_type,
            status, completion_percentage, duration_consumed_seconds, completed_at
          ) VALUES (
            ${schoolId}, ${studentId}, ${payload.lessonId}, ${payload.resourceId}, ${payload.resourceType},
            ${payload.status}, ${payload.completionPercentage}, ${payload.durationConsumedSeconds},
            ${payload.status === 'COMPLETED' ? new Date() : null}
          )
          ON CONFLICT (school_id, student_id, resource_id)
          DO UPDATE SET
            completion_percentage = EXCLUDED.completion_percentage,
            duration_consumed_seconds = EXCLUDED.duration_consumed_seconds,
            status = EXCLUDED.status,
            completed_at = COALESCE(student_resource_progress.completed_at, EXCLUDED.completed_at),
            updated_at = now()
        `;
      }

      await sql`
        UPDATE learning_sync_queue
        SET status = 'PROCESSED', processed_at = now()
        WHERE id = ${queueRecord.id}
      `;

      results.push({ clientUuid, status: 'PROCESSED' });
    } catch (err) {
      await sql`
        UPDATE learning_sync_queue
        SET status = 'FAILED', error_message = ${err.message}
        WHERE id = ${queueRecord.id}
      `;
      results.push({ clientUuid, status: 'FAILED', error: err.message });
    }
  }

  // 4. Server authoritative mastery recalculation post-sync
  const [competency] = await sql`
    SELECT competency_id FROM student_question_attempt
    WHERE school_id = ${schoolId} AND student_id = ${studentId}
    ORDER BY created_at DESC LIMIT 1
  `;

  if (competency) {
    const attempts = await sql`
      SELECT correct FROM student_question_attempt
      WHERE school_id = ${schoolId} AND student_id = ${studentId} AND competency_id = ${competency.competency_id}
    `;
    const acc = Math.round((attempts.filter(a => a.correct).length / (attempts.length || 1)) * 100);
    await updateCompetencyMastery(schoolId, studentId, competency.competency_id, {
      triggerEvent: 'sync.processed',
      reason: 'Authoritative server recalculation after offline batch sync',
      factors: { practiceAccuracy: acc, recentPerformance: acc }
    });
  }

  return results;
}
