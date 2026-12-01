# Scheduled leave submission notifications

Submitting leave saves the request and queues the admin notification in one database write. The request is visible on the leave screen immediately. The worker starts dispatch only in the **8:00 AM** and **8:00 PM IST** minutes (`Asia/Kolkata`). It alerts active admins at the same school for requests that are still pending. Existing leave requests are not backfilled; approval and rejection notifications are unchanged.

A request submitted at 7:45 AM is eligible at 8:00 AM that day. A request submitted at 8:15 PM is eligible at 8:00 AM the next day. If a slot is missed or dispatch fails, the next slot can pick up the request. After four failed attempts the worker retains the outbox row for investigation and logs the school and leave IDs. The backend controls dispatch time, not when an offline device displays a push.

## Rollout

1. Apply `node scripts/migrate_release.js --leave-submission-outbox` on the target database using the existing release migration credentials. Do this before rolling out the backend.
2. Deploy with background CPU available even when requests are idle. The Cloud Run build config keeps one warm instance and uses `--no-cpu-throttling`, which enables instance-based billing.
3. Confirm that `/api/v1/readyz` reports `leave_submission_jobs: ready`. In staging, submit a test leave before a slot and confirm there is no immediate alert and only that school's admins are notified at the slot.
