#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sql from '../db.js';
import { validatePackage } from '../services/curriculumImport/validator.js';
import { CurriculumImportEngine } from '../services/curriculumImport/importEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function printHelp() {
  console.log(`
Curriculum Seed & Import Pipeline CLI (SchoolIMS)
Requires an explicit --school-id matching the package tenant.

Usage:
  node scripts/curriculum_import_cli.js [options]

Options:
  --file <path>         Path to research package JSON file
  --fixture <name>      Name of standard fixture in fixtures/curriculum/ (e.g. grade1_math)
  --dry-run             Run in preview mode (default, makes 0 database mutations)
  --apply               Apply changes atomically to the database
  --validate            Perform pure offline schema/contract validation only
  --operator <id>       Auditable operator identity / email (default: system-cli@local)
  --school-id <id>      Target school ID (required positive integer)
  --auto-provision      Auto-provision missing class/subject dependencies for the target school
  --help, -h            Show this help message

Examples:
  # Validate package without database connection
  npm run curriculum:validate -- --school-id 1 --file ./fixtures/curriculum/grade1_math_package.json

  # Dry run preview (default)
  npm run curriculum:import -- --school-id 1 --file ./fixtures/curriculum/grade1_math_package.json

  # Apply import to School 1
  npm run curriculum:import -- --school-id 1 --file ./fixtures/curriculum/grade1_math_package.json --apply

  # Seed standard illustrative fixture
  npm run curriculum:seed -- --school-id 1 --fixture grade1_math --apply
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  // Parse arguments
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
      return args[idx + 1];
    }
    return null;
  };

  const filePath = getArg('--file');
  const fixtureName = getArg('--fixture');
  const isApply = args.includes('--apply');
  const isValidateOnly = args.includes('--validate');
  const requestedSchoolId = getArg('--school-id');
  const operator = getArg('--operator') || process.env.OPERATOR_EMAIL || 'cli-operator@local';
  const autoProvision = args.includes('--auto-provision') || args.includes('--seed');

  const schoolId = Number(requestedSchoolId);
  if (!Number.isSafeInteger(schoolId) || schoolId <= 0) {
    throw new Error('--school-id must specify a positive integer tenant. No default tenant is allowed.');
  }

  // 2. Resolve File Source
  let targetPath = null;
  if (filePath) {
    targetPath = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
  } else if (fixtureName) {
    const normalizedName = fixtureName.endsWith('.json') ? fixtureName : `${fixtureName}_package.json`;
    const candidatePath = path.resolve(__dirname, '../fixtures/curriculum', normalizedName);
    const candidatePathDirect = path.resolve(__dirname, '../fixtures/curriculum', `${fixtureName}.json`);

    if (fs.existsSync(candidatePath)) {
      targetPath = candidatePath;
    } else if (fs.existsSync(candidatePathDirect)) {
      targetPath = candidatePathDirect;
    } else {
      console.error(`\n❌ [NOT FOUND] Fixture '${fixtureName}' not found in fixtures/curriculum/\n`);
      process.exit(1);
    }
  } else {
    console.error('\n❌ [ARGUMENT ERROR] Please specify either --file <path> or --fixture <name>.\n');
    printHelp();
    process.exit(1);
  }

  if (!fs.existsSync(targetPath)) {
    console.error(`\n❌ [NOT FOUND] Package file not found: ${targetPath}\n`);
    process.exit(1);
  }

  // 3. Load & Parse JSON
  let packageData;
  try {
    const rawContent = fs.readFileSync(targetPath, 'utf8');
    packageData = JSON.parse(rawContent);
  } catch (err) {
    console.error(`\n❌ [PARSE ERROR] Failed to parse JSON package: ${err.message}\n`);
    process.exit(1);
  }

  console.log(`\n======================================================`);
  console.log(`Curriculum Import Pipeline (Target School ID: ${schoolId})`);
  console.log(`Source File: ${targetPath}`);
  console.log(`Mode:        ${isValidateOnly ? 'VALIDATE ONLY' : (isApply ? 'APPLY (WRITES ENABLED)' : 'DRY RUN (PREVIEW)')}`);
  console.log(`Operator:    ${operator}`);
  console.log(`======================================================\n`);

  // 4. Validate Only Option
  if (isValidateOnly) {
    const vResult = validatePackage(packageData, {schoolId});
    if (!vResult.valid) {
      console.error(`❌ Validation failed with ${vResult.errors.length} error(s):\n`);
      vResult.errors.forEach((e, i) => {
        console.error(`  ${i + 1}. [${e.code}] ${e.entity_type} (${e.external_key || e.field_path || 'root'})`);
        console.error(`     Explanation: ${e.explanation}`);
        console.error(`     Guidance:    ${e.guidance}\n`);
      });
      process.exit(1);
    }
    console.log('✅ Package passed all offline schema and integrity validations!\n');
    process.exit(0);
  }

  // 5. Execute Import Engine
  const engine = new CurriculumImportEngine({ db: sql });
  try {
    const mode = isApply ? 'apply' : 'preview';
    const result = await engine.execute({
      packageData,
      schoolId,
      mode,
      actor: { id: null, email: operator },
      autoProvisionDependencies: autoProvision
    });

    console.log(`\n🎉 Execution Status: [${result.status.toUpperCase()}]`);
    console.log(`Package:          ${result.package_key}@${result.package_version}`);
    console.log(`Package Checksum: ${result.package_checksum}`);
    console.log(`Plan Fingerprint: ${result.plan_fingerprint}`);
    console.log(`Target School:    ${result.target_school_id}`);
    console.log(`Curriculum:       ${result.curriculum?.name} (${result.curriculum?.code})`);
    console.log(`Release Version:  ${result.release_version?.version_number} (${result.release_version?.status})`);
    console.log(`Duration:         ${result.duration_ms} ms`);

    console.log('\nEntity Operations Summary:');
    console.table(result.counts);

    if (result.conflicts && result.conflicts.length > 0) {
      console.warn(`\n⚠️ ${result.conflicts.length} Conflict(s) Detected:`);
      result.conflicts.forEach((c, i) => {
        console.warn(`  ${i + 1}. [${c.code}] ${c.entity_type} (${c.external_key}): ${c.explanation}`);
      });
    }

    if (mode === 'preview') {
      console.log('\nℹ️  This was a DRY RUN. Zero changes were written to the database.');
      console.log('   To apply these changes, rerun with --apply\n');
    } else {
      console.log(`\n✅ Changes committed successfully! Import Run ID: ${result.run_id}\n`);
    }

    process.exit(0);
  } catch (err) {
    console.error(`\n❌ Import execution failed: ${err.message}`);
    if (err.errors && err.errors.length > 0) {
      console.error('\nDetailed Error Report:');
      err.errors.forEach((e, i) => {
        console.error(`  ${i + 1}. [${e.code}] ${e.entity_type || 'package'} (${e.external_key || e.field_path || 'root'})`);
        console.error(`     ${e.explanation}`);
        if (e.guidance) console.error(`     Guidance: ${e.guidance}`);
      });
    }
    console.error('');
    process.exit(1);
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
