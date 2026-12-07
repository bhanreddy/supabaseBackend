import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mock, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { sqlFor } from './questionBank/fixture.js';

test('expired support delivery lease becomes available for another attempt', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE support_message_notification_outbox (
      id INT PRIMARY KEY, school_id INT, target_user_id INT, preview TEXT, status TEXT,
      attempts INT, available_at TIMESTAMPTZ, created_at TIMESTAMPTZ, error TEXT, processed_at TIMESTAMPTZ
    );
    CREATE TABLE user_roles (user_id INT, school_id INT, role_id INT);
    CREATE TABLE roles (id INT, school_id INT, code TEXT);
    INSERT INTO support_message_notification_outbox VALUES
      (1, 42, 101, 'synthetic', 'PROCESSING', 1, NOW(), NOW(), NULL, NULL),
      (2, 42, 102, 'synthetic', 'PROCESSING', 1, NOW(), NOW(), NULL, NULL);
  `);
  await db.exec(await readFile(new URL('../migrations/20261206_support_notification_leases.sql', import.meta.url), 'utf8'));
  await db.exec(`
    UPDATE support_message_notification_outbox SET leased_until = NOW() - interval '1 minute' WHERE id = 1;
    UPDATE support_message_notification_outbox SET leased_until = NOW() + interval '1 minute' WHERE id = 2;
  `);
  const delivered = [];
  mock.module('../db.js', { defaultExport: sqlFor(db) });
  mock.module('../services/notificationService.js', {
    namedExports: {
      async sendNotificationToUsers(userIds) {
        delivered.push(...userIds);
        return { successCount: 1 };
      },
    },
  });
  const { processSupportNotificationOutboxOnce } = await import('../services/supportNotificationOutboxService.js');
  assert.equal(await processSupportNotificationOutboxOnce(), false);
  process.env.SUPPORT_OUTBOX_LEASES_ENABLED = 'true';
  t.after(() => delete process.env.SUPPORT_OUTBOX_LEASES_ENABLED);
  assert.equal(await processSupportNotificationOutboxOnce(), true);
  assert.equal(await processSupportNotificationOutboxOnce(), false);
  assert.deepEqual(delivered, [101]);
  const { rows } = await db.query('SELECT status, attempts FROM support_message_notification_outbox ORDER BY id');
  assert.deepEqual(rows, [{ status: 'SENT', attempts: 2 }, { status: 'PROCESSING', attempts: 1 }]);
});
