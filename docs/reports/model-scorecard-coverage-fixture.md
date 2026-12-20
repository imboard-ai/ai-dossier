# Scorecard coverage on a sanitized fixture

Both runs used the same seven synthetic issue trails, temporary telemetry home,
and mocked GitHub and Git responses. The window was 2026-08-03 to 2026-09-02.
The fixture includes two repositories with issue #1, a replayed telemetry
record, two resumed issues, a subscription without USD pricing, and an
explicit estimate. Every USD amount, including rows labeled `codex`, is fixture
data. The current Codex CLI does not supply that USD evidence. The baseline used `scripts/model-scorecard.mjs` from
`f47c48e2aace4f9f76c6ed12e7e065072fef4adb`. Both runs used `main({ dryRun: true, execFile, home, now })`.

| Check | Baseline | With coverage |
|---|---|---|
| Delivered issues | 7/7 | 7/7 |
| Alpha's measured-zero issue | $12 from Beta's issue with the same number | $0.000 |
| Alpha's subscription issue | $0.000 and ranked cheapest | Unsupported USD, cost comparison incomplete |
| Alpha's explicit estimate | No price shown | $9.500 estimated, excluded from reported USD |
| Alpha's issue with unattributed telemetry | $99.000 | Missing USD, unattributed record flagged |
| Alpha's partially measured issue | $1.000 cost per delivery | Partial USD, $1.000 included only in the reported subtotal |
| Alpha's fully measured resumed issue | $4.000 and 50 billable tokens | $4.000 and 50 billable tokens across two attempts |
| Escalations | 3 | 2 after dropping a replayed event |
| Beta's measured issue | $12.000 | $12.000 |

| Repository | Actual model | Executor | Tier | Billable usage | Reported cost | Comparison |
|---|---|---|---|---|---|---|
| example/alpha | 3/6 (50%) | 5/6 (83%) | 5/6 (83%) | 4/6 (67%) | 2/6 (33%) | Incomplete |
| example/beta | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) | Complete |

Alpha has one each of known zero, missing, unsupported, estimated-only, and
partial USD. Its reported subtotal of $5.000 contains the measured portion of the
partial issue. The $9.500 estimate appears separately. Two resumed issues carry
a gate model for one attempt and lack verified model labels for the others.

Additional regression fixtures verify results from the canonical usage parser,
disagreement among requested, milestone, and reported models, and unlabeled
resumed launches. They also exercise a pre-resume cost record with no current
completion and suspected replay rows for one observed launch.

Reproduce the after checks from a worktree with dependencies installed.

```bash
make build-cli
npm run test:scripts -- --cache=false scripts/model-scorecard.test.mjs
```

The fixture lives in `scripts/model-scorecard.test.mjs` in the test named
“reports complete, partial, unsupported, estimated, and missing evidence by
repository.” For the baseline, pass that test's same `main` options to the
baseline module and compare the returned scorecard, Markdown, and digest. The
fixture commands perform no network requests or production data reads.

Coverage uses the existing issue-update window and all local dispatch evidence
through the snapshot for each selected issue. Ordinary CLI runs without a
scheduler issue unit do not contribute. Work on other hosts, incomplete old logs, and deleted checkouts can
leave records missing or unattributed. Reported USD comes from executor
telemetry. Reconciliation against paid invoices and a live multi-host rollout
remain outside the fixture validation.
