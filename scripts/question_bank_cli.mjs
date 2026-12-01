#!/usr/bin/env node
// Validation never loads .env, imports db.js, contacts sources or writes a DB.
import fs from 'node:fs/promises';
import {adaptBundle,readBundleZip,readBundleDirectory} from '../services/questionBank/bundleReader.js';
const [operation,input]=process.argv.slice(2);
if(operation!=='--validate'||!input){console.error('Usage: node scripts/question_bank_cli.mjs --validate <review-directory-or-zip>');process.exitCode=2;}
else{
  try{const stat=await fs.stat(input),files=stat.isDirectory()?await readBundleDirectory(input):readBundleZip(await fs.readFile(input)),bundle=await adaptBundle(files);console.log(JSON.stringify(bundle.preview,null,2));if(bundle.preview.errors.length||bundle.preview.blocked)process.exitCode=1;}
  catch(e){console.error(JSON.stringify({code:e.code||'BUNDLE_VALIDATION_FAILED',message:e.message}));process.exitCode=1;}
}
