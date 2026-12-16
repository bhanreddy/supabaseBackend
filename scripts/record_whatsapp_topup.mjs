import sql from '../db.js';
import { recordWhatsAppTopUp } from '../services/whatsappService.js';

const [schoolId, credits, paymentReference, operatorReference] = process.argv.slice(2);
if (!operatorReference || process.argv.length !== 6) {
  console.error('Usage: node scripts/record_whatsapp_topup.mjs SCHOOL_ID INR_CREDITS PAYMENT_REFERENCE OPERATOR_REFERENCE');
  process.exitCode = 1;
} else {
  try {
    const result = await recordWhatsAppTopUp(Number(schoolId), credits, paymentReference, operatorReference);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error?.code ? `Credit record failed (${error.code})` : error.message);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 2 });
  }
}
