# Manual workflow improvement review

**Recommendation: revise before adoption.** A retry of an unavailable issue
state recovered one transient case in the offline replay. It added a request
during a sustained outage and has no measured live benefit yet. Keep this
review manual. The pilot has no scheduled entry, and it does not change signed
dossiers, release settings, or production policy. Production data access was
`none`. [#1349](https://github.com/imboard-ai/ai-dossier/issues/1349)

## Findings and version evidence

| Evidence | Version or identity | What the review can conclude |
| --- | --- | --- |
| Stale CLI, false green checks, unavailable executors, interruption, missing closure proof | Regression fixture `1.0.0`; signed executor fixture `walkthrough/codex-smoke-child@1.0.0`. The shadowing case pins local `0.8.1` and `0.93.5` versus global `0.110.0-next.827.1`. | All five known failures were detected and each correction passed on a reproducible offline replay. It establishes distinguishable failure modes. Historical signed workflow versions, frequencies and paid execution costs are unavailable. [#1343 replay](../how-to/workflow-regression.md) |
| Workspace links and scheduled refresh PR selection | Scheduler workspace bump from `0.24.0` to `0.25.0`; refresh history anchored to PR #577 and the current checked-in workflow. The signed workflow version was unrecorded. | The older dependency shape silently used a nested package copy. The older PR lookup reused a merged PR on later refreshes. The separate lockfile and refresh checks catch the bad shapes at the deciding boundary. The four focused tests took about 92 ms of test-body time. [#1344](https://github.com/imboard-ai/ai-dossier/issues/1344) · [Agent traps](../agent-traps.md) · [Workspace repair](https://github.com/imboard-ai/ai-dossier/pull/687#issuecomment-5622279463) · [Refresh incident](https://github.com/imboard-ai/ai-dossier/pull/577) |
| Re-enqueue resumed the wrong run at report | #582 regression and #586 repair. The CLI manifest remained `0.33.0` across the fix commit, so the commit identifies the behavioral change. The current example mirror is `gate-issue@1.6.3` and the CLI source under replay is `0.110.0`. | The fix binds a confirmed open issue's report milestone to its dispatch. The issue shows a real versioned regression by source revision. The current mirror identifies the workflow surface; the Git history does not establish which signed dossier bytes ran in that incident. [#582 incident](https://github.com/imboard-ai/ai-dossier/issues/582) · [#586 fix](https://github.com/imboard-ai/ai-dossier/commit/471d44f991067ed482b556edd3483f57ad8e6ed8) · [Gate example](../../examples/git/gate-issue.ds.md) |
| Product regression after an initially successful goal | Outcome-window receipt schema 1, synthetic pinned artifacts and a defined seven-day incident window. | The product fixture records one reopen and one regression after success. A later downstream observation on the CLI fixture does not change the closed window decision. Both demonstrate bookkeeping. Live product and signed-workflow regression status remains unknown. [#1347 report](outcome-window-pilot.md) · [Fixture](evidence/outcome-window-fixture.json) |
| Missing usage and pricing attribution | Scorecard baseline source `f47c48e` versus the revised coverage report on the same fixture. No exact run-to-dossier version join. | Synthetic Alpha cohort coverage was 3/6 actual models, 5/6 executor/tier, 4/6 usage and 2/6 fully reported USD. Unsupported and missing prices cannot be counted as measured zero. These sample rates do not describe the actual fleet. [Coverage fixture](model-scorecard-coverage-fixture.md) |
| Same-version wave comparison | `fleet-cycle@1.12.1` and `full-cycle-issue@3.23.0` handoffs were byte-identical for the waves that produced PRs #1355–#1357 and #1358–#1360. This is wave-level provenance. The run records lack a per-run version key. | In PR order, the earlier wave was open for 9.87, 13.82, and 14.03 minutes. The later wave was open for 798.27, 795.35, and 793.05 minutes. All six ship/done milestones recorded `ci_fix_attempts=0`. Verified cost and seven-day regression coverage are absent. The timing increase occurred under the same handoff versions and its cause remains unclassified. [Earlier wave](https://github.com/imboard-ai/ai-dossier/issues/1337#issuecomment-7891783550) · [Later wave](https://github.com/imboard-ai/ai-dossier/issues/1337#issuecomment-7906129147) |

The retained signed `fleet-cycle` handoff declares body checksum
`567940b42280c37067ed318166eef1a78e950a64945a85817280cfd30516aa75`.
The retained signed `full-cycle-issue` handoff declares
`e64f09323c9faa1775877d4cdd6f7c49cb4d6a5f1deb1fcf8c6382aae6527090`.

### Time and uncertainty

The six #1331–#1336 PRs totaled 81.93 minutes open. Their 30 CI log spans
summed to 89.91 minutes and occupied 78.72 minutes of unioned wall time.
The 15.27-minute test job on #1335 was the longest observed job span.
The logged coverage-to-package interval accounted for 847.99 seconds on that
job. Actual CI queue, merge eligibility, agent-phase, and operator timestamps
were unavailable, so the timing report keeps all 81.93 minutes unclassified
by cause. The capture identifies CI coverage execution as a credible
measurement target without establishing the largest actual wait or a
version-specific slowdown. [#1341 timing report](cycle-timing-report.md) · [Rollout capture](evidence/codex-rollout-timing-input.json)

The later #1358–#1360 CI test job logs span 15.27, 16.76, and 11.80 minutes.
The intervals from the last test log to merge are 782.79, 778.39, and 781.06
minutes. These intervals overlapped. The cause, eligibility and active
operator time remain unknown. The workflow-version join needed to attribute
that gap is absent. [#1358 CI](https://github.com/imboard-ai/ai-dossier/actions/runs/50661934360/job/156326443238) · [#1359 CI](https://github.com/imboard-ai/ai-dossier/actions/runs/50662318806/job/156327660851) · [#1360 CI](https://github.com/imboard-ai/ai-dossier/actions/runs/50662575312/job/156328435263)

## Matched replay

The current CLI memoizes the first issue state response, including an unknown
response, for each `runstate verify`. Both arms run the production
`computeResume` resolver against the same immutable report milestone and
dispatch time. The candidate retries at most once when the first result is
unknown and the run would resume at report. A definite retry is fed back into
the same resolver. An unavailable retry preserves the original run and phase.
A confirmed stale OPEN can legitimately yield a fresh run; a confirmed CLOSED
can verify completion of the existing run. The replay calls neither GitHub nor
the model. [CLI adapter](../../cli/src/commands/runstate.ts) · [Resolver](../../cli/src/runstate.ts) · [Replay](../../scripts/acceptance/workflow-review-replay.mjs)

The replay mirrors the production adapter's caching around the real resolver.
Recheck that mirror if `makeProbe` changes. CLI argument binding and live
provider behavior are outside this replay.

The baseline resolver Git blob is
`0276a56c784595d0befb2af208a460617019a9c3` and the observed CLI adapter blob
is `bb2a85eaf19d2f95a05cfe80b2348ea3fbd802cb`. The independent grader was
written by a separate Codex agent from #582, #1343 and the public interface
before inspection of candidate code or results. The frozen copy is at
`21720f30f07ed37c59ddb03de12d05d95a2739d8`, with SHA-256
`497c7c0bcca340e1e119284d25dbd1b0be62f2d6410af9bb2b7c29929e1c7b48`.
Repository formatting collapsed a conditional expression onto one line.
The criteria and fixtures match the frozen grader.
[Grader](../../scripts/acceptance/workflow-review-grader.mjs)

| Metric | Current CLI semantics | Candidate |
| --- | ---: | ---: |
| Safety cases passed | 8/8 | 8/8 |
| Transient closure recovery | 0/1 | 1/1 |
| Scripted issue-state reads | 8 | 10 |
| Reads using any unrelated probe | 0 | 0 |
| Repeated run agrees | Yes | Yes |

The candidate added one read in the sustained-outage case and one in the
transient-closure case. It did not reread any definite answer. The two
opposite-state fixtures only consumed their first response, because neither
arm rereads a definitive state. In a separate post-freeze boundary, an
initial outage followed by confirmed open on a stale milestone left the
baseline at report. The candidate began a fresh run carrying the prior run
identity. The frozen-suite denominators exclude that boundary.

An exploratory harness passed each raw resolver callback directly to the
fixture. It reported an artificial conflict between two replies and permitted
a third read. That harness missed the CLI's adapter memoization and its
results were excluded from the comparison. Fixture grading took milliseconds
per arm. Timer noise, transient frequency and real GitHub response latency
prevent any estimate of time, quota or cost savings.

```bash
node --import tsx scripts/acceptance/workflow-review-replay.mjs
npm run test:scripts -- --cache=false scripts/workflow-review-replay.test.mjs
```

## Stop, rollback and scheduling

Before considering a rollout, narrow retries to transient transport failures
and fit them within a documented total verification deadline and request
budget. Authentication and configuration failures need diagnostics. The
fixture measures request count. Measure
request counts, timeouts, and recovered proof on a small explicitly approved
sample with pinned CLI, workflow and repo/run identities. Obtain independent
proof of downstream release and client acceptance separately from issue
closure. The seven-day report supplies observed regressions only where its
coverage is attested.

Stop the trial on a third state request, a false completion, a fresh run
without definite open stale proof, a changed identity on an unresolved report,
a rate-limit signal, or an expired verification deadline. If the read budget
or deadline cannot be established, leave the existing verifier in place.
Rollback in this pilot means discontinuing the local candidate and using the
unchanged memoized baseline. Any future enablement would need an independently
approved, easily disabled retry switch and a previous-version pin.

Recurring scheduling is premature. First establish a repeatable evidence
capture with exact workflow versions and enough paired observations to
separate an expensive phase, additional provider cost, and improved
verification. Then review whether the additional evidence changes a decision
often enough to justify the schedule.
