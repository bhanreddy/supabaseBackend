/**
 * sort_order of the first teaching period after lunch.
 * Slots store period_number = periods.sort_order, so matching by period_number
 * is more reliable than comparing slot start_time to lunch end (slot times can
 * drift, and a default 13:00 cutoff misses Period 6 when lunch ends at 12:45).
 */
export function firstAfternoonPeriodNumber(sql, schoolId) {
  return sql`
    (
      SELECT p.sort_order
      FROM periods p
      WHERE p.school_id = ${schoolId}
        AND COALESCE(p.is_break, false) = false
        AND p.sort_order > COALESCE(
          -- Prefer an explicitly-named lunch period
          (SELECT sort_order FROM periods
            WHERE school_id = ${schoolId} AND name ILIKE '%lunch%'
            ORDER BY sort_order DESC LIMIT 1),
          -- else the longest break (midday break, whatever it's named)
          (SELECT sort_order FROM periods
            WHERE school_id = ${schoolId} AND is_break = true
            ORDER BY (end_time - start_time) DESC, start_time LIMIT 1),
          -- else treat periods starting at/after 13:00 as afternoon
          (SELECT MIN(sort_order) - 1 FROM periods
            WHERE school_id = ${schoolId}
              AND COALESCE(is_break, false) = false
              AND start_time >= TIME '13:00')
        )
      ORDER BY p.sort_order
      LIMIT 1
    )
  `;
}
