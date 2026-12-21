# Quota-aware routing pilot

**Continue in shadow mode only.** One permitted fallback recovered four outcomes
in eleven matched trials. Two distinct tasks account for all four gains.
Simulated API charges increased by $6 and two outcomes consumed unpriced
subscription capacity. The fixture measures routing decisions under specified
conditions. It provides no live model quality, latency or total-cost estimate.

## Reproduce the comparison

Use Node 22.23.4 from the repository root. The runner reads local JSON and
the existing [dispatch profiles](../../scripts/sched-fleet/dispatch-profiles.json).
It never executes a profile command, requests credentials or makes a paid call.

```bash
capture=$(mktemp)
node scripts/fixtures/quota-routing.mjs > "$capture"
node scripts/quota-routing-shadow.mjs "$capture"
npm run test:scripts -- --cache=false scripts/quota-routing-shadow.test.mjs
```

The [synthetic capture generator](../../scripts/fixtures/quota-routing.mjs)
supplies tasks, trial-level capacity and attempt observations, and an
[exact-target outcome ledger](model-scorecard-outcomes.md). All identities,
quotas, proof references and charges in this example are invented. The
dossier pin is `example/workflow/full-cycle@2.4.1`. Keep the dispatch catalog
revision alongside a capture. A change to its executor or model can make a
previously matched observation unattributable.

## Design

Following [#592](https://github.com/imboard-ai/ai-dossier/issues/592), replay
both arms against the same inputs and score only supported outcomes. The unit
here is one task trial, not a batch. Both arms apply provider permissions,
the data boundary, minimum tier and availability checks. The fixed policy
uses only the requested route. The alternative considers one distinct provider
from the phase and task-class mapping after observed quota exhaustion or
provider unavailability. It checks the same restrictions again.

An explicit request stays on its chosen route. Unknown availability or
quota, a failed task and a missing capture cannot authorize a switch.
Each trial is an independent snapshot. Remaining subscription units are
never summed across snapshots or converted into dollars. This cannot
forecast fleet-wide contention within a shared quota window.

The JSON report retains requested, selected and observed executor, model,
profile and dossier version, decision reasons, retries, interventions and
evidence. Only a matching dispatch and verified outcome count as success.
See the [scorecard coverage methodology](model-scorecard-coverage-fixture.md).
First-pass success requires one actual dispatch and no intervention. A
preflight refusal consumes no dispatch. Consistency measures whether repeated
trials for a task under identical capacity observations had the same outcome.
A consistent block still counts as consistent. Singletons are excluded.

## Results

| Phase and task class | Trials | Fixed verified | Fallback verified | Fixed API USD | Fallback API USD |
|---|---:|---:|---:|---:|---:|
| Plan, routine | 5 | 0 | 2 | 1 | 1 |
| Implement, standard | 2 | 0 | 2 | 4 | 10 |
| Review, critical | 3 | 0 | 0 | 0 | 0 |
| Verify, critical | 1 | 1 | 1 | 0 | 0 |
| **Total** | **11** | **1** | **5** | **5** | **11** |

Across nine tasks, first-pass success was 0/11 versus 2/11. Consistency was
2/2 repeated groups in each arm. The candidate used two runtime retries
versus zero, with one intervention in each arm. Only the candidate used
subscription capacity, in two planning trials.

Matched API-charge coverage was 11/11 trials and 4/4 gains. Measured charges
covered 4/4 fixed and 6/6 candidate API attempts. The numerator includes paid
failures and retries, with zero API spend for no dispatch or subscription-only
attempts. Dividing by verified outcomes gives $5.00 versus $2.20. The latter
includes two subscription-backed outcomes in the denominator. This is an API
spending ratio. Actual subscription opportunity cost is unknown. Missing
pricing or unmatched observations reduce comparison coverage.

## Decision and limits

The pilot requires at least eight resolved matched trials across four tasks,
complete paired API coverage, and measured repeat consistency. These are
pilot thresholds, not statistical significance tests. A recommendation to
continue shadow evaluation requires a gain without lost verified outcomes,
lost first passes, added interventions or lower consistency. Absolute spend
is reported separately. The rule does not authorize additional spending.

Retain the current dispatch configuration. Before considering live routing,
set a spend ceiling and measure representative held-out tasks with independent
outcome evidence, subscription headroom and latency. Stop on a permission,
identity or data-boundary mismatch. No provider settings, scheduler profiles
or signed workflows have changed. Production data access was `none`.
