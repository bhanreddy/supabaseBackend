import type { DateRange } from './contracts.js';

export function completedPeriods(today: string, period: 'month' | 'quarter') {
  const date = new Date(today + 'T00:00:00Z');
  const step = period === 'month' ? 1 : 3;
  const month = Math.floor(date.getUTCMonth() / step) * step;
  const iso = (offset: number, day: number) =>
    new Date(Date.UTC(date.getUTCFullYear(), month + offset, day)).toISOString().slice(0, 10);
  return {
    previous: { from: iso(-2 * step, 1), to: iso(-step, 0) },
    current: { from: iso(-step, 1), to: iso(0, 0) },
  };
}


export function priorYearWindow(range: DateRange): DateRange {
  const shift = (date: string) => {
    const [year, month, day] = date.split('-').map(Number) as [number, number, number];
    const last = new Date(Date.UTC(year - 1, month, 0)).getUTCDate();
    return new Date(Date.UTC(year - 1, month - 1, Math.min(day, last))).toISOString().slice(0, 10);
  };
  return { from: shift(range.from), to: shift(range.to) };
}

export type RelativeDate = 'today' | 'tomorrow' | 'yesterday' | 'this_week' | 'last_week' | 'this_month' | 'last_month';

export function relativeDateRange(today: string, expression: RelativeDate): DateRange {
  const date = new Date(today + 'T00:00:00Z');
  const iso = (value: Date) => value.toISOString().slice(0, 10);
  const shift = (days: number) => iso(new Date(date.getTime() + days * 86_400_000));
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  switch (expression) {
    case 'today': return { from: today, to: today };
    case 'tomorrow': return { from: shift(1), to: shift(1) };
    case 'yesterday': {
      const yesterday = shift(-1);
      return { from: yesterday, to: yesterday };
    }
    case 'this_week': return { from: shift(-daysSinceMonday), to: today };
    case 'last_week': return { from: shift(-daysSinceMonday - 7), to: shift(-daysSinceMonday - 1) };
    case 'this_month': return { from: today.slice(0, 7) + '-01', to: today };
    case 'last_month': return completedPeriods(today, 'month').current;
  }
}
