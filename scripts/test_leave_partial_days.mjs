import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Embedded PostgreSQL and explicit local fixtures only. Never inherit a school DB.
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(DATABASE_|SUPABASE_|R2_|SCHOOL_DATABASE_)/.test(key)) delete env[key];
}
Object.assign(env, {
  DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'test',
  DATABASE_URL: 'postgres://isolated:isolated@127.0.0.1:1/leave_partial_test',
  DATABASE_URL_DIRECT: 'postgres://isolated:isolated@127.0.0.1:1/leave_partial_test',
  SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_ANON_KEY: 'isolated-anon', SUPABASE_SERVICE_ROLE_KEY: 'isolated-service',
});
const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test',
  'tests/leavePartialDays.test.js', 'tests/leavePartialDays.integration.test.js',
  'tests/teacherSalaryCalculation.test.js', 'tests/leavePayrollContext.test.js',
  'tests/teacherAvailability.test.js', 'tests/manualSubstitution.test.js', 'tests/leaveSubstitution.test.js',
], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, stdio: 'inherit' });
process.exitCode = result.status ?? 1;
