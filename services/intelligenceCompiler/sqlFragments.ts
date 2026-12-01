export const schoolDayBounds = `bounds AS (
      SELECT tz, $2::date::timestamp AT TIME ZONE tz AS starts,
             ($3::date + 1)::timestamp AT TIME ZONE tz AS ends
      FROM (
        SELECT COALESCE((
          SELECT tz.name FROM school_settings s
          JOIN pg_timezone_names tz ON tz.name = s.value
          WHERE s.school_id = $1 AND s.key = 'school_timezone' LIMIT 1
        ), 'Asia/Kolkata') AS tz
      ) school
    )`;

// Published overrides follow workingDayResolver: special working days take precedence,
// holidays require explicit attendance enablement, and a plain Sunday is closed.
export const attendanceWorkingDays = `working_days AS (
  SELECT dates.date
  FROM (SELECT $2::date + offset_day AS date
        FROM generate_series(0, $3::date - $2::date) AS offset_day) dates
  LEFT JOIN LATERAL (
    SELECT event_type, attendance_enabled
    FROM calendar_events event
    WHERE event.school_id = $1 AND event.status = 'PUBLISHED' AND event.deleted_at IS NULL
      AND dates.date BETWEEN event.start_date AND event.end_date
      AND (event.event_type IN ('SPECIAL_WORKING_DAY', 'HOLIDAY', 'VACATION') OR event.holiday_type IS NOT NULL)
    ORDER BY (event.event_type = 'SPECIAL_WORKING_DAY') DESC, event.priority DESC, event.created_at DESC, event.id
    LIMIT 1
  ) override ON true
  WHERE CASE WHEN override.event_type = 'SPECIAL_WORKING_DAY' THEN override.attendance_enabled IS DISTINCT FROM false
             WHEN override.event_type IS NOT NULL THEN override.attendance_enabled IS TRUE
             ELSE extract(isodow FROM dates.date) <> 7 END
)`;
