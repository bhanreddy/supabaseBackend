import 'dotenv/config';
import sql from '../db.js';
import { applyImageSchema, checkImageSchema } from '../services/images/imageSchema.js';

try {
  if (process.argv.slice(2).join(' ') === '--apply') await applyImageSchema(sql);
  else if (process.argv.slice(2).join(' ') === '--check') await checkImageSchema(sql);
  else throw new Error('Usage: node scripts/migrate_image_schema.js --check | --apply');
  console.log('Image storage schema is installed, recorded, and protected.');
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { await sql.end({ timeout: 5 }); }
