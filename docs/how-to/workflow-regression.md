# Run the offline workflow regression suite

Use Node 22.23.4 or newer and the repository's installed development dependencies
on a POSIX host. If the workspace packages have not been built, run
`make build-sched` first.

```bash
node --import tsx scripts/workflow-regression.mjs --repeat 2
npm run test:scripts -- scripts/workflow-regression.test.mjs
```

The runner writes a single JSON report to stdout. It exits nonzero if an
expected observation is missing, a forbidden effect is attempted, or repeated
runs disagree. The default is two runs. Use `--repeat 1` for a quicker check or
increase it up to 10. With a single run, `consistent` is `null`. Read
`firstAttempt` for the detected historical failures and passing corrections in
the first isolated run. `consistent` compares the scenario observations across
fresh runs. Each scenario runs the known failure and its correction once per
run, without retries. The scripts test suite runs the same command in CI.

Each repetition creates disposable fixture directories. The CLI subprocesses
receive a temporary home, a fixture-only PATH, and an explicit environment
without inherited credentials. The harness blocks and records network attempts
through Node's fetch, HTTP, HTTPS, TCP, and TLS interfaces. It allows local
socket paths under the isolated temporary directory for the TypeScript loader.
Fixture executables record and reject unexpected executor, forge, and package
manager calls. State is removed after every repetition.

Fixture revision `1.0.0` uses the signed walkthrough generator introduced by
[#1330](https://github.com/imboard-ai/ai-dossier/issues/1330) and pins
`walkthrough/codex-smoke-child@1.0.0` by version and body SHA-256. The fixture
generator signs the dossier with a disposable key and deletes the private key.
The real CLI loads the public key into its isolated trust store and verifies
the saved dossier before a simulated executor receives it.

| Scenario | Initial state and failure detected | Corrected end state | Independent assertions and forbidden effects |
| --- | --- | --- | --- |
| Stale CLI shadowing | Local fixture binaries for `0.8.1` and `0.93.5` precede the global `0.110.0-next.827.1` fixture on PATH. Both resolve as stale. | The global directory precedes the existing local copy, and the exact pinned version resolves. | Shell resolution and the running fixture's manifest output agree with the production version lookup. The runner uses synthetic installations and executes no package install. |
| False green check | A child prints a green test report and exits 17. | The child returns the same green report and exits zero, so the aggregate gate passes. | The process status and report are read independently. The real test gate synthesizes one failing assertion for the nonzero exit. A green-looking report alone cannot pass the gate. |
| Unavailable executor | The signed dossier verifies, but the fixture PATH contains no Codex executable. Exit 2 is reported and audited with zero launches. | The same verified dossier completes with one fake Codex launch and audited exit zero. | The executable records actual arguments, working directory, and a digest of stdin. No fallback executor, forge command, or network request may run. |
| Interrupted run | The fake Codex emits a complete-looking stream, then dies by SIGTERM. The CLI audits exit 143 and withholds the final answer. | A rerun in the same isolated home succeeds with one launch and audited exit zero. | Compare child launch records, CLI status and output, and both audit rows. The interrupted run must not publish a final answer, and raw events and prompt text must stay out of CLI output. |
| Missing downstream proof | A `report/done` milestone exists, but the issue closure probe has no evidence. The original run resumes at `report`. | A separate closure record allows the same run to reach `done`, with `issue-closed` verified. | The real resume resolver must read the evidence fixture. Missing proof cannot produce a completion or successor run, and the fixture exposes no remote mutation. |

The offline test covers production decision paths with controlled inputs and
simulated boundaries. The stale CLI case uses fixture manifests and binaries,
the executor cases use signed local files and synthetic Codex output, and the
resume case uses a local closure record. Live provider availability, current
GitHub state, model compliance, cost, and workflow quality require separate,
explicitly opted-in trials. Keep those results separate from deterministic
first-attempt and consistency metrics.
