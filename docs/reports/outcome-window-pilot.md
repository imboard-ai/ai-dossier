# Post-release outcome window pilot

The shadow pilot evaluates a fixed observation window for each opted-in change.
It consumes local plans, synthetic measurements and
[scorecard outcome evidence](model-scorecard-outcomes.md). It writes local
decision receipts with follow-up IDs for the named owner to review. It runs
with `prod_data_access=none` and has no production queries, scheduler enqueue,
notification, or rollback calls.

## Record the plan and evidence

The pilot input has three arrays, `plans`, `samples` and `incidents`. Use a
stable plan `id` for each window, an `owner`, and a `hypothesis`. Active plans
set `kind` to `downstream` or `metric`, and pin `identity` to a #1342
target with the same repository, issue, canonical run, merge SHA, and exact
release artifact. Include a numeric `baseline` and `target`, a `comparison`
of `at-least` or `at-most`, a positive `minimumObservations`, and explicit
UTC `window.startsAt` and `window.endsAt`. Choose the baseline and target on
the same scale as the evidence. Each entry in `guardrails` declares a separate
metric `series`, comparison and threshold. Use an empty array when there are
no guardrails.

For a downstream rate, use `at-least`, a baseline from zero through one, and a
target greater than zero and at most one. The scorecard evidence file supplies
the exact target's `downstream` checks. A verified check contributes one and a
failed check contributes zero. The pilot uses the latest observation of each
distinct proof reference in the window. Pending, unresolved and contradictory
latest observations cannot certify a pass. Success also requires a verified
latest check for the pinned artifact.

Product goal samples use `series: "goal"`. Guardrail samples use their declared
series. Each sample has `pilotId`, a stable observation `id`, the numeric
`value`, UTC `occurredAt` and `observedAt` times, and a shareable `proofRef`.
Identical events count once and reuse of an ID for conflicting evidence fails
validation. Give each independent sample equal weight. The pilot computes the
arithmetic mean and applies the minimum to the goal and each guardrail
independently. The synthetic product example supplies equal-weight cohorts on
a 0–100 percent scale.

For an inapplicable change, record `kind: "not-applicable"`, a `reason`, and
`proofRef` supporting the decision. That decision requires no observation
window.

## Evaluate once when due

The existing [fleet cron pattern](../../scripts/sched-fleet/README.md#cron-install)
can invoke the script directly. Pick a stable, private state directory on a
local filesystem with hard-link support. A tick before the deadline reports a
pending goal. The first tick at or after the deadline publishes one receipt.
Parallel and repeated ticks reuse it, including its follow-up ID. Keep this
directory across scheduler restarts. A different window needs a new ID.

An opt-in shadow cron entry for local fixture or approved-export paths looks
like this. The example uses the machine's current UTC clock for evaluation and
requires no credentials.

```cron
*/5 * * * * /path/to/node /path/to/repo/scripts/outcome-window.mjs --input /path/to/pilot.json --outcome-evidence /path/to/evidence.json --state-dir /path/to/private-receipts >> /path/to/outcome-window.log 2>&1
```

A decision uses occurrences and observations before `endsAt`. An occurrence
must fall in the interval from `startsAt` inclusive to `endsAt` exclusive.
The pilot requires independent verification of the exact merge and release at
the start and just before the end of the window. It records
`insufficient-evidence` when prerequisite proof is unresolved and
`insufficient-samples` when the available measurements fall below the minimum.
A sufficiently measured guardrail breach or a sufficiently measured goal worse
than its baseline yields `regression`. A measurable result that falls short of
the target yields `missed-goal`. Passing the target and guardrails yields
`success`.

A late product sample occurred during the window and was first observed at or
after the deadline. Downstream scorecard evidence records observation time
only, so the pilot reports checks captured at or after the deadline as
post-window observations. Late evidence and subsequently supplied records can
change the report's observation summaries. The closed decision and its local
follow-up remain fixed. Consumers should use the stable follow-up ID if they
record the owner's review elsewhere.

## Report seven-day incidents separately

Record incident rows with `pilotId`, `id`, `kind` as `reopened` or
`regression`, UTC event and observation times, and a `proofRef`. Seven-day
tracking starts at the first independently verified, undisputed release
observation for the exact artifact. This is the proof capture time. The actual
publication may have preceded it. The report includes incidents occurring
within the next seven days, including incidents captured after that interval.
A new incident can appear alongside a successful goal. Later re-verification
of the release preserves the original anchor. If no release proof was
available when the goal closed, newly observed release proof can start the
independent incident report.

Use an incident row with `kind: "coverage"`, `coveredFrom`, `occurredAt`
indicating the end of the reviewed interval, `observedAt`, and a
`proofRef` to attest that an export covers the entire period. The report
otherwise labels coverage as open or unknown. Counts always refer to observed
incidents, including when coverage is open or unknown.

## Synthetic replay

Run from the repository root with Node 22.23.4 or newer.

```sh
state=$(mktemp -d)
for snapshot in 2026-12-03T00:59:59Z 2026-12-03T01:00:00Z 2026-12-10T05:00:00Z; do
  node scripts/outcome-window.mjs \
    --input docs/reports/evidence/outcome-window-fixture.json \
    --outcome-evidence docs/reports/evidence/outcome-window-evidence-fixture.json \
    --state-dir "$state" --as-of "$snapshot"
done
npm run test:scripts -- --cache=false scripts/outcome-window.test.mjs
```

| Example | At close | Later observation |
| --- | --- | --- |
| Pinned CLI install and skill discovery | Success, one verified synthetic downstream check and a four-second install guardrail | One post-window downstream check, same goal decision |
| Guided product flow | Success, two equal-weight cohorts average 85% completion against a 70% baseline and 85% target. Error guardrail averages 2% against a 3% limit | One late cohort. The separate seven-day report records one reopen and one regression with full fixture coverage. |
| Docs only | Explicitly not applicable | Same applicability decision |

The fixture records fabricated proof references and measurements. The replay
does not perform an authenticated CLI install or measure real customer
behavior. Registry availability, live event collection, baseline
representativeness, actual release timing and owner follow-through remain
outside the pilot evidence.
