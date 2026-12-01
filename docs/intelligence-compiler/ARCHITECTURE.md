# SchoolIMS Intelligence Compiler

SIC extends the existing Express Intelligence router and uses the existing Supabase PostgreSQL pool. The older student-insight endpoints keep their existing contract. SIC accepts natural language and executes fixed, read-only school data operations. Only SIC conversation metadata can be written.

```mermaid
flowchart LR
  Text --> Tokens --> Grammar --> IR --> Planner --> Repository
  Membership --> Planner
  Context --> Grammar
  Repository --> Results --> Templates
  Results --> Context
```

## Initial implementation plan

1. Implement strict TypeScript contracts and a token grammar, then verify canonical English attendance queries and follow-ups.
2. Add fresh membership checks, school-scoped attendance SQL, and short-lived conversation storage. Exercise the router and SQL with two schools in a local PostgreSQL test database.
3. Add Telugu and Hindi grammar and templates, then build the existing Expo principal-facing entry point. Verify voice availability at runtime and gate the feature pending release checks.

Use the repository's Zod and PostgreSQL clients. Compile SIC to ESM for the existing Node 20.18 runtime. The production switch is `SIC_ENABLED=true`, and activation requires the conversation migration. Revert activation by disabling the switch.

Assume the existing daily marks are the authority for **recorded attendance**, including partial recording on the current day. Defer metrics that require verified enrollment coverage, working-day exclusions, payment settlement rules or document access policies.

## Parser choice

Use a table-driven, full-consumption token grammar with typed nonterminals. The supported language is small, forms are explicit, and shared typed slots avoid duplicating date and class parsing. Chevrotain would add grammar analysis, diagnostics and CST tooling, with a new runtime dependency and a separate multilingual lexing design. A generated PEG parser would add a build step and ordered-choice semantics that can hide ambiguity unless alternatives are evaluated explicitly. Reassess Chevrotain when the grammar needs nested expressions or several independently composable clauses.
