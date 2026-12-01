import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {curriculumMigrationFiles} from './migrationRegistry.js';
import {migrationSource} from './migrationPipeline.js';
if(new Set(curriculumMigrationFiles).size!==curriculumMigrationFiles.length)throw new Error('Duplicate migration registration');
for(const name of curriculumMigrationFiles){const {body,checksum}=migrationSource(name);if(!body.trim()||checksum.length!==64)throw new Error(`Invalid migration ${name}`);}
const directories=['services/curriculum','services/curriculumImport','scripts/nexmaxx'];
for(const directory of directories)for(const name of fs.readdirSync(new URL('../../'+directory+'/',import.meta.url))){
  if(name.endsWith('.js'))execFileSync(process.execPath,['--check',fileURLToPath(new URL('../../'+directory+'/'+name,import.meta.url))],{stdio:'inherit'});
}
for(const name of ['package.json','jobs/backup/package.json'])JSON.parse(fs.readFileSync(new URL('../../'+name,import.meta.url),'utf8'));
console.log(JSON.stringify({migration_files:curriculumMigrationFiles.length,syntax:'PASS',json:'PASS',scope:'repository only; no database or deployment evidence'}));
