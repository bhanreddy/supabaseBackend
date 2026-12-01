import type { Tally } from './repository.js';

// Same weight and denominator as the existing student attendance summary.
export function attendancePercentage({ records, present, half_day }: Pick<Tally, 'records' | 'present' | 'half_day'>): number | null {
  if (!records) return null;
  // Integer arithmetic matches PostgreSQL numeric rounding, including exact half ties.
  const denominator = BigInt(records) * 2n;
  const numerator = (2n * BigInt(present) + BigInt(half_day)) * 10_000n;
  return Number((numerator + denominator / 2n) / denominator) / 100;
}
