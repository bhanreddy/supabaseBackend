import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Never allow this focused release suite to inherit a school database or cloud
// credentials. PGlite fixtures and injected object clients provide all I/O.
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(R2_|NEXMAXX_|SUPABASE_|DATABASE_|SCHOOL_DATABASE_|CLOUDFLARE_)/.test(key)) delete env[key];
}
Object.assign(env, {
  DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'test',
  DATABASE_URL: 'postgres://isolated:isolated@127.0.0.1:1/schoolims_test',
  DATABASE_URL_DIRECT: 'postgres://isolated:isolated@127.0.0.1:1/schoolims_test',
  SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_ANON_KEY: 'isolated-anon', SUPABASE_SERVICE_ROLE_KEY: 'isolated-service',
  IMAGE_STORAGE_PROVIDER: 'supabase', AVATAR_STORAGE_PROVIDER: 'supabase', IMAGE_STORAGE_REGISTRY_ENABLED: 'false',
});
const tests = [
  'imagesR2', 'avatarR2', 'profilePhotoService', 'avatarMigrationManifest', 'parentProfilePhotoPolicy',
  'anecdoteStorageSecurity', 'photoHistory', 'diaryPresentationSecurity', 'websiteGallery',
  'admissionWorkflow.unit', 'assetRecovery', 'nexmaxxStorageGuards',
];
const result = spawnSync(process.execPath, ['--test', ...tests.map(name => `tests/${name}.test.js`)], {
  cwd: fileURLToPath(new URL('../', import.meta.url)), env, stdio: 'inherit',
});
process.exitCode = result.status ?? 1;
