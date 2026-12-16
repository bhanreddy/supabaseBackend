# SchoolIMS WhatsApp pilot

The pilot supports current-day student absence and diary updates in English and Telugu. Each school, verified guardian number, and student relationship must have an active WhatsApp opt-in. A family may use in-app and push throughout the pilot. The provider receives the guardian's number and the approved generic template. SchoolIMS keeps student details behind sign-in and sends each guardian at most one absence alert per attendance session and one diary notice per day.

## Establish school control and the approved rate

1. Verify that the school owns the phone number and has administrative and recovery access to the Meta account. Record the business and billing account IDs, the partner's revocable permissions and credit-line arrangement, and evidence of a provider change rehearsal on a test number. Include the selected supplier in the school subprocessor schedule.
2. Approve two Utility templates, each with `en` and `te` translations, static texts, and a static link to the signed-in SchoolIMS experience where supported. Review the exact text and assets with the school. Configure each template's Meta name and the approved English and Telugu text for portability.
3. Publish the India utility tariff, breaking out the Meta, provider and SchoolIMS charges and taxes per billable delivery. The pilot charges zero credits for free Meta utility deliveries and applies the fixed, disclosed tariff to billable deliveries. Publish the effective time, money and credit conversion, expiry, and refund terms. Finance must review the provider contract and invoice against the published tariff before enabling prepaid collections.
4. Use `WHATSAPP_PILOT_SCHOOLS` as a server-only JSON object keyed by school ID. Each entry is the following shape. Use references to permissioned evidence, not credentials, student identifiers or personal documents.

```ts
interface PilotSchool {
  phoneNumber: string;
  phoneNumberId: string;
  accountId: string;
  tokenEnv: string; // Name of a WHATSAPP_TOKEN_* secret, not the token.
  ownership: { schoolNumber: string; recovery: string; portability: string; partnerBilling: string };
  templates: Record<'ATTENDANCE_ABSENT' | 'DIARY_UPDATED', { name: string; en: string; te: string }>;
  tariff: {
    version: string;
    effectiveAt: string; // ISO timestamp.
    metaFeeCredits: string;
    providerFeeCredits: string;
    schoolimsFeeCredits: string;
    taxCredits: string;
    terms: string;
  };
}
```

5. Apply migration `20261207_whatsapp_pilot.sql`. Leave the pilot mode unset for an inactive deployment. Use `WHATSAPP_PILOT_MODE=simulate` in a non-production synthetic environment for a simulated billable delivery. Live operation requires `WHATSAPP_PILOT_MODE=meta`, a reviewed `WHATSAPP_META_API_VERSION`, each individual school token secret, `WHATSAPP_META_APP_SECRET`, `WHATSAPP_META_VERIFY_TOKEN`, provider subscriptions to the `messages` field at `/api/v1/webhooks/whatsapp`, and an active SchoolIMS background worker. Configure provider callbacks against a test business account before production.
6. Confirm actual settled payments before recording prepaid credits through the existing finance operator process. Use a unique processor payment reference and the operator's own audit reference. Example command shape:

```sh
node scripts/record_whatsapp_topup.mjs SCHOOL_ID INR_CREDITS PAYMENT_REFERENCE OPERATOR_REFERENCE
```

7. A school administrator or principal sets the monthly cap and low-balance threshold and enables its optional channel. Confirm that the partner routes inbound replies and opt-outs to a monitored school channel and that school operators can record withdrawal before further dispatch. Run a first-use test with consenting guardians. Compare their in-app, WhatsApp and comprehension results, and independently verify withdrawal, delivery, costs and account portability.

## Resolve pending delivery and reconcile charges

The ledger reserves four-decimal INR credits at dispatch, settles once against an authenticated delivery status, and releases reservations for failed or free deliveries. The cap uses dispatch month in `Asia/Kolkata`. The ledger records billable status and rate version. Separate Finance reconciliation checks the provider's monthly invoice and any price-tier variance. Low funds pause only the WhatsApp message. Missed notices remain available in SchoolIMS.

Check `needs_review` rows daily with the partner before changing charges. Ambiguous submits are held for evidence so a restart cannot cause a second send. Verify the expected provider message, quote, and status from partner records, then record a billable, free, or undelivered resolution. The operator command is:

```sh
node scripts/reconcile_whatsapp_message.mjs SCHOOL_ID MESSAGE_ID billable\|free\|undelivered EVIDENCE_REFERENCE
```

Use the school admin ledger and the protected `/api/v1/admin/whatsapp/ledger` pagination endpoint to collect billing and delivery records. `/api/v1/admin/whatsapp/portability` returns the currently configured school assets and template texts. Consent history remains available through the school's privacy workflows. Coordinate transfer, callback and rate updates, and template approval with the provider. Pause WhatsApp during cutover, verify a replacement partner can send on the school number, and remove the old partner's access.
