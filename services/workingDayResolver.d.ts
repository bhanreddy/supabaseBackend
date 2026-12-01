export function resolveSchoolDay(schoolId: number | string, rawDate: string | Date,
  dbClient?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>,
  context?: { classSectionId?: string; classId?: string }):
  Promise<{ timetableEnabled: boolean; timetableDay: string; reason: string | null }>;
export function resolveSchoolDays(schoolId: number | string, from: string, to: string,
  dbClient?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>,
  context?: { classSectionId?: string; classId?: string }):
  Promise<{ date: string; timetableEnabled: boolean; timetableDay: string; reason: string | null }[]>;
