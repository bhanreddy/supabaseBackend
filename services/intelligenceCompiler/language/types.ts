import type { CalendarPeriod, Intent, Locale } from '../contracts.js';
import type { RelativeDate } from '../periods.js';

export type Command = Intent | 'incomplete_registers' | 'fees_above' | 'fees_by_ledger_method' | 'parent_by_name' | 'parent_this_term' | 'parent_last_term' | 'monthly_admission_growth' | 'quarterly_admission_growth' | 'follow_last_year' | 'follow_absent_list' | 'follow_class' | 'follow_date' | 'follow_compare' | 'follow_compare_date';
export type LanguagePack = {
  locale: Locale;
  dates: Record<string, RelativeDate>;
  rangeSeparator: string;
  periods: Record<string, CalendarPeriod>;
  scopeWords: readonly string[];
  sectionWords: readonly string[];
  aliases: Readonly<Record<string, string>>;
  rules: Readonly<Partial<Record<Command, readonly string[]>>>;
  examples: readonly string[];
};
