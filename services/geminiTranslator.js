import { GoogleGenerativeAI } from '@google/generative-ai';
import freeTranslate from 'google-translate-api-x';
import config from '../config/env.js';
import logger from '../utils/logger.js';

/**
 * School-communication translator.
 *
 * Primary engine: Gemini (accurate, domain-aware, understands school jargon,
 * preserves names/numbers/dates). Fallback engine: the free Google Translate
 * scraper — only used when Gemini is unavailable or returns nothing, so a
 * transient Gemini hiccup never leaves parents with untranslated English.
 *
 * Design invariants:
 *  - Never throws. Callers store whatever comes back; '' means "no translation".
 *  - Fields are translated together in ONE Gemini call per record so the model
 *    sees shared context (a homework title + its description) and stays cheap.
 *  - Identical strings are cached in-process (homework/notice text repeats a lot).
 *  - Text already in the target script is returned as-is (no double-translation).
 */

const log = logger.child({ module: 'translator' });

const LANG_NAMES = { en: 'English', te: 'Telugu', kn: 'Kannada' };

/**
 * Gemini models tried in order. Each entry is its own model with a SEPARATE
 * quota bucket ("...PerProjectPerModel"), so failing over across them both
 * survives a single model being down AND multiplies effective free-tier
 * capacity before we ever touch the free-scraper fallback. Pinned to stable
 * ids (not "-latest") so behaviour doesn't shift under us; override the list
 * via GEMINI_TRANSLATION_MODELS (comma-separated) without a code change.
 */
// NOTE: gemini-2.5-flash is listed by ListModels but generateContent rejects it
// for new projects ("no longer available to new users"), so it is intentionally
// NOT in this list. These three are callable with the current key and sit in
// separate quota buckets. gemini-flash-latest resolves to gemini-3.5-flash today
// but tracks the newest flash, so it stays as a forward-compatible safety net.
const DEFAULT_GEMINI_MODELS = ['gemini-3.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest'];
const GEMINI_MODELS = (process.env.GEMINI_TRANSLATION_MODELS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MODEL_IDS = GEMINI_MODELS.length > 0 ? GEMINI_MODELS : DEFAULT_GEMINI_MODELS;

const MAX_RETRIES = 2;
const BASE_DELAY_MS = 500;
const CACHE_MAX = 2000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Engine health stats (in-process, surfaced by the admin health endpoint) ──
const stats = {
  byEngine: Object.create(null), // { 'gemini:gemini-2.5-flash': n, 'free-scraper': n }
  totalTranslated: 0,
  totalFailed: 0,
  lastEngine: null,
  lastSuccessAt: null,
  lastError: null,
  lastErrorAt: null,
  startedAt: new Date().toISOString(),
};
function recordSuccess(engine) {
  stats.byEngine[engine] = (stats.byEngine[engine] || 0) + 1;
  stats.totalTranslated += 1;
  stats.lastEngine = engine;
  stats.lastSuccessAt = new Date().toISOString();
}
function recordFailure(message) {
  stats.totalFailed += 1;
  stats.lastError = message ? String(message).slice(0, 300) : 'unknown';
  stats.lastErrorAt = new Date().toISOString();
}

// ── In-process translation cache (bounded, insertion-order eviction) ──
const cache = new Map();
const DEFAULT_TRANSLATION_MODE = 'standard';
const DIARY_HYBRID_MODE = 'diary-hybrid';

const cacheKey = (from, to, text, mode) => JSON.stringify([from, to, mode, text]);
function cacheGet(from, to, text, mode) {
  return cache.get(cacheKey(from, to, text, mode));
}
function cacheSet(from, to, text, value, mode) {
  if (!value) return;
  const key = cacheKey(from, to, text, mode);
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_MAX) {
    // Evict oldest ~10% to amortise the pruning cost.
    const drop = Math.ceil(CACHE_MAX * 0.1);
    let i = 0;
    for (const k of cache.keys()) {
      cache.delete(k);
      if (++i >= drop) break;
    }
  }
}

// ── Script detection: skip work when text is already in the target script ──
const TELUGU_RE = /[ఀ-౿]/;
function isMostlyTelugu(text) {
  const letters = (text.match(/[\p{L}]/gu) || []).length;
  if (letters === 0) return false;
  const telugu = (text.match(/[ఀ-౿]/gu) || []).length;
  return telugu / letters > 0.5;
}
/** True when `text` already appears to be in the target language's script. */
function alreadyInTarget(text, to) {
  if (to === 'kn') return /[\u0c80-\u0cff]/.test(text);
  if (to === 'te') return isMostlyTelugu(text);
  // to === 'en': treat as already-English only if it contains Latin letters
  // and no regional script.
  return /[A-Za-z]/.test(text) && !TELUGU_RE.test(text) && !/[\u0c80-\u0cff]/.test(text);
}

// ── Gemini clients: one lazily-built model instance per configured id ──
let _genAI = null;
const _models = new Map();
function getGenAI() {
  if (_genAI) return _genAI;
  const apiKey = config.geminiApiKey || process.env.GEMINI_API_KEY;
  if (!apiKey || !String(apiKey).trim()) return null;
  _genAI = new GoogleGenerativeAI(apiKey);
  return _genAI;
}
function getModel(modelId) {
  if (_models.has(modelId)) return _models.get(modelId);
  const genAI = getGenAI();
  if (!genAI) return null;
  const model = genAI.getGenerativeModel({
    model: modelId,
    generationConfig: {
      temperature: 0.2, // faithful, low-creativity translation
      responseMimeType: 'application/json',
    },
  });
  _models.set(modelId, model);
  return model;
}
/** Whether a Gemini API key is configured at all. */
export function isGeminiConfigured() {
  return Boolean(getGenAI());
}

/**
 * How long the API asked us to wait before retrying (seconds), if it said so.
 * Present on 429/RetryInfo responses.
 */
function retryDelaySeconds(err) {
  const details = err?.errorDetails;
  if (Array.isArray(details)) {
    for (const d of details) {
      if (d?.retryDelay) {
        const m = /(\d+(?:\.\d+)?)s/.exec(String(d.retryDelay));
        if (m) return parseFloat(m[1]);
      }
    }
  }
  const m = /retry in\s+(\d+(?:\.\d+)?)s/i.exec(String(err?.message || ''));
  return m ? parseFloat(m[1]) : null;
}

/** True for a hard daily-quota exhaustion — retrying now is pointless. */
function isDailyQuotaExhausted(err) {
  const msg = String(err?.message || '');
  if (/PerDay|free_tier|daily limit/i.test(msg)) return true;
  const wait = retryDelaySeconds(err);
  return wait != null && wait > 10; // long backoff ⇒ not worth blocking the request
}

/** True when billing/credits are unavailable across every model on the key. */
function isAccountCreditsDepleted(err) {
  return /prepayment credits are depleted|billing (?:account|credits?).*(?:depleted|disabled|unavailable)/i.test(
    String(err?.message || '')
  );
}

function isTransient(err) {
  const status = err?.status || err?.response?.status;
  const msg = String(err?.message || '');
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    /429|500|502|503|quota|rate|overloaded|unavailable|deadline|timeout/i.test(msg)
  );
}

export function buildTranslationPrompt(numbered, from, to, mode = DEFAULT_TRANSLATION_MODE) {
  const fromName = LANG_NAMES[from] || from;
  const toName = LANG_NAMES[to] || to;
  const rules = [
    `You are a professional translator for an Indian K-12 school's parent-communication app.`,
    `Translate the VALUES of the following JSON object from ${fromName} to ${toName}.`,
    `Rules:`,
    `- Use natural, simple, respectful ${toName} a parent will easily understand.`,
  ];

  if (mode === DIARY_HYBRID_MODE && to === 'te') {
    rules.push(
      `- This is a school diary/homework translation. Write the instruction and Telugu grammar in Telugu script, but keep useful English academic terms and familiar classroom words in Latin script.`,
      `- Preserve lesson names, topic names, technical terms, book/workbook labels, and conventional classroom words such as practice, worksheet, page, exercise, project, and assignment when they are clearer in English.`,
      `- Attach Telugu case markers naturally to preserved English phrases. Do not transliterate preserved English terms into Telugu script.`,
      `- Translate generic connecting words and instructions into Telugu so the result is a natural hybrid Telugu sentence, not an entirely English sentence.`,
      `- Example: "Practice Straight lines." becomes "Straight lines ను practice చేయండి."`,
      `- Example: "Complete Chapter 5 Exercise 2." becomes "Chapter 5 లోని Exercise 2 ను పూర్తి చేయండి."`
    );
  } else {
    rules.push(
      `- Translate common school words (homework, exam, holiday, fee, class, section, chapter) into everyday ${toName} rather than leaving them in the source language.`
    );
  }

  return [
    ...rules,
    `- Preserve exactly, without translating: numbers, dates, times, phone numbers, URLs, and proper nouns (people's names and the school's name).`,
    `- Do NOT add notes, explanations, quotes, or extra keys. Do NOT translate the keys.`,
    `- Return ONLY a JSON object with the SAME keys and translated string values.`,
    ``,
    `Input:`,
    JSON.stringify(numbered),
  ].join('\n');
}

/**
 * Try ONE Gemini model (with transient-error retries) for a numbered batch.
 * Returns { out } on success or { err, quotaExhausted?,
 * accountCreditsDepleted? } on failure.
 */
async function tryModel(modelId, prompt, indexToKey) {
  const model = getModel(modelId);
  if (!model) return { err: new Error('no model') };

  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await model.generateContent(prompt);
      const raw = result?.response?.text?.() ?? '';
      const parsed = parseJsonObject(raw);
      if (!parsed) throw new Error('Gemini returned unparseable JSON');

      const out = {};
      for (const [id, key] of Object.entries(indexToKey)) {
        const v = parsed[id];
        if (typeof v === 'string' && v.trim() !== '') out[key] = v.trim();
      }
      return { out };
    } catch (err) {
      lastErr = err;
      if (isAccountCreditsDepleted(err)) {
        // Billing is shared by all models. Do not retry this model or waste
        // several more seconds calling the other model IDs.
        return { err, accountCreditsDepleted: true };
      }
      if (isDailyQuotaExhausted(err)) {
        // This model's daily bucket is gone. Move to the NEXT model (its own
        // bucket may still have room) — but don't retry this one.
        return { err, quotaExhausted: true };
      }
      if (isTransient(err) && attempt < MAX_RETRIES) {
        await sleep(BASE_DELAY_MS * 2 ** attempt);
        continue;
      }
      break;
    }
  }
  return { err: lastErr };
}

/**
 * Translate a set of {key: text} fields via Gemini, failing over across the
 * configured models in order. Returns { result, engine } on any success, or
 * null if every model failed (caller then uses the free-scraper fallback).
 */
let lastGeminiErrorMsg = null;

async function geminiTranslateBatch(fields, from, to, mode = DEFAULT_TRANSLATION_MODE) {
  if (!getGenAI()) {
    lastGeminiErrorMsg = 'GEMINI_API_KEY not configured';
    return null;
  }

  const entries = Object.entries(fields);
  if (entries.length === 0) return { result: {}, engine: null };

  // Numbered map so field keys can't collide with translated content.
  const numbered = {};
  const indexToKey = {};
  entries.forEach(([key, value], i) => {
    const id = `f${i}`;
    numbered[id] = value;
    indexToKey[id] = key;
  });

  const prompt = buildTranslationPrompt(numbered, from, to, mode);

  let lastErr = null;
  for (const modelId of MODEL_IDS) {
    const { out, err, accountCreditsDepleted } = await tryModel(modelId, prompt, indexToKey);
    if (out && Object.keys(out).length > 0) {
      return { result: out, engine: `gemini:${modelId}` };
    }
    lastErr = err || lastErr;
    if (err) {
      const message = accountCreditsDepleted
        ? 'Gemini credits depleted; using fallback translation'
        : 'Gemini model failed; trying next engine';
      log.warn({ err: err?.message, model: modelId, from, to }, message);
    }
    if (accountCreditsDepleted) break;
  }

  lastGeminiErrorMsg = lastErr?.message || 'Gemini translation failed';
  if (isDailyQuotaExhausted(lastErr)) {
    lastGeminiErrorMsg = 'Gemini daily quota exhausted — enable billing on the API key';
    log.error(
      { err: lastErr?.message },
      'All Gemini models exhausted their daily quota — enable billing on the API key for reliable translation'
    );
  }
  return null;
}

/**
 * Tolerant JSON extraction. Handles two real-world Gemini quirks:
 *  - ```json fences around the body.
 *  - A valid object followed by a run of trailing '}' lines (seen with
 *    gemini-flash-latest in JSON mode). We match the FIRST balanced object
 *    (string-aware) and ignore anything after it, instead of grabbing the
 *    last '}' which would swallow the garbage.
 */
function parseJsonObject(text) {
  if (!text) return null;
  let s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  const start = s.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          const obj = JSON.parse(s.slice(start, i + 1));
          return obj && typeof obj === 'object' ? obj : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Protect the topic in a short homework command before using the non-AI
 * fallback. Google Translate otherwise transliterates terms such as
 * "Straight lines" into Telugu script and loses the requested hybrid style.
 */
export function prepareDiaryHybridFallback(text) {
  const source = String(text || '');
  const command =
    /^(\s*)(practice|complete|revise|study|learn|read|write|solve|draw|memorize|prepare|finish)\s+(?:the\s+)?([^.!?]+?)([.!?]?)\s*$/i.exec(
      source
    );
  if (!command) return { text: source, terms: [], command: null };

  const [, leading, verb, topic, punctuation] = command;
  const token = '__SCHOOLTERM0__';
  return {
    // "the" makes Google attach an object marker (ని/ను) to the placeholder.
    text: `${leading}${verb} the ${token}${punctuation}`,
    terms: [{ token, value: topic.trim() }],
    command: verb.toLowerCase(),
  };
}

/** Restore protected English terms and normalize the resulting Telugu grammar. */
export function restoreDiaryHybridFallback(translatedText, prepared) {
  let result = String(translatedText || '');
  for (const { token, value } of prepared?.terms || []) {
    result = result
      .replaceAll(`${token}ని`, `${value} ను`)
      .replaceAll(`${token}ను`, `${value} ను`)
      .replaceAll(token, value);
  }

  // The requested classroom convention uses English "practice" with a Telugu
  // helping verb: "practice చేయండి", not a Telugu-script transliteration.
  if (prepared?.command === 'practice') {
    result = result
      .replace(/ప్రాక్టీస్(?:‌)?/gu, 'practice')
      .replace(/సాధన(?=\s*చేయండి)/gu, 'practice');
  }
  return result;
}

/** Fallback: free Google Translate scraper, one field at a time. */
async function freeTranslateBatch(fields, from, to, mode = DEFAULT_TRANSLATION_MODE) {
  const out = {};
  await Promise.all(
    Object.entries(fields).map(async ([key, value]) => {
      try {
        const useDiaryHybrid = mode === DIARY_HYBRID_MODE && from === 'en' && to === 'te';
        const prepared = useDiaryHybrid
          ? prepareDiaryHybridFallback(value)
          : { text: value, terms: [], command: null };
        const res = await freeTranslate(prepared.text, { from, to });
        if (res?.text && res.text.trim() !== '') {
          out[key] = useDiaryHybrid
            ? restoreDiaryHybridFallback(res.text.trim(), prepared)
            : res.text.trim();
        }
      } catch (err) {
        log.warn({ err: err?.message, key, from, to }, 'Free-translate fallback failed for field');
      }
    })
  );
  return out;
}

/**
 * Core: translate {key: text} from `from` to `to`.
 * Cache → skip-if-already-target → Gemini → free fallback. Never throws.
 */
async function translateBatch(fields, from, to, { mode = DEFAULT_TRANSLATION_MODE } = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v != null && String(v).trim() !== '') clean[k] = String(v).trim();
  }
  if (Object.keys(clean).length === 0) return {};

  const result = {};
  const pending = {};

  for (const [key, text] of Object.entries(clean)) {
    // Already in the target script → the "translation" is the text itself.
    if (alreadyInTarget(text, to)) {
      result[key] = text;
      continue;
    }
    const cached = cacheGet(from, to, text, mode);
    if (cached) {
      result[key] = cached;
      continue;
    }
    pending[key] = text;
  }

  if (Object.keys(pending).length === 0) return result;

  const gemini = await geminiTranslateBatch(pending, from, to, mode);
  let translated = gemini?.result || {};
  const geminiEngine = gemini?.engine || null;

  // Fill anything Gemini missed (or a total Gemini failure) via the free engine.
  const missing = {};
  for (const key of Object.keys(pending)) {
    if (!translated[key]) missing[key] = pending[key];
  }
  if (Object.keys(missing).length > 0) {
    const fallback = await freeTranslateBatch(missing, from, to, mode);
    translated = { ...translated, ...fallback };
  }

  for (const [key, value] of Object.entries(translated)) {
    if (value && value.trim() !== '') {
      result[key] = value;
      cacheSet(from, to, pending[key], value, mode);
    }
  }

  // Record engine health for each field we were asked to translate.
  for (const key of Object.keys(pending)) {
    if (!result[key]) {
      recordFailure(lastGeminiErrorMsg || 'no engine produced a translation');
    } else if (missing[key]) {
      // Filled by the free scraper (Gemini missed this key or failed entirely).
      recordSuccess('free-scraper');
    } else {
      recordSuccess(geminiEngine || 'gemini');
    }
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API (unchanged signatures — all existing callers keep working)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Translate a single English string to Telugu.
 * Returns '' on failure — never throws.
 */
export async function translateToTelugu(text) {
  if (!text || String(text).trim() === '') return '';
  const out = await translateBatch({ v: text }, 'en', 'te');
  return out.v || '';
}

/**
 * Translate multiple English fields to Telugu in one batch.
 * @param {Object} fields - { columnName: 'English text', ... }
 * @returns {Object} - { columnName: 'Telugu text', ... } (missing keys omitted)
 * Never throws.
 */
export async function translateFields(fields, options) {
  return translateBatch(fields, 'en', 'te', options);
}

/**
 * Translate multiple Telugu fields to English (diary entries authored in Telugu).
 */
export async function translateFieldsToEnglish(fields) {
  return translateBatch(fields, 'te', 'en');
}

/**
 * Detect whether free text is Telugu or English by script. Used when the caller
 * passes input_language:'auto' — teachers may type either, and trusting a
 * hardcoded flag was storing English verbatim in the Telugu column (untranslated
 * for parents). Content is the stronger signal; title is a fallback.
 */
function detectLanguage(...texts) {
  const sample = texts.map((t) => (t || '').trim()).filter(Boolean).join(' ');
  if (!sample) return 'en';
  return isMostlyTelugu(sample) ? 'te' : 'en';
}

// Namma uses the existing secondary-language fields. Detect each field
// separately because an English subject heading often precedes Kannada work.
async function kannadaDiary(title, content) {
  const original = { title, content };
  const kn = {}, en = {};
  for (const [key, text] of Object.entries(original)) {
    if (!text) continue;
    if (/[\u0c80-\u0cff]/.test(text)) kn[key] = text;
    else en[key] = text;
  }
  const [english, kannada] = await Promise.all([
    translateBatch(kn, 'kn', 'en'),
    translateBatch(en, 'en', 'kn'),
  ]);
  return {
    title: english.title || title,
    content: english.content || content,
    title_te: kn.title || kannada.title || null,
    content_te: kn.content || kannada.content || null,
  };
}

/**
 * Resolve diary title/content for storage in both English and Telugu columns.
 * Whichever language the teacher typed becomes canonical; the other column is
 * derived by translation. input_language: 'te' | 'en' forces a side;
 * 'auto' (recommended) detects it from the text so translation always runs.
 */
export async function resolveDiaryTextFields({ title, content, input_language = 'auto' }) {
  const trimmedTitle = (title || '').trim();
  const trimmedContent = (content || '').trim();
  if (input_language === 'auto-kn') return kannadaDiary(trimmedTitle, trimmedContent);

  const lang =
    input_language === 'te' || input_language === 'en'
      ? input_language
      : detectLanguage(trimmedContent, trimmedTitle);

  if (lang === 'te') {
    const title_te = trimmedTitle || null;
    const content_te = trimmedContent || null;
    let titleEn = trimmedTitle;
    let contentEn = trimmedContent;
    const en = await translateFieldsToEnglish({
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      ...(trimmedContent ? { content: trimmedContent } : {}),
    });
    if (en.title) titleEn = en.title;
    if (en.content) contentEn = en.content;
    return { title: titleEn, title_te, content: contentEn, content_te };
  }

  const te = await translateFields(
    {
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      ...(trimmedContent ? { content: trimmedContent } : {}),
    },
    { mode: DIARY_HYBRID_MODE }
  );
  const title_te = trimmedTitle ? te.title || null : null;
  const content_te = trimmedContent ? te.content || null : null;
  return { title: trimmedTitle, title_te, content: trimmedContent, content_te };
}

// ─────────────────────────────────────────────────────────────────────────────
// Health / diagnostics (for the admin translation-health endpoint)
// ─────────────────────────────────────────────────────────────────────────────

/** Cumulative in-process engine counters since the server started. */
export function getTranslationStats() {
  return {
    configuredModels: MODEL_IDS,
    geminiConfigured: isGeminiConfigured(),
    byEngine: { ...stats.byEngine },
    totalTranslated: stats.totalTranslated,
    totalFailed: stats.totalFailed,
    lastEngine: stats.lastEngine,
    lastSuccessAt: stats.lastSuccessAt,
    lastError: stats.lastError,
    lastErrorAt: stats.lastErrorAt,
    since: stats.startedAt,
  };
}

/**
 * Live probe: translate a fixed phrase and report which engine answered.
 * Bypasses the cache so it reflects the CURRENT state (e.g. quota exhausted).
 * Never throws.
 */
export async function probeTranslation() {
  const probeText = `Health check ${Date.now()}`; // unique ⇒ never cache-hits
  const started = Date.now();
  let gemini = null;
  try {
    gemini = await geminiTranslateBatch({ v: probeText }, 'en', 'te');
  } catch (err) {
    lastGeminiErrorMsg = err?.message || String(err);
  }
  const geminiOk = Boolean(gemini?.result?.v);

  let freeOk = false;
  try {
    const f = await freeTranslateBatch({ v: probeText }, 'en', 'te');
    freeOk = Boolean(f.v);
  } catch {
    freeOk = false;
  }

  const healthy = geminiOk || freeOk;
  return {
    healthy,
    degraded: !geminiOk && freeOk, // running, but only on the low-quality fallback
    gemini: {
      ok: geminiOk,
      engine: gemini?.engine || null,
      error: geminiOk ? null : lastGeminiErrorMsg,
    },
    freeFallback: { ok: freeOk },
    latencyMs: Date.now() - started,
    checkedAt: new Date().toISOString(),
  };
}
