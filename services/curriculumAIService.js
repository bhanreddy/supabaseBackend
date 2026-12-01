import sql from '../db.js';

/**
 * Curriculum AI Generation, Proposals & RAG Indexing Service
 * Implements Sections 43, 44, 45
 */
class CurriculumAIService {
  /**
   * Generate lesson plan draft proposal.
   * Per Section 43: AI response should initially create AI Draft, never Published Content.
   */
  static async generateLessonPlanProposal({ schoolId, lessonId, requirements }) {
    const numericSchoolId = schoolId ? Number(schoolId) : null;
    const {
      duration_minutes = 45,
      difficulty = 'medium',
      teaching_style = 'activity_based'
    } = requirements || {};

    // 1. Fetch lesson context
    const [lesson] = await sql`
      SELECT id, curriculum_id, curriculum_version_id, title, description 
      FROM public.curriculum_nodes 
      WHERE id = ${lessonId}
    `;

    if (!lesson) {
      const err = new Error('Lesson node not found');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    // 2. Mock / Gemini generation payload
    const generatedContent = {
      title: `${lesson.title} – Structured Discovery Plan`,
      duration_minutes,
      teaching_mode: teaching_style === 'activity_based' ? 'activity' : 'classroom',
      objectives: [],
      prerequisites: ['Basic contextual familiarity with topic'],
      materials: [],
      introduction: {
        title: 'Hook & Provocation',
        duration_minutes: 5,
        content: `Engage students in real-world scenario relating to ${lesson.title}.`
      },
      activities: [
        {
          name: 'Guided Investigation',
          duration_minutes: 20,
          description: `Small group collaborative inquiry on ${lesson.title}.`
        }
      ],
      explanation: [
        {
          concept: 'Core Principles',
          summary: `Direct pedagogical breakdown for ${lesson.title}.`
        }
      ],
      guided_practice: {
        duration_minutes: 10,
        activity: 'Paired problem-solving exercise'
      },
      independent_practice: {
        duration_minutes: 10,
        activity: 'Individual reflection & summary prompt'
      },
      assessment_strategy: 'Formative observation rubric and exit ticket',
      ai_metadata: {
        generated: true,
        model: 'gemini-1.5-pro',
        generated_at: new Date().toISOString()
      }
    };

    // 3. Insert proposal into ai_curriculum_proposals
    const [proposal] = await sql`
      INSERT INTO public.ai_curriculum_proposals (
        school_id, entity_type, entity_id, generated_content, model, status
      ) VALUES (
        ${numericSchoolId}, 'lesson_plan', ${lessonId},
        ${sql.json(generatedContent)}, 'gemini-1.5-pro', 'pending_review'
      )
      RETURNING *
    `;

    return {
      proposal_id: proposal.proposal_id,
      entity_type: proposal.entity_type,
      entity_id: proposal.entity_id,
      generated_content: proposal.generated_content,
      model: proposal.model,
      status: proposal.status,
      created_at: proposal.created_at
    };
  }

  /**
   * Accept proposal: converts proposed content into an active draft lesson plan.
   */
  static async acceptProposal({ schoolId, proposalId, userId }) {
    return sql.begin(async (tx) => {
      const [proposal] = await tx`
        SELECT * FROM public.ai_curriculum_proposals
        WHERE proposal_id = ${proposalId} AND status = 'pending_review'
        FOR UPDATE
      `;

      if (!proposal) {
        const err = new Error('Proposal not found or already processed');
        err.code = 'CURRICULUM_NOT_FOUND';
        err.statusCode = 404;
        throw err;
      }

      // Mark proposal accepted
      await tx`
        UPDATE public.ai_curriculum_proposals
        SET status = 'accepted',
            reviewed_by = ${userId || null},
            reviewed_at = now()
        WHERE proposal_id = ${proposalId}
      `;

      // Insert as draft lesson plan
      const content = proposal.generated_content;
      const [lesson] = await tx`
        SELECT curriculum_id, curriculum_version_id 
        FROM public.curriculum_nodes 
        WHERE id = ${proposal.entity_id}
      `;

      const [plan] = await tx`
        INSERT INTO public.curriculum_lesson_plans (
          school_id, curriculum_id, curriculum_version_id, lesson_id,
          title, duration_minutes, teaching_mode, objectives,
          prerequisites, materials, introduction, activities,
          explanation, guided_practice, independent_practice,
          assessment_strategy, ai_metadata, status, version, created_by
        ) VALUES (
          ${proposal.school_id}, ${lesson.curriculum_id}, ${lesson.curriculum_version_id}, ${proposal.entity_id},
          ${content.title}, ${content.duration_minutes || 45}, ${content.teaching_mode || 'classroom'},
          ${content.objectives || []}, ${content.prerequisites || []}, ${content.materials || []},
          ${content.introduction ? tx.json(content.introduction) : null},
          ${tx.json(content.activities || [])}, ${tx.json(content.explanation || [])},
          ${content.guided_practice ? tx.json(content.guided_practice) : null},
          ${content.independent_practice ? tx.json(content.independent_practice) : null},
          ${content.assessment_strategy || null},
          ${tx.json({ ...content.ai_metadata, reviewed_by: userId, reviewed_at: new Date().toISOString() })},
          'draft', 1, ${userId || null}
        )
        RETURNING *
      `;

      return {
        proposal_id: proposalId,
        status: 'accepted',
        lesson_plan: plan
      };
    });
  }

  /**
   * Reject proposal.
   */
  static async rejectProposal({ schoolId, proposalId, userId }) {
    const [updated] = await sql`
      UPDATE public.ai_curriculum_proposals
      SET status = 'rejected',
          reviewed_by = ${userId || null},
          reviewed_at = now()
      WHERE proposal_id = ${proposalId} AND status = 'pending_review'
      RETURNING *
    `;

    if (!updated) {
      const err = new Error('Proposal not found or already processed');
      err.code = 'CURRICULUM_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    return {
      proposal_id: proposalId,
      status: 'rejected'
    };
  }

  /**
   * RAG Indexing projection per Section 45.
   */
  static async getRAGProjections({ curriculumVersionId }) {
    const nodes = await sql`
      SELECT 
        n.id AS entity_id,
        n.type AS entity_type,
        n.curriculum_id,
        n.curriculum_version_id,
        n.title,
        COALESCE(n.description, n.title) AS searchable_text,
        'en' AS language,
        CASE WHEN n.status = 'published' THEN true ELSE false END AS published,
        n.updated_at
      FROM public.curriculum_nodes n
      WHERE n.curriculum_version_id = ${curriculumVersionId} AND n.deleted_at IS NULL
    `;

    return nodes.map(n => ({
      ...n,
      competency_ids: [],
      outcome_ids: []
    }));
  }
}

export default CurriculumAIService;
