# Local performance evidence

Measured 11 November 2026 using warm sequential Express requests and isolated PGlite fixture schools. Every row has 20 samples, nearest-rank percentiles, membership-inclusive SQL counts and maximum serialized response bytes. Timings exclude real authentication, network, production datasets, concurrent clients and pool contention. The p99 for 20 samples is the maximum observation.

| Report | p50 ms | p95 ms | p99 ms | SQL | Max bytes | Mean parser ms | Mean database ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| confirmed enrollments | 3.19 | 3.43 | 4.89 | 2 | 1864 | 0.08 | 0.62 |
| overdue library loans | 3.06 | 3.28 | 3.51 | 2 | 1054 | 0.08 | 0.52 |
| weekly teacher workload | 6.72 | 7.19 | 8.57 | 4 | 1046 | 0.08 | 4.11 |
| partial registers | 6.85 | 9.62 | 10.13 | 2 | 912 | 0.11 | 4.25 |
| fee threshold | 3.58 | 3.88 | 4.00 | 2 | 1054 | 0.10 | 0.94 |
| ledger methods | 3.25 | 3.36 | 4.83 | 2 | 1108 | 0.09 | 0.69 |
| published exam schedule | 3.70 | 3.92 | 4.08 | 2 | 991 | 0.08 | 1.09 |
| morning departures | 3.21 | 3.44 | 6.20 | 2 | 995 | 0.09 | 0.56 |
| class repeated absences | 11.98 | 13.08 | 14.50 | 3 | 992 | 0.10 | 9.36 |
| section exam comparison | 5.54 | 5.81 | 8.80 | 3 | 1256 | 0.11 | 2.85 |
| management report | 13.16 | 13.87 | 16.57 | 5 | 3275 | 0.08 | 10.41 |
| approved plan gaps | 5.30 | 5.38 | 5.41 | 3 | 1147 | 0.09 | 2.71 |
| uncovered periods | 8.25 | 9.51 | 11.56 | 5 | 982 | 0.09 | 5.64 |
| morning briefing | 17.92 | 18.69 | 21.29 | 7 | 4157 | 0.10 | 15.13 |
| approved expenses | 2.93 | 3.46 | 5.96 | 2 | 1036 | 0.08 | 0.45 |
| parent meeting brief | 14.96 | 15.15 | 15.17 | 6 | 2653 | 0.09 | 12.27 |

## Weekly workload batching

Thirty interleaved warm database samples compared seven daily calls with one weekly call. Both returned the same five assigned periods. Each daily call used two calendar reads and enabled days used an aggregate. The weekly call used two calendar reads and one aggregate. SQL fell from 19 to 3 per week, an 84.2% reduction. These database-only samples exclude HTTP membership and serialization.

- daily approach had p50 19.67 ms, p95 23.16 ms, p99 23.22 ms and 19 SQL statements.
- batch approach had p50 4.03 ms, p95 4.25 ms, p99 4.50 ms and 3 SQL statements.

All financial aggregations use PostgreSQL numeric sums and static parameterized predicates. Reports have hard list bounds. The compiler uses no result cache. The existing statement timeout is 1,500 ms and lock timeout is 250 ms. Application logs retain operation, locale, outcome, timings and rule revision while excluding raw questions, lookup values and answer payloads.

Entity resolution is timed separately on existing attendance and exam paths. The new school-wide paths have no entity-resolution SQL. SQL counts include fixture membership lookup, exclude transaction control and differ for conversation-owned calls that read/lock/save state.

No index migration was proposed. These small fixtures cannot justify production indexes. The existing library partial index on (school_id, due_date) for unreturned loans matches the new overdue predicate. Production-sized EXPLAIN (ANALYZE, BUFFERS), actual authentication/RLS, concurrent load and device/network measurements remain pending.

Reproduce with `SIC_COPILOT_WIRE_FIXTURES=/tmp/sic-wire.json npm run test:sic` from the backend and the same variable with `npm run test:jest -- --runInBand --watchman=false src/features/intelligence-compiler` from Expo. Fixtures contain invented records only.
