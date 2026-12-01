import sql from '../db.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runMigration() {
  console.log('[MIGRATION] Running 20260925_v461_deterministic_remediation_engine.sql...');
  const migrationPath = path.join(__dirname, '../migrations/20260925_v461_deterministic_remediation_engine.sql');
  const sqlContent = fs.readFileSync(migrationPath, 'utf8');

  try {
    await sql.unsafe(sqlContent);
    console.log('[MIGRATION SUCCESS] Deterministic Remediation Engine tables created successfully.');
  } catch (err) {
    console.error('[MIGRATION FAILED]:', err);
    process.exit(1);
  } finally {
    process.exit(0);
  }
}

runMigration();
