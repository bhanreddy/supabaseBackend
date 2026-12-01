import { localizedErrors } from '../dist/intelligenceCompiler/responses.js';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { emptyBody, feedbackRequest, identifier, legacyQuery, requestSchema, schoolIdSchema, version } from '../dist/intelligenceCompiler/contracts.js';
import { createConversation, deleteConversation, getConversation, listConversations, recordFeedback } from '../dist/intelligenceCompiler/conversation.js';
import { capabilities, execute } from '../dist/intelligenceCompiler/engine.js';
import { replySchema } from '../dist/intelligenceCompiler/wireSchema.js';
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
  SERVICE_UNAVAILABLE: [503, 'SchoolIMS Copilot is temporarily unavailable.'],
};

function sendFailure(res, code) {
  const [status, error] = errors[code];
  if (status === 503) res.setHeader('Retry-After', '5');
  const localized = localizedErrors[code]?.[res.locals.sicLocale === 'te-IN' ? 0 : 1];
  return res.status(status).json({ version, code, error: res.locals.sicLocale && res.locals.sicLocale !== 'en-IN' ? localized ?? error : error });
}

function describe(conversation, membership) {
  const { state, ...metadata } = conversation;
  const visible = state && allowed(operations[state.intent], membership);
  return { ...metadata, last_intent: visible ? state.intent : null, locale: visible ? state.locale : null };
}

export function createCompilerRouter(store) {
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
  const handle = (bodySchema, run) => [verified, limiter, async (req, res) => {
    const parsed = bodySchema?.safeParse(req.body);
    const id = req.params.id;
    if ((parsed && !parsed.success) || !legacyQuery.safeParse(req.query).success
      || (id !== undefined && !identifier.safeParse(id).success)) return sendFailure(res, 'INVALID_REQUEST');
    const actor = res.locals.sicActor;
    const start = performance.now();
    try {
      const result = await store.transaction(async (db) => {
        const membership = await getMembership(db, actor);
        if (!membership) return { error: 'FORBIDDEN' };
        return run(db, actor, membership, id, parsed?.data);
      });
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

  router.get('/capabilities', ...handle(null, (_db, _actor, membership) => ({ data: capabilities(membership) })));
  router.post('/conversations', ...handle(emptyBody, async (db, actor, membership) => {
    const row = await createConversation(db, actor);
    return row ? { data: describe(row, membership), status: 201 } : { error: 'CONVERSATION_LIMIT' };
  }));
  router.get('/conversations', ...handle(null, async (db, actor, membership) => ({
    data: { items: (await listConversations(db, actor)).map(row => describe(row, membership)) },
  })));
  router.get('/conversations/:id', ...handle(null, async (db, actor, membership, id) => {
    const row = await getConversation(db, actor, id);
    return row ? { data: describe(row, membership) } : { error: 'CONVERSATION_NOT_FOUND' };
  }));
  router.delete('/conversations/:id', ...handle(null, async (db, actor, _membership, id) =>
    await deleteConversation(db, actor, id) ? { data: { deleted: true } } : { error: 'CONVERSATION_NOT_FOUND' }));
  router.post('/feedback', ...handle(feedbackRequest, async (db, actor, _membership, _id, input) =>
    await recordFeedback(db, actor, input.conversation_id, input.message_id, input.rating)
      ? { data: { recorded: true } } : { error: 'ANSWER_NOT_FOUND' }));
  router.post('/query', ...handle(requestSchema, async (db, actor, membership, _id, input) => {
    const data = await execute(db, actor, membership, input);
    return 'error' in data ? data : { data: { ...replySchema.parse(data), execution: data.execution } };
  }));
  return router;
}
