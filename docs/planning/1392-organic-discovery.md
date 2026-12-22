# First-use discovery audit (#1392)

## Problem
Which developer tasks have usable landing pages, and where does evidence of organic discovery end?

## Acceptance Criteria
- [ ] AC1 Map five unbranded tasks to landing pages, including sharing a skill across Claude Code and Codex and verifying a skill before use. Record links, page titles, canonical URLs, crawlability and the next action on each built page.
- [ ] AC2 Separate page facts from observed discovery. Record source, date window and coverage for any authorized query or referral data. Mark missing access unknown. Avoid inferring demand from rankings or npm downloads.
- [ ] AC3 Use a local build and a broken-link or missing-page fixture to demonstrate the audit catches a dead end. Return a ranked list of gaps and one testable first intervention.

## Approach
1. Inspect README, homepage, guide HTML, sitemap and robots directives for five tasks.
2. Check #985, #987 and #1037 for coverage, preserving unknowns.
3. Exercise a missing destination and rank interventions by evidence.

## Reachability Evidence
N/A — no new reachable state. A reader follows existing links to static guides. Production checks skipped (`prod_data_access=none`).

## Predicted Files
- `docs/reports/evidence/1392-organic-discovery.md` — record findings and a repeatable local check.

## Reusable Code
- `website/scripts/check-links.mjs` — run against dist and a temporary broken link.
- `website/scripts/check-canonical.mjs` — confirm the production host.

## Risk Areas
- Preserve the ledger's missing rank semantics (agent traps #993). A sitemap entry cannot prove indexing.
- Keep the operator report outside the public docs build.

## Test Scope
- Build Astro, run website tests and all three existing site checks, then demonstrate rejection of a missing guide.

## Open Questions
None.

## Visual Review
- [x] Not required. No UI change.

## Base Branch
`main`
