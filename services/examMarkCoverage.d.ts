export function readExamMarkCoverage(
  db: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>,
  schoolId: number,
  examId: string,
): Promise<unknown[]>;
