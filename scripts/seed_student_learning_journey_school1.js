import sql from '../db.js';
import { updateCompetencyMastery, createRemediationPlan } from '../services/studentLearningService.js';

/**
 * Seed Golden Path Prototype for School 1:
 * - Grade 5-A Mathematics: Fractions -> Comparing Fractions
 * - 3 Personas:
 *    Student A (Strong - Bhanu Reddy, 92% practice -> MASTERED -> Challenge unlocked)
 *    Student B (Average - Aarav Sharma, 68% practice -> DEVELOPING -> Remediation path -> Reassessment)
 *    Student C (Struggling - Diya Patel, 31% practice -> NEEDS_SUPPORT -> Foundation remediation + Teacher attention flag)
 * - 3 Learning Blocks (Discover, Understand, Example)
 * - 6 Resources (Video, Notes, Interactive Visualizer, Worksheet, Audio, Concept Cards)
 * - 10 Practice Questions with Progressive Difficulty
 * - 5 Mastery Questions
 * - Remediation Micro-Lesson + 5 Activities
 */
async function seedStudentLearningJourneySchool1() {
  console.log('Seeding Student Learning Journey Golden Path for School 1...');
  const schoolId = 1;

  // 1. Resolve Academic Year & Class 5-A
  const [ay] = await sql`SELECT id FROM academic_years WHERE school_id = ${schoolId} ORDER BY id DESC LIMIT 1`;
  const [cls] = await sql`SELECT id FROM classes WHERE school_id = ${schoolId} AND name = '5' LIMIT 1`;
  const [sec] = await sql`SELECT id FROM sections WHERE school_id = ${schoolId} AND name = 'A' LIMIT 1`;

  let [cs] = await sql`
    SELECT id FROM class_sections
    WHERE school_id = ${schoolId} AND class_id = ${cls.id} AND section_id = ${sec.id}
    LIMIT 1
  `;

  // 2. Resolve or Ensure Lesson "Comparing Fractions"
  let [lesson] = await sql`
    SELECT id, title FROM curriculum_topics
    WHERE school_id = ${schoolId} AND title ILIKE '%Comparing Fractions%'
    LIMIT 1
  `;

  const lessonId = lesson?.id || '00000000-0000-0000-0000-000000000016';
  const competencyId = 'COMP-MATH-G5-01';

  // 3. Ensure 3 Student Personas exist
  const personas = [
    {
      admissionNo: '1001',
      firstName: 'Bhanu',
      lastName: 'Reddy',
      displayName: 'Bhanu Reddy',
      rollNumber: 1,
      gender: 1,
      type: 'STRONG',
      practiceAccuracy: 92,
      masteryAssessment: 90,
      recentScore: 92,
      expectedState: 'MASTERED'
    },
    {
      admissionNo: '1002',
      firstName: 'Aarav',
      lastName: 'Sharma',
      displayName: 'Aarav Sharma',
      rollNumber: 2,
      gender: 1,
      type: 'AVERAGE',
      practiceAccuracy: 68,
      masteryAssessment: 65,
      recentScore: 68,
      expectedState: 'DEVELOPING'
    },
    {
      admissionNo: '1003',
      firstName: 'Diya',
      lastName: 'Patel',
      displayName: 'Diya Patel',
      rollNumber: 3,
      gender: 2,
      type: 'STRUGGLING',
      practiceAccuracy: 31,
      masteryAssessment: 35,
      recentScore: 31,
      expectedState: 'NEEDS_SUPPORT'
    }
  ];

  for (const p of personas) {
    // Check if student exists by admission_no
    let [student] = await sql`
      SELECT s.id, s.person_id
      FROM students s
      JOIN persons pr ON s.person_id = pr.id
      WHERE s.school_id = ${schoolId} AND s.admission_no = ${p.admissionNo}
      LIMIT 1
    `;

    if (!student) {
      // Create person
      const [person] = await sql`
        INSERT INTO persons (school_id, first_name, last_name, display_name, gender_id)
        VALUES (${schoolId}, ${p.firstName}, ${p.lastName}, ${p.displayName}, ${p.gender})
        RETURNING id
      `;

      // Create student
      const [newStudent] = await sql`
        INSERT INTO students (school_id, person_id, admission_no, admission_date, status_id)
        VALUES (${schoolId}, ${person.id}, ${p.admissionNo}, '2026-06-01', 1)
        RETURNING id, person_id
      `;
      student = newStudent;

      // Enroll in 5-A
      if (cs && ay) {
        await sql`
          INSERT INTO student_enrollments (
            school_id, student_id, academic_year_id, class_section_id, roll_number, start_date, status
          ) VALUES (
            ${schoolId}, ${student.id}, ${ay.id}, ${cs.id}, ${p.rollNumber}, '2026-06-01', 'active'
          )
          ON CONFLICT DO NOTHING
        `;
      }
    }

    const studentId = student.id;

    // 4. Initialize or Update Student Learning Journey
    await sql`
      INSERT INTO student_learning_journey (
        school_id, student_id, current_lesson_id, learning_state,
        streak_days, today_study_time_seconds, daily_goal_percentage, resume_state
      ) VALUES (
        ${schoolId}, ${studentId}, ${lessonId},
        ${p.type === 'STRONG' ? 'READY_FOR_MASTERY' : (p.type === 'AVERAGE' ? 'NEEDS_REMEDIATION' : 'NEEDS_REMEDIATION')},
        ${p.type === 'STRONG' ? 6 : 4},
        ${p.type === 'STRONG' ? 2700 : 1900},
        ${p.type === 'STRONG' ? 88 : 55},
        ${sql.json({ practiceQuestionIndex: 7, totalQuestions: 10, currentBlockId: 'block_practice' })}
      )
      ON CONFLICT (school_id, student_id)
      DO UPDATE SET
        learning_state = EXCLUDED.learning_state,
        streak_days = EXCLUDED.streak_days,
        today_study_time_seconds = EXCLUDED.today_study_time_seconds,
        daily_goal_percentage = EXCLUDED.daily_goal_percentage,
        resume_state = EXCLUDED.resume_state,
        updated_at = now()
    `;

    // 5. Initialize Lesson Progress
    await sql`
      INSERT INTO student_lesson_progress (
        school_id, student_id, lesson_id, status, completion_percentage,
        current_block_id, total_time_seconds, resume_state
      ) VALUES (
        ${schoolId}, ${studentId}, ${lessonId}, 'IN_PROGRESS',
        ${p.type === 'STRONG' ? 85 : (p.type === 'AVERAGE' ? 68 : 35)},
        'block_practice',
        ${p.type === 'STRONG' ? 1800 : 1200},
        ${sql.json({ practiceQuestionIndex: 6, totalQuestions: 10 })}
      )
      ON CONFLICT (school_id, student_id, lesson_id)
      DO UPDATE SET
        completion_percentage = EXCLUDED.completion_percentage,
        status = EXCLUDED.status,
        resume_state = EXCLUDED.resume_state,
        updated_at = now()
    `;

    // 6. Set up Competencies Mastery Tree (Section 13)
    // - Identify fractions: 94%
    // - Equivalent fractions: 86%
    // - Compare fractions: Persona-specific
    // - Add fractions: Not Started
    await sql`
      INSERT INTO student_competency_mastery (
        school_id, student_id, competency_id, competency_name, subject_code,
        mastery_score, mastery_state, practice_score, assessment_score, recent_score
      ) VALUES
        (${schoolId}, ${studentId}, 'COMP-MATH-G5-00', 'Identify Fractions', 'MATH', 94.00, 'MASTERED', 95.00, 93.00, 94.00),
        (${schoolId}, ${studentId}, 'COMP-MATH-G5-02', 'Equivalent Fractions', 'MATH', 86.00, 'MASTERED', 88.00, 84.00, 86.00)
      ON CONFLICT (school_id, student_id, competency_id)
      DO UPDATE SET mastery_score = EXCLUDED.mastery_score, mastery_state = EXCLUDED.mastery_state
    `;

    // Seed Comparing Fractions Mastery based on Persona
    await updateCompetencyMastery(schoolId, studentId, competencyId, {
      competencyName: 'Compare Fractions',
      subjectCode: 'MATH',
      triggerEvent: 'seed.initialization',
      reason: `Initial seed calibration for persona ${p.type}`,
      factors: {
        practiceAccuracy: p.practiceAccuracy,
        masteryAssessment: p.masteryAssessment,
        recentPerformance: p.recentScore,
        assignmentPerformance: p.type === 'STRONG' ? 95 : (p.type === 'AVERAGE' ? 70 : 40),
        teacherAssessment: p.type === 'STRONG' ? 90 : (p.type === 'AVERAGE' ? 70 : 40),
        learningConsistency: p.type === 'STRONG' ? 90 : 70
      }
    });

    // 7. Persona Specific Remediation Plans
    if (p.type === 'AVERAGE') {
      // Create active remediation plan
      await createRemediationPlan(schoolId, studentId, lessonId, competencyId, {
        conceptTitle: 'Comparing Fractions with Different Denominators',
        triggerReason: 'Practice accuracy was 68%. Needs support with LCM conversions for unlike denominators.',
        flagTeacherAttention: false
      });
    } else if (p.type === 'STRUGGLING') {
      // Create foundation remediation plan with teacher attention flag
      await createRemediationPlan(schoolId, studentId, lessonId, competencyId, {
        conceptTitle: 'Foundations of Fraction Comparison & Parts of a Whole',
        triggerReason: 'Critical foundation gaps: Practice accuracy 31%. Frequent numerator/denominator inversion.',
        flagTeacherAttention: true
      });
    } else if (p.type === 'STRONG') {
      // Create challenge recommendation
      await sql`
        INSERT INTO student_recommendation (
          school_id, student_id, title, reason, action_type, target_id, priority
        ) VALUES (
          ${schoolId}, ${studentId},
          'Challenge: Fraction Word Problems & Puzzles',
          'You have shown strong mastery (92%)! Try high-order application challenges.',
          'CHALLENGE',
          ${lessonId},
          'MEDIUM'
        )
      `;
    }

    console.log(`✓ Configured Persona: ${p.displayName} (${p.type}) -> Expected: ${p.expectedState}`);
  }

  console.log('Seeding complete successfully!');
}

seedStudentLearningJourneySchool1()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('Seed Error:', err);
    process.exit(1);
  });
