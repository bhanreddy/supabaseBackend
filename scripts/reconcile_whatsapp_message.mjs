import sql from '../db.js';
import { reconcileWhatsAppMessage } from '../services/whatsappService.js';

const [schoolId, messageId, outcome, evidenceReference] = process.argv.slice(2);
if (!evidenceReference || process.argv.length !== 6) {
  console.error('Usage: node scripts/reconcile_whatsapp_message.mjs SCHOOL_ID MESSAGE_ID billable|free|undelivered EVIDENCE_REFERENCE');
  process.exitCode = 1;
} else {
  try {
    const result = await reconcileWhatsAppMessage(Number(schoolId), messageId, outcome, evidenceReference);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error?.code ? `Message reconciliation failed (${error.code})` : error.message);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 2 });
  }
}
