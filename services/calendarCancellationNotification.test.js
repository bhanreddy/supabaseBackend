import assert from 'node:assert/strict';
import test, { beforeEach, mock } from 'node:test';
import { NotificationTemplateService } from './notificationTemplateService.js';

const schoolId = 12;
const recipients = [
  { user_id: 'parent-en', school_id: schoolId, language_code: 'en' },
  { user_id: 'parent-te', school_id: schoolId, language_code: 'te' },
];
const state = { messages: [], summaries: [], errors: [], settingKeys: [], hasAudience: true };

async function db(strings, ...values) {
  const query = strings.join('?');
  if (query.includes('FROM calendar_event_targets')) {
    assert.equal(values[0], schoolId);
    return [{ target_type: 'ENTIRE_SCHOOL' }];
  }
  if (query.includes('SELECT id FROM users')) {
    return state.hasAudience ? recipients.map(({ user_id }) => ({ id: user_id })) : [];
  }
  if (query.includes('LEFT JOIN school_settings')) {
    state.settingKeys.push(values[0]);
    return recipients.map(({ user_id }) => ({ id: user_id, value: 'true' }));
  }
  if (query.includes('FROM notification_config')) return [];
  if (query.includes('u.id AS user_id')) return recipients.filter(({ user_id }) => values[0].includes(user_id));
  if (query.includes('INSERT INTO notification_events')) {
    if (state.deliveredKeys && values[6]) {
      assert.match(query, /WHERE NOT \?/);
      if (state.deliveredKeys.has(values[1])) return [];
      state.deliveredKeys.add(values[1]);
    }
    return [{ id: `inbox-${values[4]}`, user_id: values[4] }];
  }
  if (query.includes('FROM user_devices ud')) {
    if (state.onTokenLookup) state.onTokenLookup();
    return recipients.filter(({ user_id }) => values[0].includes(user_id))
      .map((recipient) => ({ ...recipient, fcm_token: `token-${recipient.user_id}` }));
  }
  throw new Error(`Unexpected query: ${query}`);
}

mock.module('../db.js', { defaultExport: db });
mock.module('../config/firebase.js', {
  defaultExport: {
    messaging: () => ({
      sendEachForMulticast: async (message) => {
        state.messages.push(message);
        const outcome = state.onSend?.();
        if (outcome) return outcome;
        return {
          successCount: message.tokens.length,
          failureCount: 0,
          responses: message.tokens.map(() => ({ success: true })),
        };
      },
    }),
  },
});
mock.module('./notificationAuditService.js', {
  namedExports: { logNotificationSummary: async (summary) => state.summaries.push(summary) },
});
mock.module('../utils/logger.js', {
  defaultExport: {
    error: (...args) => state.errors.push(args),
    warn: (...args) => state.errors.push(args),
  },
});

const { notifyEventCancelled } = await import('./calendarNotificationService.js');
const { sendNotificationToUsers, sendNotificationToUsersWithReport } = await import('./notificationService.js');

beforeEach(() => {
  state.messages = [];
  state.summaries = [];
  state.errors = [];
  state.settingKeys = [];
  state.hasAudience = true;
  state.onTokenLookup = null;
  state.onSend = null;
  state.deliveredKeys = null;
});

test('scheduled leave pushes and retries expire at the end of the slot', async (t) => {
  const dispatchDeadline = Date.parse('2026-11-20T14:31:00Z');
  let time = dispatchDeadline - 10_000;
  t.mock.method(Date, 'now', () => time);
  state.onSend = () => {
    if (state.messages.length !== 1) return;
    time += 1_000;
    return {
      successCount: 0,
      failureCount: 1,
      responses: [{ success: false, error: { code: 'messaging/server-unavailable' } }],
    };
  };
  const report = await sendNotificationToUsersWithReport([recipients[0].user_id], 'LEAVE_SUBMITTED', {
    message: 'New leave request submitted.',
  }, { recipientSchoolId: schoolId, requireInbox: true, dispatchDeadline });

  assert.equal(report.successCount, 1);
  assert.deepEqual(state.messages.map(message => message.android.ttl), [10_000, 9_000]);
  for (const message of state.messages) {
    assert.equal(message.apns.headers['apns-expiration'], String(dispatchDeadline / 1000));
  }
});

test('one-shot exam messages do not repeat banners when retried after an inbox commit', async () => {
  state.deliveredKeys = new Set();
  const send = () => sendNotificationToUsers(recipients.map(r => r.user_id), 'EXAM_TIMETABLE_REMINDER',
    { title: 'Special 2', message: '1 Feb 2099 · Math (9:30 AM–12:30 PM) IST' },
    { schoolId, idempotencyKey: 'exam_timetable_reminder:exam:2099-02-01', deliverOnce: true });
  await send();
  await send();
  assert.equal(state.messages.length, 2);
  assert.match(state.messages[0].notification.title, /tomorrow/);
  assert.match(state.messages[1].notification.title, /రేపు/);
  assert.ok(state.messages.every(m => m.notification.body.endsWith(' IST')));
});

test('timed calendar exam cancellation shows IST across the UTC date boundary', async () => {
  await notifyEventCancelled(schoolId, {
    event_type: 'EXAM', id: 'timed', title: 'Science', start_date: '2026-10-02',
    start_datetime: '2026-10-01T20:00:00Z', end_datetime: '2026-10-01T22:00:00Z',
  });
  assert.equal(state.messages.length, 2);
  assert.match(state.messages[0].notification.body, /2 Oct 2026, 1:30 AM–3:30 AM IST/);
});

test('scheduled leave delivery does not start FCM sends if token lookup runs past the slot', async (t) => {
  let time = Date.parse('2026-11-20T02:30:59Z');
  const dispatchDeadline = time + 1_000;
  t.mock.method(Date, 'now', () => time);
  state.onTokenLookup = () => { time = dispatchDeadline; };
  const report = await sendNotificationToUsersWithReport(recipients.map(({ user_id }) => user_id), 'LEAVE_SUBMITTED', {
    message: 'New leave request submitted.',
  }, { recipientSchoolId: schoolId, requireInbox: true, dispatchDeadline });
  assert.deepEqual(state.messages, []);
  assert.equal(report.failureCount, recipients.length);
  assert.ok(report.tokenResults.every(({ errorCode }) => errorCode === 'dispatch_window_closed'));
});

for (const eventType of ['SCHOOL_EVENT', 'EXAM', 'TEST']) {
  test(`${eventType} cancellation uses general alerts in Android, iOS, and foreground data`, async () => {
    const event = {
      id: `calendar-${eventType}`,
      event_type: eventType,
      title: eventType === 'SCHOOL_EVENT' ? 'Annual day' : 'Mathematics exam',
      start_date: '2026-10-01',
    };
    const reason = eventType === 'EXAM' ? 'School closed' : undefined;
    await notifyEventCancelled(schoolId, event, reason);

    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.settingKeys, ['notification_enabled_calendar']);
    assert.equal(state.messages.length, 2);
    for (const [index, message] of state.messages.entries()) {
      const rendered = NotificationTemplateService.render('CALENDAR_EVENT_CANCELLED', {
        title: event.title,
        message: `The event scheduled for ${event.start_date} has been cancelled.${reason ? ` Reason: ${reason}` : ''}`,
      }, recipients[index].language_code);
      assert.deepEqual(message.notification, { title: rendered.title, body: rendered.body });
      assert.match(message.notification.body, /cancelled/);
      assert.equal(message.android.notification.channelId, 'notification_default_custom');
      assert.equal(message.android.notification.sound, 'notification_default');
      assert.equal(message.apns.payload.aps.sound, 'notification_default.wav');
      assert.equal(message.data.channelId, 'notification_default_custom');
      assert.equal(message.data.sound, 'notification_default');
      assert.equal(message.data.type, 'CALENDAR_EVENT_CANCELLED');
      assert.equal(message.data.deepLink, `/Screen/calendar?eventId=${event.id}`);
      assert.equal(message.data.recipientUserId, recipients[index].user_id);
    }
    assert.equal(state.summaries[0].type, 'CALENDAR_EVENT_CANCELLED');
    assert.equal(state.summaries[0].channelId, 'notification_default');
    assert.equal(state.summaries[0].tokensSent, 2);
  });
}

for (const type of ['COMPLAINT_CREATED', 'COMPLAINT_RESPONSE']) {
  test(`${type} retains its complaint alert sound and school control`, async () => {
    await sendNotificationToUsers(recipients.map(({ user_id }) => user_id), type, {
      message: 'Complaint details',
    }, { schoolId });

    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.settingKeys, ['notification_enabled_complaints']);
    assert.equal(state.messages.length, 2);
    for (const message of state.messages) {
      assert.equal(message.android.notification.channelId, 'emergency_custom');
      assert.equal(message.android.notification.sound, 'emergency');
      assert.equal(message.apns.payload.aps.sound, 'emergency.wav');
      assert.equal(message.data.type, type);
      assert.equal(message.data.deepLink, '/Screen/complaints');
    }
  });
}

test('cancellation without recipients does not dispatch a notification', async () => {
  state.hasAudience = false;
  await notifyEventCancelled(schoolId, { id: 'empty-event', title: 'Annual day', start_date: '2026-10-01' });
  assert.deepEqual(state.messages, []);
  assert.deepEqual(state.errors, []);
});

test('diary notifications use only the dedicated sound in every delivery payload', async () => {
  await sendNotificationToUsers(recipients.map(({ user_id }) => user_id), 'DIARY_UPDATED', {
    message: 'The latest diary is ready.',
    message_te: 'తాజా డైరీ సిద్ధంగా ఉంది.',
  }, { schoolId });

  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.settingKeys, ['notification_enabled_diary']);
  assert.equal(state.messages.length, 2);
  for (const message of state.messages) {
    assert.equal(message.android.notification.channelId, 'diary_alert_custom');
    assert.equal(message.android.notification.sound, 'diary_alert');
    assert.equal(message.apns.payload.aps.sound, 'diary_alert.wav');
    assert.equal(message.data.channelId, 'diary_alert_custom');
    assert.equal(message.data.sound, 'diary_alert');
    assert.equal(message.data.type, 'DIARY_UPDATED');
    assert.equal(message.data.deepLink, '/Screen/diary');
  }
});

for (const [type, sound] of [
  ['LEAVE_APPROVED', 'notification_default'],
  ['MESSAGE_RECEIVED', 'notification_default'],
  ['FINE_PAID', 'notification_default'],
  ['NOTICE_ADMIN_STUDENT', 'voice_alert'],
  ['POPUP_ANNOUNCEMENT', 'voice_alert'],
]) {
  test(`${type} sends the correct sound and channel for all delivery modes`, async () => {
    await sendNotificationToUsers(recipients.map(({ user_id }) => user_id), type, {
      message: 'School update',
    }, { schoolId });

    assert.deepEqual(state.errors, []);
    assert.equal(state.messages.length, 2);
    for (const message of state.messages) {
      assert.equal(message.android.notification.channelId, `${sound}_custom`);
      assert.equal(message.android.notification.sound, sound);
      assert.equal(message.apns.payload.aps.sound, `${sound}.wav`);
      assert.equal(message.data.channelId, `${sound}_custom`);
      assert.equal(message.data.sound, sound);
    }
  });
}
