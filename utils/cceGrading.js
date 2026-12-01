const CCE_GRADE_BANDS = [
  { minimum: 91, grade: 'A1', gpa: 10 },
  { minimum: 81, grade: 'A2', gpa: 9 },
  { minimum: 71, grade: 'B1', gpa: 8 },
  { minimum: 61, grade: 'B2', gpa: 7 },
  { minimum: 51, grade: 'C1', gpa: 6 },
  { minimum: 41, grade: 'C2', gpa: 5 },
  { minimum: 35, grade: 'D1', gpa: 4 },
  { minimum: 0, grade: 'D2', gpa: 3 },
];

export function gradeForCcePercentage(percentage) {
  if (percentage == null) return null;
  return CCE_GRADE_BANDS.find((band) => percentage >= band.minimum) ?? CCE_GRADE_BANDS.at(-1);
}
