# Measure first verification in guided sessions

The [weekly adoption ledger](https://github.com/imboard-ai/ai-dossier/issues/985)
accepts an optional aggregate from facilitated runs of the
[verification demo](verify-signed-skill.md). No tracking is added to the site or CLI.
Keep general website traffic with #987 and registry accounts and pulls with #986.
Downloads include automation and do not show a successful run.

## Tally with permission

Ask before observing. A participant can decline without affecting the demo.
Increment anonymous counters directly. Never keep individual records,
identifiers, prompts, credentials, repository names or screenshots.
Choose the first route used (readme, homepage, registry, guide or unknown)
and the agent the participant intends to use (codex, claude-code, none or unknown).
The demo itself requires no agent.

- **Visits** count sessions opening that entry point, once per session.
- **Starts** count sessions beginning the demo by pasting or typing the block.
- **Copies** count clicks on the demo block's copy button, including repeats.
  A manual selection is not a click. Use null when no button or observation is available.
- **Confirmed** counts voluntary first-success yes answers to the question at
  the end of the demo, once per session. A click, an install or exit zero alone cannot qualify.

Use null for unmeasured stages and zero only for observed zero. These are
self-selected, self-reported sessions. Repeat participants, missing answers,
different group sizes and changes in facilitation can shift the counts.
Do not infer unique people, abandonment or conversion rates from the differences.

## Compare consecutive weeks

1. Close the Monday through Sunday UTC tally. Before the Monday 07:00 UTC
   workflow, set the Actions repository secret `VERIFICATION_WEEK` to JSON
   like this synthetic example for the run on 2026-12-21. Include one row per
   observed route and agent pair. The secret masks raw input in logs. Validated totals are public. Only supply aggregates suitable for public release.

   ```json
   {"week":"2026-12-14","rows":[{"entry":"guide","agent":"none","visits":8,"starts":6,"copies":null,"confirmed":3}]}
   ```

2. Check the weekly comment on #985. For the next Monday use week
   `2026-12-21`. Four confirmations for the same pair will show `4 (+1)`.
   Only the preceding ledger with the immediately preceding week gives a delta.
   Missing, invalid or stale input shows unavailable. No provider credentials are needed.
3. Reproduce the comparison offline with
   `npx vitest run scripts/adoption-funnel.test.mjs` after installing dependencies.
   To disable, stop tallying and remove the secret. Existing public comments remain.

For the #1369 flow, follow the signed skill challenge link from the README or homepage,
or the verification link from registry details or a guide. Keep the original
entry even after a redirect. The ai-dossier.dev walkthrough has no demo copy button, so
record copies as null there. On other renderers, count observed demo copy clicks. Installer and registry command clicks do not count.
The start is still the participant beginning the demo block. Recheck these
paths on the built site and production after navigation changes.

## Optional self-service evidence

For the same reporting window, the workflow accepts a separate
`SELF_SERVICE_WEEK` Actions secret. Leave it unset to preserve the original
ledger. This synthetic input shows five anonymous successes and an unmeasured
outcome.

```json
{"week":"2026-12-14","rows":[
  {"route":"guide","cohort":"organic","source":"anonymous","unit":"submission","stage":"verification","count":5,"coverage":"partial"},
  {"route":"guide","cohort":"organic","source":"anonymous","unit":"submission","stage":"useful-task","count":null,"coverage":"unknown"}
]}
```

- Use the route names above. Separate organic, facilitated and paid cohorts.
  Assign each observation once. Exclude sessions already in the guided tally.
- Use `exposure` for seeing the entry, `start` for beginning the demo,
  `verification` for reporting successful verification and `useful-task` for
  reporting completion of a real task. Downloads, including automated ones,
  establish none of these. Never infer one stage from another.
- Anonymous submissions can repeat. Five successes could come from one
  person and cannot meet a five-person goal. Use source
  `eligible-deduplicated` with unit `person` only when the evidence provider
  explicitly attests both eligibility and deduplication for the reported
  scope. The ledger cannot verify that assertion. Never sum across rows or
  weeks to establish distinct people. Require one attestation covering the
  goal's entire scope and qualifying outcome.
- Coverage describes observation of that stage in the stated group. Use
  `complete` for all, `partial` for a subset and `unknown` when unclear.
  Omit declined responses. Use null when unmeasured, including when everyone
  declines, and zero only for an observed zero. Counts are nonnegative safe
  integers. Do not compute conversion rates from opt-in data.

Supply 1–100 rows with one row per route, cohort, source and stage. Stale
weeks, duplicate keys across rows, unexpected fields or invalid values make
the entire section unavailable. Only validated aggregates become public.
