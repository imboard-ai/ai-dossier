# Release and downstream outcome evidence

The model scorecard records independent merge, release, and downstream
acceptance observations for its existing issue cohort. The legacy delivered
metric still comes from runstate. A verified outcome requires explicit merge
verification and either verification or explicit inapplicability at each of the
two later stages.

## Supply evidence

The scorecard reads `docs/reports/evidence/model-scorecard-outcomes.json` when
present. To use a different input file, pass `--outcome-evidence path.json`.
Keep this file separate from the generated Markdown and JSON. A write refuses to
replace an evidence-backed snapshot when its input is absent. The report validates
the recorded evidence and its identity. The recorder checks the proof source.

The input is an object with two arrays:

- `targets` pins an exact intended release artifact to `repo`, `issue`, the
  canonical `run` ID, and the full lowercase `mergeSha`. Put the package-qualified
  version, such as `@ai-dossier/cli@0.110.0-next.639.1`, or the full target commit
  SHA in `releaseTarget`. For a change with no release, use the merge SHA.
- `observations` uses the same repo, issue, run, and merge SHA. Each entry records
  `stage` (`merge`, `release`, or `downstream`), `status`, the exact `target`,
  `observedAt` in UTC, and `proofRef`. A proof reference can be a shareable HTTPS
  URL without credentials or query parameters, or a repo-relative evidence
  path. A merge observation targets its merge SHA. A release or downstream
  observation targets the pinned release artifact.

Use these statuses according to the observation:

| Status | Evidence |
|---|---|
| `verified` | The intended target passed the stage. |
| `pending` | A recorded decision or check remains outstanding. |
| `failed` | An observed check for the target failed. |
| `not-applicable` | The scope excludes this stage. Record proof of the applicability decision. |
| `unverifiable` | Evidence is insufficient, for example because an authenticated client check is blocked. |

An absent observation is unverifiable. When canonical ship runstate records a
full merge SHA, a different SHA cannot satisfy the join. A ship milestone alone
supplies no independent verification. Re-reading a stale tag or observing a
different artifact version later cannot replace the pinned target.

## Refresh after verification

Append the new observation with its observation time and proof reference, then
regenerate the scorecard using the same evidence file. The process uses the
latest matching observation through the snapshot time. Repeated copies produce
the same result. Conflicting observations at the same timestamp make the stage
unverifiable until a later observation resolves the conflict. Change a release
target deliberately when the intended artifact changes, then append evidence
for the new target.

Use a `--since` window that still includes the issue when refreshing old
outcomes. The sidecar warns about evidence for runs outside the scored cohort.
It gives the selected stage evidence and per-repository counts. Known cost per
verified outcome is the mean of complete reported issue-wide USD amounts for
verified outcomes with cost evidence. The coverage denominator is all verified
outcomes. A measured zero is included. Missing, partial, unsupported, and
estimated USD remain outside the cost mean. The values describe available host
telemetry.

## Sanitized replay

The [fixture](evidence/model-scorecard-outcomes-fixture.json) uses synthetic
identity and proof references. It models three delivered issues.

### Docs only

The merge is verified. The scoped change requires neither a release nor a
downstream check. Both inapplicability decisions are explicit, so the issue
counts as a verified outcome.

### Failed release

The merge is verified. The exact package release failed and downstream
acceptance is pending. Its recorded cost does not enter the verified-outcome
mean.

### Blocked auth

The merge and exact CLI release are verified. The downstream client could
not complete an authenticated acceptance check, so the outcome remains
unverifiable.

### Late acceptance

An independent acceptance observation for the pinned CLI version makes the
third issue a verified outcome. A later stale tag observation for another
version leaves the exact target unchanged.

| Snapshot | Delivered | Verified outcomes | Known cost per verified outcome | Cost coverage |
|---|---:|---:|---:|---:|
| Legacy runstate alone | 3 | 0 | N/A | 0/0 |
| Initial evidence | 3 | 1 | $0.000 | 1/1 (100%) |
| After late client acceptance | 3 | 2 | $0.000 | 1/2 (50%) |

From the worktree, replay with the CLI built and dependencies installed:

```bash
make build-cli
npm run test:scripts -- --cache=false scripts/model-scorecard.test.mjs
```

The replay uses fixture GitHub and telemetry inputs with
`prod_data_access=none`. Registry publication, invoice reconciliation, and
live authenticated downstream behavior remain outside the fixture results.
