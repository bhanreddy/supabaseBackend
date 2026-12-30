import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { eventApplies } from '../attendanceCalendarModel.js';
import { firstAfternoonPeriodNumber } from '../attendancePeriods.js';
import { expandRecurrenceOccurrences } from '../calendarRecurrence.js';
import { resolveSchoolDay } from '../workingDayResolver.js';
import { ACTIVE_STUDENT_STATUS_ID } from '../../utils/studentStatus.js';
import { checksumOf } from './chapterFrameworkSchema.js';

const target = 'NX-M3-REGROUP';
const prerequisite = 'NX-M3-PV';

async function skillLink(tx,schoolId) {
  const skills=await tx`SELECT id,code FROM competencies WHERE school_id=${schoolId}
    AND code IN (${target},${prerequisite}) AND status='active' AND deleted_at IS NULL FOR SHARE`;
  const skillId=skills.find(s=>s.code===target)?.id;
  const prerequisiteId=skills.find(s=>s.code===prerequisite)?.id;
  if (!skillId || !prerequisiteId || skills.length!==2) return null;
  const links=await tx`SELECT competency_id FROM competency_prerequisites
    WHERE school_id=${schoolId} AND competency_id=${skillId} AND prerequisite_competency_id=${prerequisiteId}
      AND is_active AND dependency_type='HARD' FOR SHARE`;
  return links.length===1 ? {skillId,prerequisiteId} : null;
}

async function periodMap(tx,{schoolId,now,zone}) {
  const periods=await tx`SELECT sort_order, start_time::text AS starts,
      ${firstAfternoonPeriodNumber(tx,schoolId)} AS boundary
    FROM periods WHERE school_id=${schoolId} AND NOT COALESCE(is_break,false) ORDER BY sort_order FOR SHARE`;
  const boundary=periods.find(p=>p.sort_order===p.boundary);
  const sessions=new Map();
  for (const p of periods) {
    if (!p.starts || sessions.has(p.sort_order)) sessions.set(p.sort_order,null);
    else sessions.set(p.sort_order,boundary && p.sort_order>=boundary.sort_order ? 'afternoon':'morning');
  }
  const current=boundary && formatInTimeZone(now,zone,'HH:mm:ss')>=boundary.starts ? 'afternoon':'morning';
  return {sessions,current};
}

async function teachingDay(tx,{schoolId,context,zone},date) {
  const day=await resolveSchoolDay(schoolId,date,tx,{classSectionId:context.class_section_id,classId:context.class_id});
  if (!day.timetableEnabled || day.isHoliday || day.conflict || !day.attendanceAllowed) return null;
  // A trip may replace only one period or affect a single pupil.
  const rows=await tx`SELECT e.id,e.is_all_day,e.start_date::text,e.end_date::text,e.start_datetime,e.end_datetime,
      e.recurrence_rule,e.recurrence_parent_id,
      (SELECT jsonb_agg(jsonb_build_object('target_type',t.target_type,'target_id',t.target_id))
        FROM calendar_event_targets t WHERE t.school_id=e.school_id AND t.event_id=e.id) AS targets
    FROM calendar_events e WHERE e.school_id=${schoolId} AND e.deleted_at IS NULL
    AND e.status IN ('PUBLISHED','COMPLETED') AND e.start_date<=${date}
    AND (e.end_date>=${date} OR e.recurrence_rule IS NOT NULL)
    AND (e.event_type='TRIP' OR e.timetable_enabled=false OR e.event_type IN ('HOLIDAY','VACATION')) FOR SHARE`;
  const excluded=rows.flatMap(e=>e.recurrence_rule && !e.recurrence_parent_id
    ? expandRecurrenceOccurrences({...e,school_timezone:zone},date,date) : [e]);
  return {weekday:day.timetableDay,excluded};
}

async function absences(tx,scope,link,sessions,enrollmentId) {
  const {schoolId,user,staff,year,context,today,zone}=scope;
  const rows=await tx`SELECT d.id AS "deliveryId", d.school_date::text AS day,d.period_number AS period,
      t.day_of_week,t.start_time::text AS starts,t.end_time::text AS ends,
      a.id AS "attendanceId",a.morning_status,a.afternoon_status,e.id AS "enrollmentId",e.student_id,
      EXISTS(SELECT FROM class_vote_responses v WHERE v.delivery_id=d.id AND v.enrollment_id=e.id
        AND v.response IN ('A','B','C','D')) AS conflict,
      (SELECT jsonb_agg(x.snapshot ORDER BY x.page_code,x.activity_id) FROM textbook_delivery_activities x
        WHERE x.delivery_id=d.id AND ${link.skillId}=ANY(x.skill_ids)) AS activities
    FROM textbook_deliveries d JOIN textbook_period_grants g ON g.id=d.grant_id AND g.academic_year_id=${year.id}
    JOIN timetable_slots t ON t.id=g.slot_id AND t.school_id=d.school_id AND t.deleted_at IS NULL
      AND t.period_number=d.period_number AND t.class_section_id=d.class_section_id
      AND t.academic_year_id=g.academic_year_id AND t.subject_id=d.subject_id
    LEFT JOIN timetable_substitutions sub ON sub.school_id=d.school_id AND sub.timetable_slot_id=t.id
      AND sub.substitution_date=d.school_date AND sub.cancelled_at IS NULL
    JOIN student_enrollments e ON e.class_section_id=d.class_section_id AND e.school_id=d.school_id
      AND e.academic_year_id=g.academic_year_id AND e.start_date<=d.school_date
      AND (e.end_date IS NULL OR e.end_date>=d.school_date)
    JOIN daily_attendance a ON a.school_id=e.school_id AND a.student_enrollment_id=e.id
      AND a.attendance_date=d.school_date AND a.deleted_at IS NULL
    WHERE d.school_id=${schoolId} AND d.class_section_id=${context.class_section_id} AND d.subject_id=${context.subject_id}
      AND d.user_id=${user.internal_id} AND d.staff_id=${staff.id} AND COALESCE(sub.substitute_teacher_id,t.teacher_id)=d.staff_id
      AND d.school_date<=${today} AND (${enrollmentId}::uuid IS NULL OR e.id=${enrollmentId})
      AND (a.morning_status='absent' OR a.afternoon_status='absent')
    ORDER BY d.school_date,d.period_number FOR SHARE OF t`;
  const days=new Map(), result=[];
  for (const row of rows) {
    const {deliveryId,day,period,attendanceId,enrollmentId,conflict}=row;
    const session=sessions.get(period);
    if (!session || row[session+'_status']!=='absent') continue;
    const pages=row.activities?.filter(x=>x.skills.some(s=>s.competencyId===link.skillId && s.code===target &&
      s.prerequisites.includes(prerequisite))).map(x=>x.page.code);
    if (!pages?.length) continue;
    if (!days.has(day)) days.set(day,await teachingDay(tx,scope,day));
    const schedule=days.get(day);
    if (!schedule || schedule.weekday!==row.day_of_week) continue;
    const start=fromZonedTime(day+'T'+row.starts,zone), end=fromZonedTime(day+'T'+row.ends,zone);
    if (schedule.excluded.some(e=>eventApplies(e,context,row.student_id,null,['student']) &&
      (e.is_all_day || ((!e.start_datetime || new Date(e.start_datetime)<end) && (!e.end_datetime || new Date(e.end_datetime)>start))))) continue;
    result.push({deliveryId,enrollmentId,day,period,session,attendanceId,pages:[...new Set(pages)],conflict});
  }
  return result;
}

function returnEvidence(row,last,marks,today,current) {
  const later=(day,session)=>day>last.day || (day===last.day && last.session==='morning' && session==='afternoon');
  if (row.return_day) {
    const day=row.return_day, session=row.return_session;
    const value=marks.find(m=>m.day===day)?.[session];
    if (!later(day,session) || !(value==='present' || value==='late' || (!value && row.manual_return))) return {};
    return {returned:{day,session,manual:row.manual_return}};
  }
  for (const m of marks) {
    for (const session of ['morning','afternoon']) {
      if (m.day===today && current==='morning' && session==='afternoon') continue;
      if (later(m.day,session) && ['present','late'].includes(m[session])) return {returned:{day:m.day,session,manual:false}};
    }
  }
  return {canConfirmReturn:later(today,current) && !marks.find(m=>m.day===today)?.[current]};
}

const open=['checking','draft','approved','practised','review'];
const publicSource=({deliveryId,day,session,period,pages})=>({deliveryId,day,session,period,pages});

// Build the same view for a GET and for the live, locked validation of a command.
export async function rescueEvidence(tx,scope,enrollmentId=null) {
  const {schoolId,context,year,today,user,staff}=scope;
  const pupils=await tx`SELECT e.id AS "enrollmentId",e.student_id AS "studentId",e.roll_number AS "rollNumber",
      COALESCE(NULLIF(p.display_name,''),p.first_name) AS "displayName"
    FROM student_enrollments e JOIN students s ON s.id=e.student_id AND s.school_id=e.school_id
      JOIN persons p ON p.id=s.person_id
    WHERE e.school_id=${schoolId} AND e.academic_year_id=${year.id} AND e.class_section_id=${context.class_section_id}
      AND e.status='active' AND e.deleted_at IS NULL AND s.deleted_at IS NULL AND s.status_id=${ACTIVE_STUDENT_STATUS_ID}
      AND ${today}::date BETWEEN e.start_date AND COALESCE(e.end_date,'infinity'::date)
      AND (${enrollmentId}::uuid IS NULL OR e.id=${enrollmentId}) ORDER BY e.roll_number NULLS LAST,e.id`;
  const link=await skillLink(tx,schoolId);
  const {sessions,current}=await periodMap(tx,scope);
  const sources=link ? await absences(tx,scope,link,sessions,enrollmentId) : [];
  const cases=await tx`SELECT r.*,r.return_day::text AS day,
      (SELECT jsonb_agg(jsonb_build_object('deliveryId',s.delivery_id,'attendanceId',s.attendance_id,
        'day',d.school_date,'period',d.period_number,'session',s.session,'valid',s.valid) ORDER BY d.school_date,d.period_number)
        FROM textbook_lesson_rescue_sources s JOIN textbook_deliveries d ON d.id=s.delivery_id WHERE s.rescue_id=r.id) AS sources
    FROM textbook_lesson_rescues r WHERE r.school_id=${schoolId} AND r.academic_year_id=${year.id}
      AND r.student_id=ANY(${pupils.map(p=>p.studentId)}::uuid[]) ORDER BY r.created_at DESC`;
  const marks=await tx`SELECT attendance_date::text AS day,student_enrollment_id AS id,
      morning_status AS morning,afternoon_status AS afternoon FROM daily_attendance
    WHERE school_id=${schoolId} AND student_enrollment_id=ANY(${cases.filter(c=>c.state==='checking' || c.return_day).map(c=>c.enrollment_id)}::uuid[])
      AND deleted_at IS NULL AND attendance_date BETWEEN ${year.start_date} AND ${today} ORDER BY attendance_date`;
  const items=[],results=[];
  for (const {studentId,...pupil} of pupils) {
    const history=cases.filter(c=>c.student_id===studentId);
    const available=sources.filter(s=>s.enrollmentId===pupil.enrollmentId);
    for (const row of history) {
      if (row.user_id!==user.internal_id || row.staff_id!==staff.id || row.enrollment_id!==pupil.enrollmentId ||
          row.subject_id!==context.subject_id || row.class_section_id!==context.class_section_id) continue;
      if (['passed','recovered','support'].includes(row.state)) {
        results.push({...pupil,id:row.id,state:row.state,assessedAt:row.assessed_at,recheckedAt:row.rechecked_at});
      }
      if (!open.includes(row.state)) continue;
      const valid=row.sources.filter(s=>s.valid);
      const evidence=valid.map(s=>available.find(a=>a.deliveryId===s.deliveryId && a.session===s.session &&
        a.attendanceId===s.attendanceId && !a.conflict)).filter(Boolean);
      const changed=!link || row.skill_id!==link.skillId || row.prerequisite_id!==link.prerequisiteId ||
        !evidence.length || evidence.length!==valid.length;
      const status=changed ? {} : returnEvidence({...row,return_day:row.day},evidence.at(-1),
        marks.filter(m=>m.id===pupil.enrollmentId),today,current);
      const blocked=changed || (row.return_day && !status.returned);
      const item={...pupil,id:row.id,revision:row.revision,state:blocked ? 'review':row.state,
        reason:blocked ? row.reason || 'evidence_changed':row.reason,practice:row.practice,assessment:row.assessment,
        sources:(changed ? row.sources : evidence).map(publicSource),...status};
      item.token=checksumOf({id:row.id,link,evidence,returned:item.returned ?? null,
        fallback:item.canConfirmReturn ? [today,current]:null});
      items.push(item);
    }
    if (!link || history.some(r=>open.includes(r.state) && !r.rechecked_at)) continue;
    // One assessment also covers earlier periods of the same skill taught by a
    // substitute. Do not reveal that teacher's case or check the pupil again.
    const unused=available.filter(source=>!history.some(r=>
      r.sources.some(s=>s.deliveryId===source.deliveryId && s.valid) ||
      (['passed','recovered','support'].includes(r.state) && r.skill_id===link.skillId && r.day &&
        (source.day<r.day || (source.day===r.day && source.session==='morning' && r.return_session==='afternoon')))));
    for (const conflict of [true,false]) {
      const group=unused.filter(s=>s.conflict===conflict);
      if (group.length) items.push({...pupil,revision:0,state:conflict ? 'conflict':'candidate',
        sources:group.map(publicSource),token:checksumOf({link,group})});
    }
  }
  const finishedAt=r=>Date.parse(r.recheckedAt ?? r.assessedAt);
  results.sort((a,b)=>finishedAt(b)-finishedAt(a));
  return {items,results,sources,pupils,link,current,cases,warning:!link ? 'Check the active regrouping and place-value skill link.' :
    !sessions.size ? 'Check the school period timetable.' : null};
}
