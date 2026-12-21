# Adaptive lifecycle profiles in shadow mode

The pilot reuses the existing issue classifier's recorded risk, confidence,
estimated diff and test scope, then runs the repository's deterministic
`prescreen:v4` on the captured issue and any known paths. It also checks the
per-issue review path floor for sensitive areas the prescreen does not cover,
including workflow files. The recommendation has no effect on live runs.

| Profile | Planning and review | Model | Testing and evidence |
|---|---|---|---|
| Micro | Short plan with acceptance criteria and a risk check. Preserve the current review triggers and blind conformance. | Mechanical tier for routine work, strongest for conformance. | Focused reproduction and all repository gates. Bind results to the reviewed tree. |
| Standard | Current plan and review selection. | Current routing, strongest for conformance. | Affected tests and all repository gates. Record existing plan, review and ship evidence. |
| Critical | Add explicit risk and rollback evidence. Full review includes security and blind conformance. | Strong tier for implementation and review, strongest for conformance. | Add risk-specific regression and rollback evidence to the existing gate and release evidence. |
| Current defaults | Use current workflow rules when inputs or confidence are insufficient. | Current routing. | Current gates and evidence rules. |

Micro requires one known path, a low-risk focused classification with at
least 0.85 confidence and at most 20 estimated changed lines, and a recorded
decision that visual review is unnecessary. A positive risk signal raises the
recommendation regardless of classifier confidence. These numeric thresholds
are pilot assumptions. Visual review remains an independent condition and
stays required once recorded. Every profile retains existing review triggers,
test and CI gates, exact-tree verdict and release evidence, and merge and
deployment authorization.

Batch eligibility stays under the existing classifier and scheduler. The
pilot reports prescreen reason categories for audit and makes no batch
admission decision. A hard-block label does not select a lifecycle profile.
An independent, sticky review floor preserves any full-review requirement
from the prescreen or recorded classifier, even when the depth recommendation
for the rest of the lifecycle is Micro.
[#770](https://github.com/imboard-ai/ai-dossier/issues/770)

## Save and resume a shadow recommendation

From the repository root with Node 22.23.4 and dev dependencies installed:

```bash
node --import tsx scripts/lifecycle-profile-shadow.mjs input.json > recommendation.json
node --import tsx scripts/lifecycle-profile-shadow.mjs updated.json recommendation.json > next.json
```

The input has `run` (for example `owner/repo#10:r-10-abc`), `title`, `body`
and `labels` (strings), optional `files` (repo-relative paths), the plan's
`visualReview` boolean, and `classification` with `risk`, `confidence`,
`estimatedLines`, and `testScope`. Include the classifier's `review` when recorded. Set `discoveredRisk: true` when later
inspection finds a sensitive change that the earlier classifier missed.
Keep the result with the run's scratch evidence. A snapshot uses
`lifecycle-profile:v1` and can resume only the same run. Resume preserves
the highest depth so far, with current defaults conservatively above
standard. Retain the preceding file until the new command succeeds.

## Historical replay

The tests replay the committed issue-text fixtures with separate classifier
and review milestones. The classifier runs predate the implementation run
for each issue. Historical path predictions were unavailable in these
captures, so the replay uses text plus the classifier fields and visual
requirement. It does not infer historical review evidence from current code.

| Issue | Historical classification | Actual review dimensions | Shadow | Dimensions removed |
|---|---|---:|---|---:|
| #3403, Terraform gate | Medium, 0.85, focused, 140 lines | 7 | Critical | 0 |
| #3839, tour copy | Low, 0.95, focused, 150 lines, visual required | 2 | Standard, visual retained | 0 |
| #3923, test telemetry | Medium, 0.85, broad, 280 lines | 7 | Standard, historical review selection retained | 0 |
| #3901, audit history | Medium, 0.75, broad, 700 lines | 7 | Critical | 0 |

Sources for classifier and actual review observations.

- [#3403 classifier](https://github.com/imboard-ai/imboard-monorepo/issues/3403#issuecomment-5500043725) · [#3403 review](https://github.com/imboard-ai/imboard-monorepo/issues/3403#issuecomment-5526493372)
- [#3839 classifier](https://github.com/imboard-ai/imboard-monorepo/issues/3839#issuecomment-5499857931) · [#3839 visual requirement](https://github.com/imboard-ai/imboard-monorepo/issues/3839#issuecomment-5526151184) · [#3839 review](https://github.com/imboard-ai/imboard-monorepo/issues/3839#issuecomment-5526520687)
- [#3923 classifier](https://github.com/imboard-ai/imboard-monorepo/issues/3923#issuecomment-5499866847) · [#3923 review](https://github.com/imboard-ai/imboard-monorepo/issues/3923#issuecomment-5526569932)
- [#3901 classifier](https://github.com/imboard-ai/imboard-monorepo/issues/3901#issuecomment-5500077055) · [#3901 review](https://github.com/imboard-ai/imboard-monorepo/issues/3901#issuecomment-5531145295)

The pilot removes **zero workflow stages and zero of 23 historical review
dimension runs** on this sample. #3403 and #3901 keep full review. #3923
shows that Standard can retain a full review. #3839 keeps visual verification
mandatory, though the historical review milestone does not list a browser
review among its completed agents. The four recommendations match the
replay's scope-based expectations, and each carries the required checks.
This is a policy comparison. It does not establish real verification or
measure false negatives on other issues. The Micro case and late elevation
use synthetic fixtures. Wall-clock and token savings remain unmeasured.

```bash
npm run test:scripts -- --cache=false scripts/lifecycle-profile-shadow.test.mjs
```
