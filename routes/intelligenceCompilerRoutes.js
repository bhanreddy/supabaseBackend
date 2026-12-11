import { localizedErrors } from '../dist/intelligenceCompiler/responses.js';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import { emptyBody, feedbackRequest, identifier, legacyQuery, requestSchema, schoolIdSchema, version } from '../dist/intelligenceCompiler/contracts.js';
import { createConversation, deleteConversation, getConversation, listConversations, recordFeedback } from '../dist/intelligenceCompiler/conversation.js';
import { capabilities, execute } from '../dist/intelligenceCompiler/engine.js';
import { replySchema, extendedIntents, reportsV2 } from '../dist/intelligenceCompiler/wireSchema.js';
import { prepareLanguageRequest, resolveWithLanguageAssistance } from '../dist/intelligenceCompiler/languageAssistance.js';
import { reserveLanguageBudget } from '../dist/intelligenceCompiler/languageBudget.js';
import { maxVoiceBytes, teluguTranscript, teluguVoiceCost } from '../dist/intelligenceCompiler/teluguVoice.js';
import { allowed, operations } from '../dist/intelligenceCompiler/planner.js';
import { getMembership } from '../dist/intelligenceCompiler/repository.js';
import { sendSuccess } from '../utils/apiResponse.js';

const errors = {
  UNAUTHORIZED: [401, 'Sign in to use SchoolIMS Copilot.'],
  FORBIDDEN: [403, 'You do not have access to this operation.'],
  INVALID_REQUEST: [400, 'Check the request and try again.'],
  CONVERSATION_NOT_FOUND: [404, 'Start or select an active conversation.'],
  CONVERSATION_LIMIT: [409, 'Close an active conversation before opening another.'],
  ANSWER_NOT_FOUND: [404, 'This answer is no longer available for feedback.'],
  CONVERSATION_BUSY: [409, 'Wait for the current conversation request to finish.'],
  RATE_LIMITED: [429, 'Too many requests. Try again shortly.'],
  VOICE_BUDGET_EXHAUSTED: [409, 'The monthly online voice limit has been reached.'],
  VOICE_DUPLICATE: [409, 'This recording was already submitted.'],
  SERVICE_UNAVAILABLE: [503, 'SchoolIMS Copilot is temporarily unavailable.'],
};

function sendFailure(res, code) {
  const [status, error] = errors[code];
  if (status === 503) res.setHeader('Retry-After', '5');
  const localized = localizedErrors[code]?.[res.locals.sicLocale === 'te-IN' ? 0 : 1];
  return res.status(status).json({ version, code, error: res.locals.sicLocale && res.locals.sicLocale !== 'en-IN' ? localized ?? error : error });
}

const v2Intents = new Set(extendedIntents);
const uploadVoice = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxVoiceBytes + 1, files: 1, fields: 0 } }).single('audio');

function canUseTeluguVoice(membership) {
  return membership?.telugu_voice_enabled && Object.values(operations).some(operation => allowed(operation, membership));
}

function describe(conversation, membership, extended) {
  const { state, last_message_id: _lastMessage, ...metadata } = conversation;
  const visible = state && (extended || !v2Intents.has(state.intent)) && allowed(operations[state.intent], membership);
  return { ...metadata, last_intent: visible ? state.intent : null, locale: visible ? state.locale : null };
}

export function createCompilerRouter(store, { languageProvider, teluguVoiceProvider, androidWhisper = false } = {}) {
  const router = Router();
  const verified = (req, res, next) => {
    res.locals.sicLocale = ['en-IN', 'te-IN', 'hi-IN'].includes(req.body?.locale) ? req.body.locale
      : typeof req.body?.text === 'string' && /[\u0C00-\u0C7F]/u.test(req.body.text) ? 'te-IN'
        : typeof req.body?.text === 'string' && /[\u0900-\u097F]/u.test(req.body.text) ? 'hi-IN' : 'en-IN';
    res.setHeader('Cache-Control', 'private, no-store');
    const user = identifier.safeParse(req.user?.internal_id);
    const school = schoolIdSchema.safeParse(req.user?.schoolId);
    if (!user.success || !school.success || req.user.id !== user.data) return sendFailure(res, 'UNAUTHORIZED');
    if (req.staffPortalAccess || req.headers['x-staff-portal-id']
      || (req.headers['x-active-context'] && req.activeContext?.portal_type !== 'admin')
      || String(req.schoolId) !== String(school.data)) return sendFailure(res, 'FORBIDDEN');
    res.locals.sicActor = { userId: user.data, schoolId: school.data };
    return next();
  };
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (_req, res) => `${res.locals.sicActor.schoolId}:${res.locals.sicActor.userId}`,
    handler: (_req, res) => sendFailure(res, 'RATE_LIMITED'),
  });
  const handle = (bodySchema, run, afterTransaction) => [verified, limiter, async (req, res) => {
    const parsed = bodySchema?.safeParse(req.body);
    const id = req.params.id;
    if ((parsed && !parsed.success) || !legacyQuery.safeParse(req.query).success
      || (id !== undefined && !identifier.safeParse(id).success)) return sendFailure(res, 'INVALID_REQUEST');
    const actor = res.locals.sicActor;
    const start = performance.now();
    const extended = req.get('Accept') === reportsV2;
    const idempotency = identifier.safeParse(req.get('Idempotency-Key'));
    try {
      let result = await store.transaction(async (db) => {
        const membership = await getMembership(db, actor);
        if (!membership) return { error: 'FORBIDDEN' };
        return run(db, actor, membership, id, parsed?.data, extended, idempotency.data);
      });
      if (afterTransaction) result = await afterTransaction(result, actor);
      req.log?.info({
        event: 'sic_request', school_id: actor.schoolId,
        intent: result.data?.intent, locale: result.data?.locale, outcome: result.error ?? result.data?.status ?? 'ok',
        clarification: result.data?.code, rule_revision: result.data?.answer?.rule?.revision, execution: result.data?.execution, route_ms: performance.now() - start,
      }, 'SIC request');
      if (result.error) return sendFailure(res, result.error);
      return sendSuccess(res, actor.schoolId, result.data, result.status);
    } catch (error) {
      req.log?.warn({ event: 'sic_failure', school_id: actor.schoolId, sqlstate: /^[0-9A-Z]{5}$/.test(error?.code) ? error.code : undefined }, 'SIC execution failed');
      return sendFailure(res, error?.code === '55P03' ? 'CONVERSATION_BUSY' : 'SERVICE_UNAVAILABLE');
    }
  }];

  router.get('/capabilities', ...handle(null, (_db, _actor, membership, _id, _body, extended) => ({
    data: { ...capabilities(membership, extended), ...(extended ? {
      android_whisper: androidWhisper && membership.android_whisper_enabled,
      language_assistance: !!languageProvider && membership.language_assistance_enabled,
      telugu_voice: !!teluguVoiceProvider && !!canUseTeluguVoice(membership),
    } : {}) },
  })));
  router.post('/voice/transcribe', verified, limiter, async (req, res) => {
    const requestId = identifier.safeParse(req.get('Idempotency-Key'));
    const actor = res.locals.sicActor;
    if (!legacyQuery.safeParse(req.query).success || !requestId.success || !req.is('multipart/form-data')) {
      return sendFailure(res, 'INVALID_REQUEST');
    }
    if (!teluguVoiceProvider || req.get('Accept') !== reportsV2) return sendFailure(res, 'FORBIDDEN');
    try {
      const membership = await store.transaction(db => getMembership(db, actor));
      if (!canUseTeluguVoice(membership)) return sendFailure(res, 'FORBIDDEN');
      const invalidUpload = await new Promise(resolve => uploadVoice(req, res, resolve));
      const wav = req.file?.buffer;
      const cost = !invalidUpload && wav && teluguVoiceCost(wav);
      if (res.destroyed) return;
      if (!cost) return sendFailure(res, 'INVALID_REQUEST');

      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        const reservation = await store.transaction(db => reserveLanguageBudget(db, actor.userId, requestId.data, cost));
        if (controller.signal.aborted) return;
        if (reservation !== 'reserved') return sendFailure(res, reservation === 'duplicate' ? 'VOICE_DUPLICATE' : 'VOICE_BUDGET_EXHAUSTED');
        const started = performance.now();
        const result = teluguTranscript.safeParse({ transcript: await teluguVoiceProvider(wav, controller.signal) });
        if (controller.signal.aborted) return;
        req.log?.info({ event: 'sic_telugu_voice', outcome: result.success ? 'ok' : 'unavailable', provider_ms: performance.now() - started });
        if (!result.success) return sendFailure(res, 'SERVICE_UNAVAILABLE');
        return sendSuccess(res, actor.schoolId, { transcript: result.data.transcript, locale: 'te-IN' });
      } finally {
        res.off('close', cancel);
      }
    } catch {
      req.log?.warn({ event: 'sic_telugu_voice', outcome: 'failed' });
      if (!res.destroyed) return sendFailure(res, 'SERVICE_UNAVAILABLE');
    } finally {
      req.file?.buffer.fill(0);
    }
  });
  router.post('/conversations', ...handle(emptyBody, async (db, actor, membership, _id, _body, extended) => {
    const row = await createConversation(db, actor);
    return row ? { data: describe(row, membership, extended), status: 201 } : { error: 'CONVERSATION_LIMIT' };
  }));
  router.get('/conversations', ...handle(null, async (db, actor, membership, _id, _body, extended) => ({
    data: { items: (await listConversations(db, actor)).map(row => describe(row, membership, extended)) },
  })));
  router.get('/conversations/:id', ...handle(null, async (db, actor, membership, id, _body, extended) => {
    const row = await getConversation(db, actor, id);
    return row ? { data: describe(row, membership, extended) } : { error: 'CONVERSATION_NOT_FOUND' };
  }));
  router.delete('/conversations/:id', ...handle(null, async (db, actor, _membership, id) =>
    await deleteConversation(db, actor, id) ? { data: { deleted: true } } : { error: 'CONVERSATION_NOT_FOUND' }));
  router.post('/feedback', ...handle(feedbackRequest, async (db, actor, _membership, _id, input) =>
    await recordFeedback(db, actor, input.conversation_id, input.message_id, input.rating)
      ? { data: { recorded: true } } : { error: 'ANSWER_NOT_FOUND' }));
  const validateReply = data => 'error' in data ? data : { data: { ...replySchema.parse(data), execution: data.execution } };
  router.post('/query', ...handle(requestSchema, async (db, actor, membership, _id, input, extended, requestId) => {
    const data = await execute(db, actor, membership, input, { extended });
    const reply = validateReply(data);
    if (!languageProvider || !membership.language_assistance_enabled || !extended || !requestId || !input.conversation_id
      || data.status !== 'clarification' || data.code !== 'unsupported' || data.suggestion) return reply;
    const request = prepareLanguageRequest(input.text, membership.today, data.locale, membership);
    if (!request) return reply;
    const conversation = await getConversation(db, actor, input.conversation_id);
    return conversation ? { ...reply, assistance: {
      request, input, requestId, today: membership.today, expectedMessageId: conversation.last_message_id,
    } } : reply;
  }, async (reply, actor) => {
    if (!reply.assistance) return reply;
    const { request, input, requestId, today, expectedMessageId } = reply.assistance;
    const resolved = await resolveWithLanguageAssistance(store, languageProvider, actor.userId, requestId, request);
    if (!resolved) return reply;
    return store.transaction(async db => {
      const membership = await getMembership(db, actor);
      if (!membership) return { error: 'FORBIDDEN' };
      if (!membership.language_assistance_enabled || membership.today !== today) return reply;
      const data = await execute(db, actor, membership, input, { extended: true, resolved, expectedMessageId });
      return validateReply(data);
    });
  }));
  return router;
}
