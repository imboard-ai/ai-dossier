## Problem
The weekly #985 workflow has guided reports and download signals only.
## Acceptance Criteria
- [ ] Specify an optional dated aggregate with route, cohort, source, observation unit, stage, count or unknown, and coverage. Keep organic, facilitated and paid cohorts separate. Preserve older ledger output when input is absent.
- [ ] Distinguish exposure, start, verification and useful task completion. Permit distinct people only when the evidence source attests eligibility and deduplication. Never sum anonymous submissions into people.
- [ ] Run offline tests for missing week, measured zero, malformed data, duplicate rows, repeat submissions, declined responses and automated downloads. Show that five anonymous successes do not close the goal. No live reporting.
## Predicted Files
scripts/{verification-week,adoption-funnel,adoption-funnel.test}.mjs, .github/workflows/adoption-funnel.yml and docs/how-to/measure-first-verification.md
## Approach
Pass an optional secret to run, validate the prior UTC week and closed aggregate fields before rendering independent rows. No cross-row sums. Trace from workflow to renderLedger offline.
## Test Scope
Synthetic Vitest cases for missing, unknown, zero, duplicates, repeat reports, declined answers, downloads, invalid attestations and old output.

## Risk Areas
The adoption-funnel:v1 marker must preserve existing field types. Keep rank and guided fields unchanged, and preserve chronological bot comment pagination for week comparisons.
