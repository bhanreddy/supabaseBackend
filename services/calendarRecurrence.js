import { formatYMD } from './workingDayResolver.js';
import { schoolEventClock, schoolEventTimestamp } from './calendarTime.js';

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function expandRecurrenceOccurrences(masterEvent, windowStart, windowEnd) {
  let rule = masterEvent.recurrence_rule;
  if (typeof rule === 'string') {
    try {
      rule = JSON.parse(rule);
    } catch {
      rule = null;
    }
  }
  if (!rule || !rule.frequency) {
    return [masterEvent];
  }

  const occurrences = [];
  const freq = String(rule.frequency).toUpperCase();
  const interval = Math.max(1, parseInt(rule.interval || '1', 10));
  const until = rule.until ? formatYMD(rule.until) : null;
  const maxCount = rule.count ? parseInt(rule.count, 10) : 500;
  const exceptions = new Set(Array.isArray(rule.exceptions) ? rule.exceptions.map(formatYMD) : []);
  const daysOfWeek = Array.isArray(rule.days_of_week)
    ? rule.days_of_week.map((d) => String(d).toLowerCase().trim())
    : [];

  const masterStartStr = formatYMD(masterEvent.start_date);
  const masterEndStr = formatYMD(masterEvent.end_date || masterEvent.start_date);

  const masterStartObj = new Date(masterStartStr + 'T00:00:00Z');
  const masterEndObj = new Date(masterEndStr + 'T00:00:00Z');
  const durationDays = Math.max(0, Math.round((masterEndObj - masterStartObj) / (24 * 60 * 60 * 1000)));

  const winStart = formatYMD(windowStart);
  const winEnd = formatYMD(windowEnd);

  let cur = new Date(masterStartStr + 'T00:00:00Z');
  let count = 0;
  const maxIterations = 1000;
  let iteration = 0;

  while (iteration++ < maxIterations && count < maxCount) {
    const curYMD = formatYMD(cur);
    if (until && curYMD > until) break;
    if (curYMD > winEnd) break;

    const dayName = WEEKDAYS[cur.getUTCDay()];
    let matchesRule = false;

    if (freq === 'DAILY') {
      matchesRule = true;
    } else if (freq === 'WEEKLY') {
      if (daysOfWeek.length > 0) {
        matchesRule = daysOfWeek.includes(dayName);
      } else {
        matchesRule = true;
      }
    } else if (freq === 'MONTHLY') {
      if (Array.isArray(rule.by_month_day) && rule.by_month_day.length > 0) {
        matchesRule = rule.by_month_day.includes(cur.getUTCDate());
      } else if (rule.by_set_pos != null && daysOfWeek.length > 0) {
        const pos = parseInt(rule.by_set_pos, 10);
        if (daysOfWeek.includes(dayName)) {
          const weekNum = Math.ceil(cur.getUTCDate() / 7);
          matchesRule = weekNum === pos;
        }
      } else {
        matchesRule = cur.getUTCDate() === masterStartObj.getUTCDate();
      }
    } else if (freq === 'YEARLY') {
      matchesRule = cur.getUTCMonth() === masterStartObj.getUTCMonth() &&
                    cur.getUTCDate() === masterStartObj.getUTCDate();
    }

    if (matchesRule) {
      count++;
      if (formatYMD(new Date(cur.getTime() + durationDays * 86400000)) >= winStart && curYMD <= winEnd && !exceptions.has(curYMD)) {
        const curEndObj = new Date(cur.getTime() + durationDays * 24 * 60 * 60 * 1000);
        const curEndYMD = formatYMD(curEndObj);

        const startTimePart = masterEvent.start_datetime ? new Date(masterEvent.start_datetime).toISOString().split('T')[1] : '00:00:00.000Z';
        const endTimePart = masterEvent.end_datetime ? new Date(masterEvent.end_datetime).toISOString().split('T')[1] : '23:59:59.000Z';

        occurrences.push({
          ...masterEvent,
          id: curYMD === masterStartStr ? masterEvent.id : `${masterEvent.id}_${curYMD}`,
          master_event_id: masterEvent.id,
          is_recurring_instance: true,
          start_date: curYMD,
          end_date: curEndYMD,
          start_datetime: masterEvent.school_timezone && masterEvent.start_datetime ? schoolEventTimestamp(curYMD, schoolEventClock(masterEvent.start_datetime, masterEvent.school_timezone), masterEvent.school_timezone) : `${curYMD}T${startTimePart}`,
          end_datetime: masterEvent.school_timezone && masterEvent.end_datetime ? schoolEventTimestamp(curEndYMD, schoolEventClock(masterEvent.end_datetime, masterEvent.school_timezone), masterEvent.school_timezone) : `${curEndYMD}T${endTimePart}`,
        });
      }
    }

    // Increment current date
    if (freq === 'DAILY') {
      cur.setUTCDate(cur.getUTCDate() + interval);
    } else if (freq === 'WEEKLY') {
      if (daysOfWeek.length > 0) {
        cur.setUTCDate(cur.getUTCDate() + 1);
        if (interval > 1 && cur.getUTCDay() === 0) {
          cur.setUTCDate(cur.getUTCDate() + 7 * (interval - 1));
        }
      } else {
        cur.setUTCDate(cur.getUTCDate() + 7 * interval);
      }
    } else if (freq === 'MONTHLY') {
      if (rule.by_set_pos != null && daysOfWeek.length > 0) {
        cur.setUTCDate(cur.getUTCDate() + 1);
      } else {
        cur.setUTCMonth(cur.getUTCMonth() + interval);
      }
    } else if (freq === 'YEARLY') {
      cur.setUTCFullYear(cur.getUTCFullYear() + interval);
    } else {
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
  }

  return occurrences;
}
