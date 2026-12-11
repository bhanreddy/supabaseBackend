import { z } from 'zod';

const sampleRate = 16_000;
const headerBytes = 44;
export const maxVoiceBytes = headerBytes + 2 * sampleRate * 15;
export const teluguTranscript = z.object({ transcript: z.string().trim().min(1).max(300) });

const schoolKeyterms = [
  'attendance', 'absent', 'fee collection', 'class', 'section', 'timetable', 'admissions', 'assignment',
  'హాజరు', 'గైర్హాజరు', 'తరగతి', 'ఫీజు వసూళ్లు', 'ప్రవేశాలు', 'పరీక్షలు', 'మార్కులు',
];

// Accept the canonical PCM container written by the Android recorder. Size and duration agree by construction.
export function teluguVoiceCost(wav: Buffer): number | null {
  if (wav.length < headerBytes + sampleRate / 2 || wav.length > maxVoiceBytes || wav.length % 2 !== 0 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString('ascii', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== sampleRate ||
    wav.readUInt32LE(28) !== 2 * sampleRate || wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
    wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - headerBytes) return null;
  const billedSeconds = Math.ceil((wav.length - headerBytes) / (2 * sampleRate));
  return Math.ceil(billedSeconds * 490_000 / 60);
}

export function sarvamTeluguProvider(apiKey: string, fetcher = fetch) {
  return async (wav: Buffer, signal: AbortSignal): Promise<string | null> => {
    const form = new FormData();
    form.set('file', new Blob([Uint8Array.from(wav)], { type: 'audio/wav' }), 'copilot.wav');
    form.set('model', 'saaras:v4');
    form.set('language_code', 'te-IN');
    form.set('mode', 'codemix');
    form.set('keyterms', JSON.stringify(schoolKeyterms));
    const response = await fetcher('https://api.sarvam.ai/speech-to-text', {
      method: 'POST', headers: { 'api-subscription-key': apiKey }, body: form, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const result = teluguTranscript.safeParse(await response.json());
    return result.success && /[\p{Script=Telugu}a-z]/iu.test(result.data.transcript) ? result.data.transcript : null;
  };
}
