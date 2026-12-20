# Cycle timing evidence

Use the cycle timing report to compare the windows where work, checks, and
operator intervention were observed. The report reads a local capture and
produces Markdown or JSON. It makes no service calls.

```bash
make build-cli
node scripts/cycle-timing-report.mjs docs/reports/evidence/codex-rollout-timing-input.json
node scripts/cycle-timing-report.mjs docs/reports/evidence/codex-rollout-timing-input.json --json
npm run test:scripts -- --cache=false scripts/cycle-timing-report.test.mjs
```

## Capture contract

A capture contains `repo`, an ISO 8601 `capturedAt` with time zone, and a
`cycles` array. Give each entry an `issue` number and a `pr` object with a
distinct PR `number`. Use only evidence available by the snapshot.

| Input | Fields and source |
|---|---|
| `pr` | GitHub `createdAt`, and `mergedAt` or `closedAt` when observed. Use `state: "open"` to measure a confirmed open PR through capture. Record the exact `headSha`, and `headShas` for earlier observed heads of the same PR. |
| `comments` | Raw runstate milestone comment bodies for the issue, oldest first. The existing CLI parser associates milestones by run ID. A run contributes phase spans only when its milestones link it to this PR alone through `pr=`. |
| `events` | Scheduler event objects in journal order, scoped to this issue. A `spawned` and `exit-detected` pair on the same issue unit, slot, and PID gives a scheduler-observed agent span. If several captured PRs share an issue, use an evidenced `pr` link on each event in the pair. |
| `checks` | Each physical check or job supplies `id`, `headSha`, `name`, and `attempt` when an ID can repeat on rerun. With `timingSource: "api"`, use native `startedAt` and `completedAt`. Include `queuedAt` only if it is directly observed for that attempt. With `timingSource: "job-log"`, give the first and last timestamped log lines as the proxy endpoints. |
| `pr.mergeEligibleAt` | An independently observed timestamp when all merge gates, including readiness and any required operator action, were satisfied for the merged head. The report measures from this timestamp to `mergedAt`. |
| `interventions` | Optional recorded intervals per cycle. Each has `id`, `source`, `startedAt`, and `completedAt`. A review comment, label change, or intervention end alone supplies no duration. |

Workflow-run creation can precede check readiness. Use workflow job and
check-run records for native endpoints. Preserve missing timestamps as null
and keep log spans labeled as proxies. [GitHub Actions workflow jobs](https://docs.github.com/en/rest/actions/workflow-jobs) · [GitHub check runs](https://docs.github.com/en/rest/checks/runs)

Each row shows the sum of its distinct intervals and the union of those
intervals on the timeline. Shared check records count once in cohort totals.
Retries with distinct attempt identities count separately. Conflicting check
records and reversed intervals produce evidence warnings. Unavailable
durations remain empty in JSON. A valid interval with equal endpoints records
zero.

A cycle envelope extends from the earliest to the latest evidence endpoint.
With only PR timestamps, it is the observed PR-open interval. Scheduler
spawn-to-exit-detected timing includes polling latency and may include idle
time. Runstate phase durations are elapsed gaps between milestones. The
awaiting-merge-to-ship-done milestone span can include work after the PR merges.
Neither proxy is treated as measured agent activity or actual merge wait.

Unclassified time within each envelope is the portion outside directly
measured CI queue, CI execution, merge wait, and operator intervals.
The cohort's unclassified wall time subtracts their combined union from the
union of cycle envelopes. A gap can contribute to one cycle's unclassified
sum while overlapping measured work in another cycle. PR open time, phase
spans, scheduler-observed spans and CI log proxies are contextual and can
overlap the categorized time.

## Codex rollout replay

The sanitized capture covers PRs #1331 through #1336 linked to issues #1325
through #1330. It contains PR timestamps and the first and last timestamped
lines of 30 successful CI and Test Examples jobs tied to the final PR heads.
Post-close cleanup jobs are outside that capture. No recorded runstate
milestones, scheduler spans, authoritative check timestamps, verified merge
eligibility, or bracketed operator intervals were available for these six PRs.

| Evidence | Samples | Summed | Wall |
|---|---:|---:|---:|
| PR open | 6 | 81.93 min | 81.93 min |
| CI log spans | 30 | 89.91 min | 78.72 min |
| Unclassified within the observed envelopes | 6 | 81.93 min | 81.93 min |

The replay leaves the largest actual wait unknown. The longest single CI
log span was 15.27 minutes for **CI / test (22.23.4)** on #1335. A manual
drilldown measured from the log group header `Run make test-coverage` to the
next `Run npm run package` header. The span was 847.99 seconds on #1335 and
4,341.34 seconds summed across the six PRs. That boundary includes any
transition time between the steps.

| PR | Coverage-to-package log span |
|---|---:|
| #1331 | 822.08 s |
| #1332 | 731.25 s |
| #1333 | 468.47 s |
| #1334 | 721.71 s |
| #1335 | 847.99 s |
| #1336 | 749.84 s |

Pilot two parallel coverage shards on the same commit and runner class as
the current serial coverage job. Keep all tests, coverage rules and
required CI checks in the gate. First capture native job endpoints and the
coverage command's start and exit. Compare queue time, gate wall time and
summed runner time over repeated control and pilot runs. Adopt the split
only if it shortens measured gate wall time without reducing test or coverage
results. Queue and merge-ready tracking remain outstanding for the original
rollout. All validation for this report uses isolated inputs and
`prod_data_access=none`.

The parallel regression fixture measures 102 seconds of summed CI execution
and 60 seconds of CI wall time. It also measures the 45-second union of two
merge waits and checks that timestamp gaps and conflicting attempts stay
visible.
