import crypto from 'node:crypto';

/**
 * Middleware to ensure every curriculum request has a unique request_id
 */
export function curriculumRequestIdMiddleware(req, res, next) {
  req.requestId = req.headers['x-request-id'] || crypto.randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
}

/**
 * Standard single-object response per Section 1:
 * {
 *   "success": true,
 *   "data": {},
 *   "meta": {
 *     "request_id": "req_uuid",
 *     "timestamp": "2026-09-23T09:00:00Z"
 *   }
 * }
 */
export function sendCurriculumSuccess(res, data = {}, status = 200) {
  return res.status(status).json({
    success: true,
    data,
    meta: {
      request_id: res.req?.requestId || crypto.randomUUID(),
      timestamp: new Date().toISOString()
    }
  });
}

/**
 * Standard paginated collection response per Section 1 & Section 41:
 * {
 *   "success": true,
 *   "data": [],
 *   "meta": {
 *     "page": 1,
 *     "limit": 25,
 *     "total": 184,
 *     "has_more": true,
 *     "request_id": "req_uuid"
 *   }
 * }
 */
export function sendCurriculumPaginated(res, data = [], pagination = {}, status = 200) {
  const meta = {
    page: pagination.page !== undefined ? Number(pagination.page) : 1,
    limit: pagination.limit !== undefined ? Number(pagination.limit) : 25,
    total: pagination.total !== undefined ? Number(pagination.total) : data.length,
    has_more: Boolean(pagination.has_more),
    request_id: res.req?.requestId || crypto.randomUUID()
  };

  if (pagination.next_cursor) {
    meta.next_cursor = pagination.next_cursor;
  }

  return res.status(status).json({
    success: true,
    data,
    meta
  });
}

/**
 * Standard error response per Section 1 & Section 39:
 * {
 *   "success": false,
 *   "error": {
 *     "code": "CURRICULUM_VALIDATION_ERROR",
 *     "message": "The supplied curriculum data is invalid.",
 *     "details": [
 *       { "field": "title", "reason": "required" }
 *     ]
 *   },
 *   "meta": {
 *     "request_id": "req_uuid"
 *   }
 * }
 */
export function sendCurriculumError(res, statusCode, code, message, details = null) {
  const errorObj = {
    code,
    message
  };

  if (details) {
    errorObj.details = details;
  }

  return res.status(statusCode).json({
    success: false,
    error: errorObj,
    meta: {
      request_id: res.req?.requestId || crypto.randomUUID()
    }
  });
}
