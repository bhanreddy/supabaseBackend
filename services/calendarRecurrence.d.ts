export function expandRecurrenceOccurrences<T extends {
  start_date: string;
  end_date: string;
  recurrence_rule: unknown;
}>(event: T, from: string, to: string): T[];
