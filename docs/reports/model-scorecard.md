# Model Scorecard

Generated: 2026-12-30T21:41:59.864Z | Window: 2026-11-30 → 2026-12-30

Cost, quality, and speed per LLM, joined from runstate trails (GitHub), `runs.jsonl`
(token/cost telemetry), and `events.jsonl` (dispatch tier, stall/escalation counts).
Regenerate with `npm run scorecard -- --days 30`. See #566.

**`n` is a confidence column, not a metric** — a row with `n=1` is one data point, not
a trend. Read `cost/delivered` and `delivery rate` alongside `n`, never alone.

## Per model × repo × tier

| Model | Repo | Tier | Agent CLI | n | Delivered | Delivery rate | AC met | Cost/delivered | Median API-min | Median wall-clock-min | Review fixed/issue | Stalls | Escalations | Unverified exits |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `<unknown>` | imboard-ai/ai-dossier | <unknown> | unknown | 11 | 11 | 100% | 100% (n=10) | N/A | N/A | 24.9 | 5.1 (n=10) | 0 | 0 | 0 |
| `<unknown>` | imboard-ai/imboard-monorepo | <unknown> | unknown | 13 | 9 | 69% | 100% (n=1) | N/A | N/A | 92.7 | 5.0 (n=6) | 0 | 0 | 0 |
| `<unknown>` | imboard-ai/imboard-monorepo | strong | claude | 1 | 0 | 0% | 100% (n=1) | N/A | N/A | N/A | 51.0 (n=1) | 0 | 0 | 0 |
| `claude-haiku-5-5` | imboard-ai/imboard-monorepo | mechanical | claude | 2 | 2 | 100% | 100% (n=2) | $84.783 (n=1) | 249.0 | 248.5 | 52.0 (n=2) | 1 (0.50/issue) | 1 (0.50/issue) | 1 (0.50/issue) |
| `claude-opus-5-5` | imboard-ai/ai-dossier | <unknown> | unknown | 12 | 11 | 92% | 100% (n=9) | N/A | N/A | 79.3 | 19.9 (n=12) | 0 | 0 | 0 |
| `claude-opus-5-5` | imboard-ai/imboard-monorepo | <unknown> | unknown | 58 | 40 | 69% | 97% (n=20) | N/A | N/A | 135.6 | 13.8 (n=56) | 0 | 0 | 0 |
| `claude-opus-5-5` | imboard-ai/imboard-monorepo | strong | claude | 6 | 1 | 17% | 96% (n=6) | $46.101 (n=1) | 134.1 | 132.0 | 29.8 (n=6) | 0 | 0 | 0 |
| `claude-opus-5-5,claude-haiku-5-5` | imboard-ai/imboard-monorepo | mechanical | claude | 7 | 7 | 100% | 100% (n=7) | $78.117 (n=7) | 209.0 | 208.2 | 27.9 (n=7) | 0 | 0 | 0 |
| `claude-opus-5-5,claude-haiku-5-5` | imboard-ai/imboard-monorepo | strong | claude | 2 | 1 | 50% | 80% (n=2) | $101.221 (n=1) | 365.6 | 497.9 | 15.0 (n=2) | 0 | 0 | 0 |
| `claude-opus-5-5,claude-haiku-5-5,claude-sonnet-5-5` | imboard-ai/imboard-monorepo | strong | claude | 1 | 1 | 100% | 100% (n=1) | $38.729 (n=1) | 376.1 | 373.2 | 19.0 (n=1) | 0 | 0 | 0 |
| `claude-opus-5-6` | imboard-ai/ai-dossier | <unknown> | unknown | 4 | 2 | 50% | 69% (n=4) | N/A | N/A | 596.2 | 17.8 (n=4) | 0 | 0 | 0 |
| `claude-opus-5-6` | imboard-ai/imboard-monorepo | <unknown> | unknown | 96 | 85 | 89% | 94% (n=55) | N/A | N/A | 152.4 | 12.1 (n=83) | 0 | 0 | 0 |
| `claude-opus-5-6` | imboard-ai/imboard-monorepo | strong | claude | 2 | 0 | 0% | 100% (n=2) | N/A | N/A | N/A | 66.0 (n=2) | 1 (0.50/issue) | 2 (1.00/issue) | 2 (1.00/issue) |
| `claude-opus-5-6,claude-haiku-5-5` | imboard-ai/imboard-monorepo | mechanical | claude | 1 | 1 | 100% | 100% (n=1) | N/A | 274.7 | 1155.2 | 30.0 (n=1) | 1 (1.00/issue) | 2 (2.00/issue) | 2 (2.00/issue) |
| `claude-sonnet-5-5,claude-opus-5-5` | imboard-ai/imboard-monorepo | mid | claude | 1 | 0 | 0% | N/A | N/A | N/A | N/A | 6.0 (n=1) | 0 | 0 | 0 |
| `codex` | imboard-ai/ai-dossier | <unknown> | unknown | 7 | 7 | 100% | 100% (n=5) | N/A | N/A | 23.0 | 11.1 (n=7) | 0 | 0 | 0 |
| `gpt-5.6-terra` | imboard-ai/ai-dossier | <unknown> | unknown | 1 | 1 | 100% | 100% (n=1) | N/A | N/A | 17.1 | 2.0 (n=1) | 0 | 0 | 0 |
| `gpt-6` | imboard-ai/ai-dossier | <unknown> | unknown | 10 | 10 | 100% | 100% (n=10) | N/A | N/A | 24.6 | 6.3 (n=10) | 0 | 0 | 0 |
| `gpt-6-astra` | imboard-ai/imboard-monorepo | strong | opencode | 1 | 0 | 0% | 100% (n=1) | N/A | N/A | N/A | 14.0 (n=1) | 2 (2.00/issue) | 3 (3.00/issue) | 3 (3.00/issue) |
| `gpt-6-luna` | imboard-ai/imboard-monorepo | <unknown> | unknown | 1 | 0 | 0% | N/A | N/A | N/A | N/A | N/A | 0 | 0 | 0 |
| `gpt-6.1-sol` | imboard-ai/imboard-monorepo | <unknown> | unknown | 1 | 0 | 0% | N/A | N/A | N/A | N/A | N/A | 0 | 0 | 0 |
| `gpt-6.2-sol` | imboard-ai/ai-dossier | <unknown> | unknown | 13 | 13 | 100% | N/A | N/A | N/A | 69.9 | 2.1 (n=13) | 0 | 0 | 0 |
| `opus` | imboard-ai/imboard-monorepo | <unknown> | unknown | 1 | 1 | 100% | 100% (n=1) | N/A | N/A | 40.3 | 8.0 (n=1) | 0 | 0 | 0 |

## Totals per model (all repos/tiers)

One row per model, with the gateways it was served through as `↳` sub-rows whenever
there is more than one — the fold that makes the model row readable would otherwise
hide a gateway costing more or delivering less than the same weights elsewhere.

Billable tokens count **uncached input + cache-creation + cache-read + output** — cache
reads are billed and, on this fleet, are the dominant term (issue #540: 262 uncached vs
13.4M cache-read). That is the same total `batch-pilot-2-execution.md` §13 publishes.

| Model | Provider | Agent CLI | n | Delivered | Delivery rate | Δ vs prev | AC met | Cost/delivered | Billable tokens/delivered | Median API-min | Median wall-clock-min | Review fixed/issue | Stalls | Escalations | Unverified exits |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `<unknown>` | direct | claude | 25 | 20 | 80% | +67pt | 100% (n=12) | N/A | N/A | N/A | 47.3 | 7.8 (n=17) | 0 | 0 | 0 |
| `claude-haiku-5-5` | direct | claude | 2 | 2 | 100% | — | 100% (n=2) | $84.783 (n=1) | 199,351,837 (n=2) | 249.0 | 248.5 | 52.0 (n=2) | 1 (0.50/issue) | 1 (0.50/issue) | 1 (0.50/issue) |
| `claude-opus-5-5` | direct | claude | 76 | 52 | 68% | -28pt | 98% (n=35) | $46.101 (n=1) | 81,089,013 (n=1) | 134.1 | 115.0 | 16.1 (n=74) | 0 | 0 | 0 |
| `claude-opus-5-5,claude-haiku-5-5` | direct | claude | 9 | 8 | 89% | — | 97% (n=9) | $81.005 (n=8) | 125,595,594 (n=8) | 214.2 | 226.7 | 25.0 (n=9) | 0 | 0 | 0 |
| `claude-opus-5-5,claude-haiku-5-5,claude-sonnet-5-5` | direct | claude | 1 | 1 | 100% | — | 100% (n=1) | $38.729 (n=1) | 96,228,665 (n=1) | 376.1 | 373.2 | 19.0 (n=1) | 0 | 0 | 0 |
| `claude-opus-5-6` | direct | claude | 102 | 87 | 85% | — | 92% (n=61) | N/A | N/A | N/A | 152.4 | 13.6 (n=89) | 1 (0.01/issue) | 2 (0.02/issue) | 2 (0.02/issue) |
| `claude-opus-5-6,claude-haiku-5-5` | direct | claude | 1 | 1 | 100% | — | 100% (n=1) | N/A | 251,313,878 (n=1) | 274.7 | 1155.2 | 30.0 (n=1) | 1 (1.00/issue) | 2 (2.00/issue) | 2 (2.00/issue) |
| `claude-sonnet-5-5,claude-opus-5-5` | direct | claude | 1 | 0 | 0% | — | N/A | N/A | N/A | N/A | N/A | 6.0 (n=1) | 0 | 0 | 0 |
| `codex` | direct | unknown | 7 | 7 | 100% | — | 100% (n=5) | N/A | N/A | N/A | 23.0 | 11.1 (n=7) | 0 | 0 | 0 |
| `gpt-5.6-terra` | openai | unknown | 1 | 1 | 100% | +32pt | 100% (n=1) | N/A | N/A | N/A | 17.1 | 2.0 (n=1) | 0 | 0 | 0 |
| `gpt-6` | direct | unknown | 10 | 10 | 100% | — | 100% (n=10) | N/A | N/A | N/A | 24.6 | 6.3 (n=10) | 0 | 0 | 0 |
| `gpt-6-astra` | openai | opencode | 1 | 0 | 0% | -100pt | 100% (n=1) | N/A | N/A | N/A | N/A | 14.0 (n=1) | 2 (2.00/issue) | 3 (3.00/issue) | 3 (3.00/issue) |
| `gpt-6-luna` | openai | unknown | 1 | 0 | 0% | -80pt | N/A | N/A | N/A | N/A | N/A | N/A | 0 | 0 | 0 |
| `gpt-6.1-sol` | openai | unknown | 1 | 0 | 0% | -100pt | N/A | N/A | N/A | N/A | N/A | N/A | 0 | 0 | 0 |
| `gpt-6.2-sol` | direct | unknown | 13 | 13 | 100% | — | N/A | N/A | N/A | N/A | 69.9 | 2.1 (n=13) | 0 | 0 | 0 |
| `opus` | direct | unknown | 1 | 1 | 100% | — | 100% (n=1) | N/A | N/A | N/A | 40.3 | 8.0 (n=1) | 0 | 0 | 0 |
| **TOTAL** | — | claude,opencode | 252 | 203 | 81% | — | 95% (n=139) | $74.332 (n=11) | 140,930,768 (n=13) | 233.4 | 126.9 | 13.7 (n=227) | 5 (0.02/issue) | 8 (0.03/issue) | 8 (0.03/issue) |

## Attribution coverage by repository

The denominator is scored issues in the selected window. Each issue counts once,
including resumed runs. The issue’s dispatch history through the snapshot contributes
to its coverage. Actual models come from agent results, with a milestone as evidence
for one attempt. Executor and tier require recorded labels. Each evidenced dispatch
must have a label or measurement for an issue to count as covered for that field.
Billable usage requires all four token counters for every evidenced dispatch.

| Repository | Actual model | Executor | Tier | Billable usage | Reported cost | Comparison |
|---|---|---|---|---|---|---|
| imboard-ai/ai-dossier | 47/58 (81%) | 0/58 (0%) | 0/58 (0%) | 0/58 (0%) | 0/58 (0%) | Incomplete |
| imboard-ai/imboard-monorepo | 174/194 (90%) | 24/194 (12%) | 24/194 (12%) | 24/194 (12%) | 18/194 (9%) | Incomplete |

| Repository | Known zero USD | Missing USD | Unsupported USD | Estimated USD only | Partial USD | Reported USD subtotal | Estimated USD subtotal |
|---|---:|---:|---:|---:|---:|---:|---:|
| imboard-ai/ai-dossier | 0 | 58 | 0 | 0 | 0 | N/A | N/A |
| imboard-ai/imboard-monorepo | 0 | 172 | 1 | 0 | 3 | $1387.886 | N/A |

A partial issue has mixed or incomplete measurements across dispatches. Subtotals
include only the measured portions and may be incomplete. Reported USD is telemetry
from the executor, independent of invoiced spend. Estimated USD stays separate.
Subscription quota never supplies a USD amount. Model rankings remain provisional
where coverage is incomplete or multiple dispatch routes contributed to an issue.
Cost and tokens per delivered issue use complete measurements only. The JSON sidecar
also gives coverage for delivered issues alone and counts mixed routes and suspected
replays. When separate attempts cannot be corroborated, ambiguous rows are excluded
from monetary and token subtotals.

## Verified outcomes

A verified outcome has explicit merge proof and matching release and downstream evidence.
A stage can be explicitly not applicable. The legacy delivered count is unchanged.
Cost uses only verified outcomes with complete reported issue-wide USD measurements.

| Repository | Scored issues | Delivered | Verified outcomes | Known cost per verified outcome | Cost coverage |
|---|---:|---:|---:|---:|---:|
| imboard-ai/ai-dossier | 58 | 55 | 0 | N/A | 0/0 (N/A) |
| imboard-ai/imboard-monorepo | 194 | 148 | 0 | N/A | 0/0 (N/A) |
| **TOTAL** | 252 | 203 | 0 | N/A | 0/0 (N/A) |

| Stage | Verified | Pending | Failed | Not applicable | Unverifiable |
|---|---:|---:|---:|---:|---:|
| merge | 0 | 0 | 0 | 0 | 252 |
| release | 0 | 0 | 0 | 0 | 252 |
| downstream | 0 | 0 | 0 | 0 | 252 |

The JSON sidecar records each issue’s stage status, target, observation time, and proof
reference when available. See [outcome evidence](model-scorecard-outcomes.md).

## Batch amortization

Batching exists to pay the CI gate **once for N issues** (#770), so the headline is
**issues shipped per gate run**. A gate run is one CI gate on one PR: `1 + ci_fix_attempts`
for a merged PR (batch or full-cycle alike), 0 for a batch that never merged. Shipped
members are the merged batch PR's closing references — a batch blocked at `batch-validate`
and recovered by hand never posts `batch-ship`, so its trail alone reads it as unshipped.

| Repo | Kind | Batches | Single-member | Shipped / dissolved / blocked | Enqueued | Shipped issues | Evictions | Gate runs | **Issues/gate run** | Median gate wall-clock | Wall-clock/shipped issue | Billable tokens/shipped issue (excl. prep) | Prep tokens/shipped issue (separate) | Cost/shipped issue |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| imboard-ai/ai-dossier | full-cycle (1 PR per issue) | — | — | — | 58 | 55 | — | 60 | **0.92** | N/A | 109 min | N/A | N/A | N/A |
| imboard-ai/imboard-monorepo | scheduler batches | 2 | 0 (0%) | 2 / 0 / 0 | 6 | 6 | 0 | 2 | **3.00** | 53 min | 18 min | 104.7M (n=2) | 3.0M (n=2) | $37.538 (n=2) |
| imboard-ai/imboard-monorepo | full-cycle (1 PR per issue) | — | — | — | 187 | 146 | — | 175 | **0.83** | N/A | 206 min | 140.9M (n=13) | N/A | $74.332 (n=11) |

### Per batch

| Batch | Repo | Kind | Anchor | Outcome | Enqueued | Shipped | Evictions | Gate runs | PR | Gate wall-clock | Tokens by model | Prep tokens (separate) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `b-20261217-01` | imboard-ai/imboard-monorepo | sched | #5631 | shipped | 3 | 3 | 0 | 1 | #5648 | 93 min | `claude-opus-5-5` 279.5M, `claude-sonnet-5-5,claude-opus-5-5` 3.9M, `claude-haiku-5-5` 452k | 6.6M |
| `b-20261217-02` | imboard-ai/imboard-monorepo | sched | #5632 | shipped | 3 | 3 | 0 | 1 | #5649 | 13 min | `claude-opus-5-5` 267.2M, `claude-opus-5-5,claude-haiku-5-5` 72.4M, `claude-sonnet-5-5,claude-opus-5-5` 3.9M, `claude-haiku-5-5` 767k | 11.4M |

- **Tokens per shipped issue EXCLUDES prep; prep is disclosed in its own column** (#796).
  `batch-issues-preparation` (the classifier agents that pick members) runs in the operator
  session, not a scheduler dispatch. `sched enqueue` records the calling session id
  (`CLAUDE_CODE_SESSION_ID`) per batch in `<sched-dir>/batch-prep.jsonl`, and the usage ledger
  attributes that session's tokens (subagents included) from the previous enqueue of the same
  session (max 6h back) to this one. It is an upper bound: unrelated operator work in that
  window counts too. `N/A` = no prep session recorded on this host (batches formed before
  #796 cannot be backfilled; a batch prepared on another host reads N/A).
- **A dissolved batch counts every requeued member as evicted** — the dissolve requeues
  all unshipped members as full-cycle runs, so none of them shipped with the batch.
- **A hand-recovered batch PR records no `ci_fix_attempts`** and counts as one gate run.
- **`Wall-clock/shipped issue` is amortized throughput for batches, latency for full-cycle.**
  A batch row is Σ batch wall-clock ÷ Σ shipped issues (a 300-min 3-member batch reads 100
  min); the full-cycle row is the mean per-issue span. Batch token/cost figures include
  evicted members' dispatch spend, while full-cycle averages delivered issues only.
- **Tokens by model are per-host.** They come from `~/.dossier/sched/<slug>/runs/`
  (`ai-dossier sched stats --batch <id>` reads the same logs); a batch run elsewhere
  reads `N/A (not on this host)`, and a subscription-plan model is tokens without cost.
- **Full-cycle `Wall-clock/shipped issue` is the milestone span; batch is batch-setup →
  PR merge.** Gate wall-clock is PR open → merge, which includes CI and review waits.

## Wall-clock per phase (all models)

Median seconds between a phase's milestone and the previous one, from the trails' own
`at=` stamps. Wall-clock is the only per-phase measure available: cost AND API-minutes
both come from one agent session that usually spans several phases, so neither can be
attributed to a phase (see Limitations).

| Phase | n | Median |
|---|---|---|
| pr | 1 | 119.3m |
| batch-report | 2 | 73.1m |
| batch-review | 1 | 61.9m |
| implement | 232 | 31.5m |
| merge-wait | 172 | 30.6m |
| batch-merge-wait | 1 | 11.6m |
| review | 233 | 7.2m |
| plan | 228 | 3.2m |
| gate | 4 | 3.0m |
| ship | 226 | 2.4m |
| batch-ship | 1 | 1.2m |
| setup | 228 | 47s |
| report | 171 | 7s |

## Reconciliation

This is a regenerated snapshot, not the first one — see git history for
`docs/reports/model-scorecard.md` for prior windows. The first-snapshot
reconciliation against `batch-pilot-2-execution.md` §13.3 and
`model-agnostic-fleet.md` ran once, at #566.

## Limitations

- **A moving version tag folds onto its pin only where someone declared the mapping.**
  `glm-latest → glm-5.3` is declared (`MODEL_ALIASES` in `cli/src/runstate-stats.ts`,
  the mapping #566 states) and folds, along with every routed spelling of it. Which
  pin a `-latest` tag points at is a fact about the provider's state, not about the
  string, so it cannot be derived here and it goes stale the moment the provider ships
  a new version under the same tag — when that happens, update the value in
  `MODEL_ALIASES` rather than reading the row as one version. Undeclared tags
  (`kimi-latest`, which has both `kimi-k3` and `kimi-k3-fast` as plausible pins) keep
  their own row and are named in Data warnings — a guessed alias misattributes cost
  and quality silently, a missing one only splits a row.
- **A context-window variant keeps its own row.** `claude-opus-5[1m]` does not fold
  into `claude-opus-5`: the milestone protocol says the suffix should never have been
  written (`gate` records the bare model id), but 1M-context is billed differently, so
  folding it would blend two cost profiles to fix a formatting slip. Read the two rows
  together when judging quality, separately when judging cost.
- **Telemetry coverage is limited to evidence on this host.** Global `runs.jsonl`
  scheduler issue records are scoped by the recorded working directory’s local GitHub
  origin. Entries without an issue unit, including ordinary CLI runs, and entries with
  an unknown origin do not contribute. Repository-local agent logs can supply an absent
  measurement, but their totals are never added to overlapping global entries.
  The count of evidenced dispatches is a lower bound. Older or off-host attempts
  may have left no dispatch evidence at all.
- **`Δ vs prev` is snapshot-over-snapshot, not a strict 7-day delta.** It compares this
  run against whatever sidecar is on the base branch — two overlapping 30-day windows
  when the weekly cron produced both, and a longer gap whenever a weekly PR went
  unmerged. A baseline older than the window raises its own data warning naming the age,
  so the column is never silently stale; read it as "since the last published snapshot".
- **The window selects ISSUES by last update, not runs by date.** The trail read is
  `gh issue list --search "updated:>=<start>"`, and a matched issue contributes its
  whole dispatch history — so an old run on an issue merely touched inside the window
  counts in full. Read the window as "every run on an issue active in the last N days",
  not "every run started in the last N days".
- **Coverage uses recorded launches through the snapshot, including launches before
  the window.** The scorecard still counts stalls and escalations inside the window.
  The bucket’s tier and executor display can be unknown when the local history has
  no row for the selected window. Conflicting gate, requested, or actual model labels
  are flagged as mixed since their costs cannot safely be ranked under one model.
- **Cost and API-minutes per phase are not separable.** A dispatch is usually one
  continuous agent session covering several phases, so both are recorded per issue, not
  per phase — the per-phase section above reports wall-clock only, which the milestone
  `at=` stamps do carry. For a per-phase breakdown of a single run rather than a median
  across many, run `ai-dossier runstate stats` directly.
- **Stall/escalation/unverified-exit counts are a per-host gap.** They come from
  `~/.dossier/sched/<project>/events.jsonl`, which only exists on the machine that
  ran the dispatch. A run dispatched from another host reports 0 for these columns
  here even if it really stalled — `fleet-cli-audit.sh` documents which hosts exist;
  this script does not collect across them.
- **`Cost/delivered` averages only delivered issues.** Work that was dispatched and
  then blocked, evicted, or abandoned is not in the denominator or the numerator —
  see the `n` vs `Delivered` columns for how much of a bucket that excludes.

## Data warnings

- 1023 scheduler record(s) lack a verifiable GitHub repository and were omitted.
- imboard-ai/ai-dossier: 6 run(s) recorded no model= — their row is bucketed as <unknown>, and its outcome columns are not attributable to any model
- imboard-ai/ai-dossier: no per-dispatch agent logs at /home/yuvaldim/.dossier/sched/imboard-ai-ai-dossier/runs — cost recovered from them is unavailable for this repo on this host.
- imboard-ai/ai-dossier: no local events.jsonl at /home/yuvaldim/.dossier/sched/imboard-ai-ai-dossier/events.jsonl — stall/escalation/agent-CLI columns are 0/unknown for this repo on this host.
- imboard-ai/imboard-monorepo: gh issue list hit the 500-issue cap for this window — results may be truncated.
- imboard-ai/imboard-monorepo: issue imboard-ai/imboard-monorepo#5798 run r-5798-20b5: review milestone has escalated='none' — expected a non-negative integer of at most 10000, so this run is left out of the escalation figures
- imboard-ai/imboard-monorepo: issue imboard-ai/imboard-monorepo#5795 run r-5795-562d: review milestone has escalated='not-counted' — expected a non-negative integer of at most 10000, so this run is left out of the escalation figures
- imboard-ai/imboard-monorepo: issue imboard-ai/imboard-monorepo#5543 run r-5543-2d5d: review ended before it started (2026-12-11T10:58:06Z → 2026-12-11T10:57:34Z) — reported as a negative duration; the milestones were stamped by clocks that disagree
- imboard-ai/imboard-monorepo: aggregate for phase 'review' includes 1 negative sample(s) from clock skew — its median and min are not meaningful
- imboard-ai/imboard-monorepo: 16 run(s) recorded no model= — their row is bucketed as <unknown>, and its outcome columns are not attributable to any model
- imboard-ai/imboard-monorepo: 12 of 207 run(s) are classifier dispatches (classify milestones only) — excluded from the by-model and by-class tables, since they record no model= and never ship
- imboard-ai/imboard-monorepo: 186 of 195 run(s) (95%) carry no classifier risk= verdict — they are bucketed as <unclassified>, so the class rows describe only the classified remainder
- week-over-week baseline is the 2026-10-05 snapshot (86 days old, window is 30) — the previous scorecard PR may not have merged; read the Δ column and the drop line accordingly.
- imboard-ai/ai-dossier: attribution is incomplete; see covered and total issues before comparing models.
- imboard-ai/imboard-monorepo: attribution is incomplete; see covered and total issues before comparing models.
