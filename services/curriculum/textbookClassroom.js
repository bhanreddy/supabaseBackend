import { followUp, decide, namedWeek, weekEnabled } from './weekCheck.js';
import { pilotGrade, pilotReport, allowCardQa } from './classPilot.js';
import { fromZonedTime } from 'date-fns-tz';
import { academicScope, denied, matchesOffering, schoolDate } from '../academicScope.js';
import { calendarTimezone } from '../calendarTime.js';
import { resolveSchoolDay } from '../workingDayResolver.js';
import { ACTIVE_STUDENT_STATUS_ID } from '../../utils/studentStatus.js';
import { authoringError as fail } from './authoringReceipt.js';
import { checksumOf } from './chapterFrameworkSchema.js';
import { replayVote, saveVote, voteKit, votesEnabled } from './classVote.js';
import { listRescues, updateRescue, rescueAccess } from './lessonRescue.js';
import { verifiedPage } from './pageLookup.js';

const stale = () => fail(409,'CLASSROOM_CHANGED','The release, assignment or period changed. Review this lesson.');
const conflict = () => fail(409,'DELIVERY_CONFLICT','A different confirmation already exists for this period or event.');
const dayMs = 86400000;
const tomorrow = date => new Date(Date.parse(date) + dayMs).toISOString().slice(0,10);
const canTeach = ({manager, staff, user}) => !manager && staff && user.internal_id &&
  user.roles.some(role => ['teacher','staff'].includes(role)) &&
  user.permissions?.some(p => ['academic_planner.progress','academics.manage'].includes(p));

async function scopeFor(tx, user, selection, now) {
  const schoolId = Number(user.schoolId);
  const scope = await academicScope(tx,schoolId,user,{management:true,instant:now});
  const context = scope.rows.find(r => r.class_section_id === selection.class_section_id && r.subject_id === selection.subject_id);
  if (!context) throw denied();
  const zone = await calendarTimezone(tx,schoolId);
  await tx`SELECT set_config('TimeZone',${zone},true)`;
  return {...scope,context,schoolId,user,zone,now};
}

// Only the sealed manifest can attribute a printed page to a book and chapter.
async function availableUnits(tx, {schoolId,year,context}) {
  const releases = await tx`SELECT a.id, a.revision, a.curriculum_version_id,
      LEAST(a.effective_until, y.end_date)::text AS last_day, m.manifest,m.checksum
    FROM school_curriculum_assignments a JOIN academic_years y ON y.id=a.academic_year_id AND y.school_id=a.school_id
    JOIN curriculum_versions v ON v.id=a.curriculum_version_id AND v.status IN ('PUBLISHED','SUPERSEDED')
    JOIN curriculum_release_manifests m ON m.curriculum_version_id=v.id
    WHERE a.school_id=${schoolId} AND a.academic_year_id=${year.id} AND a.status='ACTIVE'
      AND a.effective_from<=CURRENT_DATE AND (a.effective_until IS NULL OR a.effective_until>=CURRENT_DATE)
    ORDER BY a.id FOR SHARE OF a`;
  const units = new Map(), codes = new Set();
  for (const release of releases) {
    if (checksumOf(release.manifest)!==release.checksum) throw fail(503,'RELEASE_CHECKSUM_INVALID','Invalid release.');
    for (const entry of release.manifest.books || []) {
      if (!entry.page_chapters || !matchesOffering(context,entry.offering)) continue;
      const chapters = await tx`SELECT ch.id,u.id AS unit_id,u.title,b.title AS book_title,b.edition
        FROM curriculum_books b JOIN curriculum_master_units u ON u.offering_id=b.offering_id
        JOIN curriculum_master_chapters ch ON ch.unit_id=u.id
        WHERE b.id=${entry.book_id} AND b.curriculum_version_id=${release.curriculum_version_id}
        AND ch.id=ANY(${Object.values(entry.page_chapters)}::uuid[])`;
      const byId = new Map(chapters.map(row => [row.id,row]));
      for (const [code,chapter] of Object.entries(entry.page_chapters)) {
        if (codes.has(code)) throw fail(409,'AMBIGUOUS_PAGE','Assigned textbooks have duplicate codes.');
        codes.add(code);
        const row = byId.get(chapter);
        if (!row) throw stale();
        const key = entry.book_id + ':' + row.unit_id;
        if (!units.has(key)) units.set(key,{
          candidate:{entry,curriculum_version_id:release.curriculum_version_id},
          summary:{unitId:row.unit_id,title:row.title,bookId:entry.book_id,bookTitle:row.book_title,
            edition:row.edition,versionId:release.curriculum_version_id,codes:[]},
          assignment:release.id, revision:release.revision,lastDay:release.last_day
        });
        units.get(key).summary.codes.push(code);
      }
    }
  }
  return [...units.values()];
}

async function loadContent(tx, scope, unitId, bookId) {
  const unit = (await availableUnits(tx,scope)).find(u => u.summary.unitId===unitId && u.summary.bookId===bookId);
  if (!unit) throw fail(404,'UNIT_UNAVAILABLE','This unit is no longer assigned.');
  const cache = new Map(), pages = [];
  for (const code of unit.summary.codes) {
    pages.push(await verifiedPage(tx,scope.schoolId,scope.year.id,unit.candidate,code,cache));
  }
  const order = cache.get('links').pages.map(page => page.code);
  pages.sort((a,b) => order.indexOf(a.page.code)-order.indexOf(b.page.code));
  const content = {unit:unit.summary,pages,assignmentId:unit.assignment,assignmentRevision:unit.revision};
  return {content,digest:checksumOf(content),lastDay:unit.lastDay};
}

async function scheduled(tx, scope, date) {
  if (!canTeach(scope)) return [];
  const {context,schoolId,staff,year,zone} = scope;
  const day = await resolveSchoolDay(schoolId,date,tx,{classSectionId:context.class_section_id,classId:context.class_id});
  if (!day.timetableEnabled || day.isHoliday || day.conflict) return [];
  const rows = await tx`SELECT t.id,t.period_number,t.start_time::text AS start,t.end_time::text AS finish
    FROM timetable_slots t LEFT JOIN timetable_substitutions s ON s.school_id=t.school_id
      AND s.timetable_slot_id=t.id AND s.substitution_date=${date} AND s.cancelled_at IS NULL
    WHERE t.school_id=${schoolId} AND t.academic_year_id=${year.id} AND t.class_section_id=${context.class_section_id}
      AND t.subject_id=${context.subject_id} AND t.deleted_at IS NULL AND t.day_of_week=${day.timetableDay}
      AND COALESCE(s.substitute_teacher_id,t.teacher_id)=${staff.id} ORDER BY t.period_number FOR SHARE OF t`;
  return rows.map(row => ({slotId:row.id,period:row.period_number,
    startsAt:fromZonedTime(date+'T'+row.start,zone).toISOString(),
    endsAt:fromZonedTime(date+'T'+row.finish,zone).toISOString()}));
}

function canViewRoster({user,manager,staff}) {
  return !!(!manager && staff && user.permissions?.includes('students.view'));
}

async function roster(tx, scope) {
  if (!canViewRoster(scope)) return null;
  const {schoolId,context,today} = scope;
  return tx`SELECT e.id AS "enrollmentId",e.roll_number AS "rollNumber",
      COALESCE(NULLIF(p.display_name,''),p.first_name) AS "displayName"
    FROM student_enrollments e JOIN students s ON s.id=e.student_id AND s.school_id=e.school_id
    JOIN persons p ON p.id=s.person_id
    WHERE e.school_id=${schoolId} AND e.academic_year_id=${scope.year.id} AND e.class_section_id=${context.class_section_id} AND e.status='active'
      AND ${today}::date BETWEEN e.start_date AND COALESCE(e.end_date,'infinity'::date)
      AND e.deleted_at IS NULL AND s.deleted_at IS NULL AND s.status_id=${ACTIVE_STUDENT_STATUS_ID}
    ORDER BY e.roll_number NULLS LAST,e.id`;
}

async function download(tx, scope, selection) {
  const {schoolId,context,year,staff,user,now,zone,today,manager} = scope;
  const {content,digest,lastDay} = await loadContent(tx,scope,selection.unitId,selection.book_id);
  const {unit} = content;
  const expiresAt = new Date(Math.min(+now + 7*dayMs, +fromZonedTime(tomorrow(lastDay)+'T00:00:00',zone)));
  const dayExpiresAt = fromZonedTime(tomorrow(today)+'T00:00:00',zone);
  const periods = [];
  for (const slot of await scheduled(tx,scope,today)) {
    const slotDigest = checksumOf({slot,zone,staff:staff.id,context});
    const [grant] = await tx`INSERT INTO textbook_period_grants(school_id,user_id,staff_id,academic_year_id,
      class_section_id,subject_id,school_date,slot_id,period_number,book_id,unit_id,curriculum_version_id,
      content_digest,slot_digest,issued_at,confirm_until,sync_until)
      VALUES (${schoolId},${user.internal_id},${staff.id},${year.id},${context.class_section_id},${context.subject_id},
        ${today},${slot.slotId},${slot.period},${unit.bookId},${unit.unitId},${unit.versionId},
        ${digest},${slotDigest},${now.toISOString()},${dayExpiresAt.toISOString()},${expiresAt.toISOString()})
      ON CONFLICT(school_id,user_id,school_date,slot_id,slot_digest,content_digest)
      DO UPDATE SET sync_until=GREATEST(textbook_period_grants.sync_until,EXCLUDED.sync_until) RETURNING id`;
    periods.push({...slot,grantId:grant.id});
  }
  const pack = {schemaVersion:1,context,content,digest,schoolDate:today,timezone:zone,
    downloadedAt:now.toISOString(),expiresAt:expiresAt.toISOString(),dayExpiresAt:dayExpiresAt.toISOString(),
    periods,roster:await roster(tx,scope),preview:manager};
  if (votesEnabled() && pack.roster?.length && periods.length) {
    if (pilotGrade(scope)) pack.pilot=true;
    pack.vote=voteKit(content.pages.flatMap(page=>page.activities.map(activity=>({...page,activity}))));
  }
  return {...pack,checksum:checksumOf(pack)};
}

function receipt(row) {
  return {deliveryId:row.id,eventId:row.event_id,confirmedAt:row.confirmed_at,synchronizedAt:row.synchronized_at};
}

async function confirm(tx, user, body, now) {
  const schoolId = Number(user.schoolId);
  const [grant] = await tx`SELECT *,school_date::text AS day FROM textbook_period_grants
    WHERE id=${body.grantId} AND user_id=${user.internal_id || null} AND school_id=${schoolId} FOR UPDATE`;
  if (!grant) throw denied();
  const scope = await scopeFor(tx,user,grant,now);
  if (!canTeach(scope) || scope.staff.id!==grant.staff_id || scope.year.id!==grant.academic_year_id) throw denied();
  const hash = checksumOf(body);
  const [existing] = await tx`SELECT * FROM textbook_deliveries
    WHERE school_id=${schoolId} AND user_id=${user.internal_id} AND event_id=${body.eventId}`;
  if (existing) {
    if (existing.request_digest!==hash) throw conflict();
    return receipt(existing);
  }
  const instant = new Date(body.confirmedAt);
  // A device clock slightly ahead of the server must retry with its original event.
  if (instant>now && instant-now<=60000) throw fail(503,'RETRY_CLASSROOM','Retry with the same request.');
  if (instant<new Date(grant.issued_at) || instant>now || instant>=new Date(grant.confirm_until) ||
      now>=new Date(grant.sync_until) || await schoolDate(tx,schoolId,instant)!==grant.day) throw stale();
  const slot = (await scheduled(tx,scope,grant.day)).find(s => s.slotId===grant.slot_id);
  if (!slot || instant < new Date(slot.startsAt) ||
      checksumOf({slot,zone:scope.zone,staff:scope.staff.id,context:scope.context})!==grant.slot_digest) throw stale();
  const {content,digest} = await loadContent(tx,scope,grant.unit_id,grant.book_id);
  if (digest!==grant.content_digest || body.digest!==digest) throw stale();
  const selections = body.activities.map(ref => {
    const page = content.pages.find(p => p.page.code===ref.code);
    const activity = page?.activities.find(a => a.id===ref.activityId);
    if (!activity) throw stale();
    const skills = page.skills.filter(s => activity.skillCodes.includes(s.code));
    return {page:page.page,book:page.book,lesson:page.lesson,activity,skills};
  });
  const [saved] = await tx`INSERT INTO textbook_deliveries(grant_id,school_id,user_id,staff_id,class_section_id,
      subject_id,school_date,period_number,event_id,request_digest,confirmed_at)
    VALUES (${grant.id},${schoolId},${user.internal_id},${grant.staff_id},${grant.class_section_id},
      ${grant.subject_id},${grant.day},${grant.period_number},${body.eventId},${hash},${body.confirmedAt})
    ON CONFLICT DO NOTHING RETURNING *`;
  if (!saved) throw conflict();
  for (const item of selections) {
    await tx`INSERT INTO textbook_delivery_activities(delivery_id,page_code,page_id,lesson_id,activity_id,
        activity_revision,skill_ids,snapshot)
      VALUES (${saved.id},${item.page.code},${item.page.id},${item.lesson.id},${item.activity.id},
        ${item.activity.revision},${item.skills.map(s => s.competencyId)}::uuid[],${tx.json(item)})`;
  }
  return receipt(saved);
}

async function history(tx, {context,schoolId,manager,user}, offset) {
  const rows = await tx`SELECT d.id AS "deliveryId",d.event_id AS "eventId",d.school_date::text AS "schoolDate",
      d.period_number AS period,d.confirmed_at AS "confirmedAt",d.synchronized_at AS "synchronizedAt",
      (SELECT jsonb_agg(a.snapshot ORDER BY a.page_code,a.activity_id)
       FROM textbook_delivery_activities a WHERE a.delivery_id=d.id) AS activities
    FROM textbook_deliveries d WHERE d.school_id=${schoolId} AND d.class_section_id=${context.class_section_id}
      AND d.subject_id=${context.subject_id} AND (${manager} OR d.user_id=${user.internal_id || null})
    ORDER BY d.school_date DESC,d.period_number DESC LIMIT 26 OFFSET ${offset}`;
  return {items:rows.slice(0,25),nextOffset:rows.length>25 ? offset+25 : null,votesEnabled:votesEnabled()};
}

async function classVote(tx,user,input,now,write) {
  const schoolId=Number(user.schoolId);
  const [delivery]=write
    ? await tx`SELECT d.*,d.school_date::text AS day,g.academic_year_id,g.sync_until,g.confirm_until
        FROM textbook_deliveries d JOIN textbook_period_grants g ON g.id=d.grant_id
        WHERE d.school_id=${schoolId} AND d.user_id=${user.internal_id || null}
          AND d.event_id=${input.deliveryEventId} FOR UPDATE OF d`
    : await tx`SELECT d.*,d.school_date::text AS day,g.academic_year_id,g.sync_until
        FROM textbook_deliveries d JOIN textbook_period_grants g ON g.id=d.grant_id
        WHERE d.school_id=${schoolId} AND d.id=${input.deliveryId}`;
  if (!delivery) throw denied();
  const scope=await scopeFor(tx,user,delivery,now);
  if (scope.year.id!==delivery.academic_year_id) throw denied();
  if (scope.manager) {
    if (write || input.detail) throw denied();
  } else if (!canTeach(scope) || !canViewRoster(scope) || delivery.staff_id!==scope.staff.id ||
      delivery.user_id!==user.internal_id) throw denied();
  const pupils=write || input.detail ? await roster(tx,{...scope,today:delivery.day}) : null;
  if (!write) {
    const replay=await replayVote(tx,scope,delivery,pupils);
    if (weekEnabled() && replay.detail && replay.review?.summary.pilot) {
      replay.detail.week=await namedWeek(tx,scope,delivery.id,replay.review.revision,await roster(tx,scope));
    }
    return replay;
  }
  const rows=await tx`SELECT snapshot FROM textbook_delivery_activities WHERE delivery_id=${delivery.id}`;
  return saveVote(tx,scope,delivery,voteKit(rows.map(r=>r.snapshot)),pupils,input);
}

export function createClassroomService(sql, clock = () => new Date()) {
  async function rescue(user,input,write=false) {
    return sql.begin(async tx=>{
      if (!write) await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
      const scope=await scopeFor(tx,user,input,clock());
      if (!canTeach(scope) || !canViewRoster(scope) || !rescueAccess(scope)) throw denied();
      return write ? updateRescue(tx,scope,input) : listRescues(tx,scope);
    }).catch(error=>{
      if (['40001','40P01','23505'].includes(error.code)) throw fail(409,'RESCUE_CHANGED','Refresh the follow-up list.');
      throw error;
    });
  }
  async function run(user, action) {
    return sql.begin(async tx => {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
      return action(tx,clock());
    }).catch(error => {
      if (error.code === '40001') throw fail(503,'RETRY_CLASSROOM','Retry with the same request.');
      throw error;
    });
  }
  const week=(user,body)=>run(user,async (tx,now)=>{
    const scope=await scopeFor(tx,user,body,now);
    if (!canTeach(scope) || !canViewRoster(scope) || !pilotGrade(scope)) throw denied();
    return followUp(tx,scope,body,roster,scheduled);
  });
  return {
    openWeek:week,reviewWeek:week,
    decidePilot:(user,body)=>run(user,async (tx,now)=>{
      const scope=await scopeFor(tx,user,body,now);
      if (!scope.manager || !scope.user.roles.includes('principal')) throw denied();
      return decide(tx,scope,await pilotReport(tx,scope),body);
    }),
    pilot: (user,selection) => run(user,async (tx,now)=>{
      const scope=await scopeFor(tx,user,selection,now);
      if (!scope.manager && (!canTeach(scope) || !canViewRoster(scope))) throw denied();
      return pilotReport(tx,scope);
    }),
    rescues: (user,selection) => rescue(user,selection),
    rescueAction: (user,body) => rescue(user,body,true),
    list: (user,selection) => run(user,async (tx,now) => {
      const scope = await scopeFor(tx,user,selection,now);
      const units = (await availableUnits(tx,scope)).map(u => ({
        ...u.summary, assignmentId:u.assignment, assignmentRevision:u.revision
      }));
      const pilotEnabled=!!(votesEnabled() && pilotGrade(scope) &&
        (scope.manager || (canTeach(scope) && canViewRoster(scope))));
      return {units,preview:scope.manager,pilotEnabled,cardQaEnabled:pilotEnabled && await allowCardQa(tx,scope),rescueEnabled:!!(canTeach(scope) && canViewRoster(scope) && rescueAccess(scope)),votesEnabled:votesEnabled(),rosterAllowed:canViewRoster(scope),
        slots:await scheduled(tx,scope,scope.today),schoolDate:scope.today};
    }),
    download: (user,selection) => run(user,async (tx,now) => download(tx,await scopeFor(tx,user,selection,now),selection)),
    confirm: (user,body) => run(user,(tx,now) => confirm(tx,user,body,now)),
    vote: (user,body) => run(user,(tx,now)=>classVote(tx,user,body,now,true)),
    replay: (user,query) => run(user,(tx,now)=>classVote(tx,user,query,now,false)),
    history: (user,selection) => run(user,async (tx,now) => history(tx,await scopeFor(tx,user,selection,now),selection.offset))
  };
}
