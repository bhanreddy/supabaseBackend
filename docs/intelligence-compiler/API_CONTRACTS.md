# API contracts

SIC uses the existing `/api/v1/intelligence` prefix and the SchoolIMS success envelope. The older Intelligence endpoints retain their separate contract. Enable SIC with `SIC_ENABLED=true` after applying the conversation migration and building the TypeScript code.

| Method and path | Contract |
| --- | --- |
| `GET /capabilities` | Version, permitted intents, locale examples, report descriptions and source tables where available, and context TTL |
| `POST /conversations` | Empty object creates an owned session and returns 201 |
| `GET /conversations` | Lists up to ten active owned sessions with timestamps and last permitted intent |
| `GET /conversations/:id` | Active owned conversation metadata |
| `DELETE /conversations/:id` | Closes and removes the caller's conversation context |
| `POST /feedback` | Records a helpful or unhelpful rating for the latest answer in an owned active conversation |
| `POST /query` | Compiles and executes the question. An omitted conversation UUID gives a stateless turn. |

Example request body.

```json
{
  "text": "How many students were absent yesterday?",
  "locale": "en-IN",
  "conversation_id": "00000000-0000-4000-8000-000000000001"
}
```

Successful requests return a version, message ID, locale, localized text and status. An answer adds intent, typed result, optional bar-chart data, source module, date range, record count, retrieval timestamp, calculation revision and timing. New composite answers carry a source for each included section, with its own date range and record count. Student and document lookup terms stay out of persisted context. A clarification instead includes a reason code and may include a spelling suggestion. It leaves the last successful state intact.

Transport errors use 400 or 413 for bad input, 401 for missing identity, 403 for denied permissions, 404 for missing sessions, 409 for busy or capped sessions, 429 for rate limits and 503 for unavailable execution. Responses use a compact JSON payload. Streaming remains pending. Feedback requires `conversation_id`, `message_id` and `rating`. The allowed ratings are `helpful` and `unhelpful`. The server keeps the latest rating until the next answer or expiration.


## Runtime contract validation, 11 November 2026

The backend validates every query reply inside its transaction through `wireSchema.ts`. Expo validates the same schema before rendering. Each operation maps to its permitted output format. Both worktrees carry identical transport-independent schemas, checked by `contract.test.js`. A mismatched operation/answer shape fails validation. Source metadata now includes tables and localized live-record freshness limitations. New card dimensions remain optional in the client schema so older deployed replies can still render.

The current registry contains 45 operations. Added outputs are `overdue_library_loans` and `enrollment_comparison`. Existing outputs gain register marked/missing counts, school fee minimum_due, optional ledger on payment-method groups, and workload calendar/scheduled-day coverage. Enrollment comparison includes separate current and previous sources.
