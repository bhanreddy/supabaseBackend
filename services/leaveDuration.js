/** One half-day portion per request; all other dates are full leave days. */
export function leaveDate(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
}

export function isHalfDayOnDate(leave, date) {
  if (!(leave.halfDay ?? leave.half_day)) return false;
  const halfDate = leave.halfDayDate || leave.half_day_date || leave.startDate || leave.start_date;
  return leaveDate(halfDate) === leaveDate(date);
}

export function leaveWeightOnDate(leave, date) {
  const day = leaveDate(date);
  if (day < leaveDate(leave.startDate || leave.start_date) || day > leaveDate(leave.endDate || leave.end_date)) return 0;
  return isHalfDayOnDate(leave, day) ? 0.5 : 1;
}

export function leaveTotalDays(leave) {
  const start = leaveDate(leave.start_date || leave.startDate);
  const end = leaveDate(leave.end_date || leave.endDate);
  return (Date.parse(end) - Date.parse(start)) / 86400000 + 1 - ((leave.half_day ?? leave.halfDay) ? 0.5 : 0);
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function validateLeaveDuration(input, { allowMixedDays = false, previous } = {}) {
  const { start_date, end_date } = input;
  if (!validDate(start_date) || !validDate(end_date)) return { error: 'Choose valid start and end dates (YYYY-MM-DD).' };
  if (end_date < start_date) return { error: 'End date must be on or after the start date.' };
  if (input.half_day != null && ![true, false, 'true', 'false'].includes(input.half_day)) return { error: 'half_day must be true or false.' };
  const half_day = input.half_day === true || input.half_day === 'true';
  if (!half_day) return { value: { start_date, end_date, half_day: false, half_day_date: null, half_day_period: null } };
  const sameDay = start_date === end_date;
  if (!sameDay && !allowMixedDays) return { error: 'Half-day leave must start and end on the same date' };
  const previousDate = previous?.half_day_date ? leaveDate(previous.half_day_date) : null;
  const half_day_date = input.half_day_date === undefined
    ? (sameDay && (!previousDate || leaveDate(previous.start_date) === leaveDate(previous.end_date)) ? start_date : previousDate)
    : (input.half_day_date ?? (sameDay ? start_date : null));
  if (!validDate(half_day_date) || half_day_date < start_date || half_day_date > end_date) {
    return { error: 'Choose the half-day date within your leave dates.' };
  }
  const period = input.half_day_period === undefined ? previous?.half_day_period : input.half_day_period;
  if (sameDay && input.half_day_date == null && input.half_day_period == null && (period == null || period === 'unspecified')) {
    return { value: { start_date, end_date, half_day: true, half_day_date, half_day_period: 'unspecified' } };
  }
  if (!['morning', 'afternoon'].includes(period)) return { error: 'Choose morning or afternoon for your half-day leave.' };
  return { value: { start_date, end_date, half_day: true, half_day_date, half_day_period: period } };
}
