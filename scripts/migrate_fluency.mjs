import fs from 'node:fs';
import sql from '../db.js';
const name='20261115_fluency_improver.sql';
const connection=await sql.reserve();
let transaction=false;
try {
  await connection`SELECT pg_advisory_lock(2026111501)`;
  await connection`CREATE TABLE IF NOT EXISTS schema_migrations(filename text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`;
  await connection`REVOKE ALL ON schema_migrations FROM PUBLIC,anon,authenticated`;
  const [done]=await connection`SELECT filename FROM schema_migrations WHERE filename=${name}`;
  if(!done){
    const source=fs.readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8');
    await connection.unsafe('BEGIN');transaction=true;
    await connection.unsafe(source.replace(/^BEGIN;|^COMMIT;/gm,''));
    await connection`INSERT INTO schema_migrations(filename) VALUES(${name})`;
    await connection.unsafe('COMMIT');transaction=false;
  }
  console.log(done?'Fluency migration already applied':'Fluency migration applied; feature remains disabled by default');
} catch(error){if(transaction)await connection.unsafe('ROLLBACK');throw error;}
finally{try{await connection`SELECT pg_advisory_unlock(2026111501)`;}finally{connection.release();await sql.end({timeout:5});}}
