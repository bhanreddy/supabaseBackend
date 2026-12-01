import { z } from 'zod';
import { LANGUAGE_SECTION_TYPES } from './languageSections.js';

export const sectionSchema = z.object({
  subject: z.string().min(1).max(100), chapters: z.array(z.string().max(200)).max(100),
  question_type: z.enum(['MCQ','VSA','SA','LA']), count: z.number().int().min(1).max(50),
  section_type: z.enum(LANGUAGE_SECTION_TYPES).optional(),
  paper_part: z.enum(['A', 'B']).optional(),
  marks_per_question: z.number().positive().max(100), source_marks_per_question: z.number().positive().max(100).optional(),
  choice: z.object({ type: z.enum(['internal', 'external']), count: z.number().int().min(1).max(49) }).strict().optional(),
  bloom_target: z.enum(['KNOWLEDGE','UNDERSTANDING','APPLICATION','ANALYSIS','EVALUATION','CREATION']),
  difficulty: z.enum(['EASY','MEDIUM','HARD']), topic: z.string().nullable().optional(),
}).strict();
