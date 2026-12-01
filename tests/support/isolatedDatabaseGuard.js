/** Legacy integration tests must never inherit DATABASE_URL from .env. */
export function isolatedTestDatabaseUrl(env=process.env){
  const value=env.SCHOOLIMS_ISOLATED_TEST_DATABASE_URL;if(!value)return null;
  const url=new URL(value);
  if(!['postgres:','postgresql:'].includes(url.protocol)||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.search||url.hash||!/^\/(?:schoolims_test|test_schoolims)[a-z0-9_-]*$/i.test(url.pathname))
    throw new Error('Legacy integration tests require a loopback PostgreSQL database named schoolims_test* or test_schoolims*');
  env.DATABASE_URL=value;env.DATABASE_URL_DIRECT=value;env.SCHOOL_DATABASE_URL=value;env.NODE_ENV='test';env.DOTENV_CONFIG_PATH='/dev/null';
  env.SUPABASE_URL='http://127.0.0.1:1';env.SUPABASE_ANON_KEY='isolated-test-anon';env.SUPABASE_SERVICE_ROLE_KEY='isolated-test-service';
  for(const key of Object.keys(env))if(/^R2_/.test(key))delete env[key];
  return value;
}
