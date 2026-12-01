# Canonical query representation

The compiler emits a strict, versioned Zod discriminated union. Fields, intent, output and metrics depend on the selected union branch. The endpoint accepts natural-language text, an optional locale and an optional owned conversation UUID. Internal plans and resolved IDs stay on the server.

```json
{
  "version": "1.0",
  "intent": "attendance.compare_classes",
  "entity": "student",
  "filters": [{ "grade": 8 }, { "grade": 7 }],
  "time_range": { "from": "2025-10-01", "to": "2025-10-01" },
  "metric": "absent",
  "output": "comparison",
  "locale": "hi-IN"
}
```

A recorded absence list adds `limit: 50`. The parser turns relative dates into school-local absolute dates before storage. Follow-ups preserve those dates until the user supplies a new date. Date windows are inclusive, end no later than school today, and span at most 31 days. Absence counts and lists, including an absence-count comparison, use a single day.

The planner revalidates the IR and checks the registry before any school data lookup. The repository resolves class names or codes only inside the verified school and applicable academic years. Equivalent queries across languages share the operation, filters, date and metric. Locale selects the response text.

Fee queries use intent `fees.collection_summary`, entity `fee_transaction`, an empty filter tuple and output `financial_summary`. Date follow-ups preserve this intent. Class filters and class comparisons require clarification for this operation.
