import { normalizeAssessmentSubjects, selectScoringSubjects, subjectContribution, subjectPercentage, summarizeStudentMarks } from '../services/marksTotalsService.js';
import { gradeForCcePercentage } from './cceGrading.js';

const summaryColumns = [
  { key: 'marks', sub: 'Total Marks', width: 15 },
  { key: 'percentage', sub: 'Total Percentage', width: 19, format: '0.00"%"' },
  { key: 'gpa', sub: 'Total GPA', width: 12, format: '0.00' },
  { key: 'verdict', sub: 'Pass/Fail Verdict', width: 19 },
  { key: 'section_rank', sub: 'Class Rank', width: 12 },
  { key: 'complete_rank', sub: 'Complete Class Rank', width: 21 },
  { key: 'progress', sub: 'Progress', width: 14, format: '"+"0.00;-0.00;0' },
];

/** Shared Special Exam columns and values for the Excel and PDF exports. */
export function buildSpecialMarksRegister(papers, students) {
  const paperColumnGroups = papers.map((paper) => [
    { top: paper.subject_name, sub: `Marks /${Number(paper.max_marks || 0)}`, width: 12 },
    { top: paper.subject_name, sub: 'GPA', width: 8 },
  ]);
  const rows = students.map((student) => {
    const subjects = normalizeAssessmentSubjects(papers, student.subjects || []);
    const byPaper = new Map(subjects.map((subject) => [String(subject.exam_subject_id), subject]));
    const totals = summarizeStudentMarks({ papers, subjects });
    const points = new Map();
    const paperCells = papers.map((paper) => {
      const id = String(paper.exam_subject_id);
      const subject = byPaper.get(id);
      const contribution = subjectContribution(subject);
      const gpa = contribution.counted
        ? gradeForCcePercentage(subjectPercentage(contribution.obtained, contribution.maximum)).gpa : null;
      points.set(id, gpa);
      const marks = subject?.mark_id ? subject.is_absent ? 'AB' : subject.marks_obtained : null;
      return [marks ?? '', gpa ?? ''];
    });
    let gpa = '';
    if (totals.is_complete) {
      const scored = selectScoringSubjects(papers, subjects).subjects;
      const sum = scored.reduce((total, subject) => total + points.get(String(subject.exam_subject_id)), 0);
      gpa = Math.round(sum * 100 / scored.length) / 100;
    }
    const previous = student.previous_special_total;
    const progress = totals.is_complete && Number.isFinite(previous)
      ? (Math.round(totals.total_obtained * 100) - Math.round(previous * 100)) / 100
      : '—';
    return {
      examMaximum: totals.exam_total_max,
      paperCells,
      summaryCells: [totals.total_obtained ?? '', totals.percentage ?? '', gpa, student.result_status || '',
        student.rank ?? '', student.complete_class_rank ?? '', progress],
    };
  });
  return { paperColumnGroups, summaryColumns, rows };
}
