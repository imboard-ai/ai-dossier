# Replay independent workflow acceptance probes

This pilot runs in shadow mode. It does not participate in CI, release
decisions, or ship gates. Use Node 22.23.4 or newer on Linux, with Git, tar,
the repository's development dependencies, and all six snapshot commits
listed below. Build the development dependencies with `make build-all` if the
workspace packages are unavailable.

```bash
node scripts/acceptance/workflow-pilot.mjs > /tmp/workflow-acceptance.json
node scripts/acceptance/workflow-pilot.mjs 1284
```

The runner prints one JSON report. With no arguments it runs all three issues.
Pass issue numbers to run a subset. Each issue runs its original snapshot, its
corrected snapshot, and the corrected snapshot with one weakened check.
Source and test snapshots are extracted with `git archive`. The runner uses
disposable homes, work directories, configuration, and local process fixtures,
then removes them. It never switches the checkout or contacts a real service
manager, registry, forge, or model. Production data access is `none`.

## Frozen expectations

The issue bodies and original snapshots were the inputs for defining the
expected public behavior. Issue comments, fix diffs and developer-owned tests
were excluded while deriving the expectations. The acceptance oracle lives in
[workflow-oracles.json](../../scripts/acceptance/workflow-oracles.json), frozen
in commit `09924090793f30d79cb872f02da99767f412ea53` with SHA-256
`0cc663885261e4aaff007438468260f1df5a069bb692794e39d81c4da20c4c6e`.
The runner and the controlled source edits were written after the freeze.

| Issue | Original → corrected | Public observations | Weakened check |
| --- | --- | --- | --- |
| [#1240](https://github.com/imboard-ai/ai-dossier/issues/1240) | `06360cb` → `af4666e` | Run `pull --force` and `run --pull` against a fixture fetch adapter. Observe response attempts, exact cached bytes and diagnostics. A 401 stays terminal. | Classify every HTTP error of at least 400 as transient. The 401 probe must detect the extra attempt. |
| [#1243](https://github.com/imboard-ai/ai-dossier/issues/1243) | `47018d2` → `ecbffef` | Run `sched service install` and `status` against a fixture systemctl. Check unit text, activation errors, and active units with and without a matching live lease. | Remove the lease requirement. The active unit without a lease must be rejected by the oracle. |
| [#1284](https://github.com/imboard-ai/ai-dossier/issues/1284) | `e66187d` → `92cc549` | Run `cap run` with the declared or default exit policy, then read the public envelope file. Compare exact decline, higher exit, and missing capability. | Treat the declared decline code as a lower bound. Exit 4 must remain a failure when only exit 3 was declared. |

The pilot covers those slices of the issue contracts. It does not run
published dossiers, real systemd, a hosted registry, or deployment flows.
In particular, #1284 also specifies batch and slot behavior outside these
capability probes. The runner uses the installed development dependencies.
Historical CLI and scheduler source used by Vitest comes from each pin.
Workspace modules loaded by the CLI process can resolve to the current
compiled packages. This is a source-level replay with controlled inputs,
not a reproduction of every historical package artifact.

## Reading the comparison

Each `cases` row contains observations and any difference from the frozen
oracle. Corrected cases should have no findings. The original and deliberately
weakened rows should show the expected defect. The conformance comparator
runs the snapshots' selected developer-owned test files under Vitest. Each
weakened variant and its corrected counterpart use the same test sources.
Original snapshots can have fewer tests or assert the older contract.

`probeMs` measures the CLI probes. `conformance.elapsedMs` measures the
Vitest command. Both exclude archive extraction. `inconclusive` marks suite
setup, empty test reports, or forbidden fixture activity. Conformance
comparison refers to the selected executable tests. Historical human and
blind-review time, false alarms and verdicts are outside this measurement.

## Pilot results

Node 22.23.4 on Linux. Times are sampled wall seconds for the corrected
snapshot, rounded to tenths.

| Issue | Original cases with findings | Corrected findings | Weakened control detected | Corrected checks, probe / Vitest time |
| --- | ---: | ---: | --- | --- |
| #1240 | 3 of 5 | 0 of 5 | Independent probe and one existing assertion | 5 cases / 47 tests, 13.7 s / 2.4 s |
| #1243 | 4 of 4 | 0 of 4 | Independent probe and five existing assertions | 4 cases / 56 tests, 18.4 s / 2.8 s |
| #1284 | 1 of 4 | 0 of 4 | Independent exact-code boundary, with 49 existing tests still passing | 4 cases / 49 tests, 9.7 s / 7.2 s |

No corrected case was flagged, across 13 corrected cases. The #1284 control
is one incremental finding in this curated set. The other two controls
duplicate coverage in existing tests. The original test suites passed on their
original snapshots, where they test the older behavior or omit the improved
contract. The service probe takes longer in part because the CLI waits through
the real no-lease readiness timeout. These timings exclude writing or reviewing
the probes.

Keep the pilot in shadow mode. One curated control demonstrates an additional
boundary check, with no estimate of its frequency on future changes. Live
comparisons and a broader set of independently selected changes remain open.
