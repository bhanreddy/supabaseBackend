import { createReadStream } from 'node:fs';
import { SarvamAIClient } from 'sarvamai';

const audioPath = process.argv[2];
const apiSubscriptionKey = process.env.SARVAM_API_KEY;
if (!audioPath || !apiSubscriptionKey) {
  console.error('Set SARVAM_API_KEY and run: node --env-file=.env scripts/sarvam-smoke.mjs <audio.wav>');
  process.exit(1);
}

try {
  const client = new SarvamAIClient({ apiSubscriptionKey });
  const { transcript, language_code, request_id } = await client.speechToText.transcribe({
    file: createReadStream(audioPath),
    model: 'saaras:v4',
    language_code: 'te-IN',
    mode: 'codemix',
  }, { maxRetries: 0, timeoutInSeconds: 20 });
  console.log(JSON.stringify({ transcript, language_code, request_id }, null, 2));
} catch (error) {
  const status = Number.isInteger(error?.statusCode) ? ` (HTTP ${error.statusCode})` : '';
  const code = error?.body?.error?.code;
  console.error(`Sarvam transcription failed${status}${typeof code === 'string' && /^[a-z_]{1,52}_error$/.test(code) ? ` ${code}` : ''}.`);
  process.exitCode = 1;
}
