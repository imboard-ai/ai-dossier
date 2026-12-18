# Issue #1303: sched: checkpoint exit-verification steps by HEAD and journal gate lifecycle

## Problem
A restarted engine re-runs a member's exit verification (`typecheck.run`, `test.focused`) from the first step. `adoptExisting` only covers live or finished-unconsumed gates; once the old engine consumed a result it is gone (2026-12-18: a 3-minute-old passing `typecheck.run` re-ran on the same HEAD). Gate launches, adoptions, discards, timeouts and verdicts are not journaled either.

## Acceptance Criteria
- [ ] AC1 A restart between verification steps does not re-run a completed step on the same HEAD.
- [ ] AC2 A new HEAD invalidates the recorded results.
- [ ] AC3 Lifecycle events are journaled.
- [ ] AC4 Tests cover all of the above.

## Approach
1. Journal `gate-launched`, `gate-adopted` (live|finished), `gate-finished`, `gate-discarded` (reason), `gate-timeout`, `gate-untracked` and `gate-reused` from the tracked launcher, each with capability, cwd, pid, launcher_pid, started_at, head, outcome.
2. Identify what a gate judged: HEAD, a fingerprint of uncommitted state, a hash of the capability's manifest entry, a hash of the DOSSIER_BATCH_* context. Unknown parts never match.
3. `gate-finished` carries the identity only when it was the same before and after the run.
4. The live member gate (not `resume --batch`, not `worktree.prepare`, not the batch suite) consults the journal tail before launching: the LATEST lifecycle event for that worktree + capability must be a matching `gate-finished ok` for the same unit and member, under 24 h old. Anything else runs the step.
5. An in-flight record always wins over a checkpoint. Adoption also discards on a known tree or command change.

## Reachability Evidence
- State: step already passed, engine restarted before the verdict | Trigger: SIGTERM/kill between `typecheck.run` and `test.focused` (#1237 comment 7833863449) | Prod check: skipped (`prod_data_access=none`) | Verdict: N/A — no production access by policy

## Predicted Files
- `packages/sched/src/types.ts` — event names, event fields, gate context
- `packages/sched/src/in-flight.ts` — optional identity on the record
- `packages/sched/src/batch-dispatch.ts` — mark the live member gate resumable
- `packages/sched/src/index.ts` — exports
- `cli/src/cap-run-tracked.ts` — lifecycle events, adoption checks
- `cli/src/cap-envelope.ts` — `gate-finished`
- `cli/src/commands/sched.ts` — checkpoint lookup, wiring
- `cli/src/batch-suite-runner.ts` — journal pass-through

New files: `packages/sched/src/gate-checkpoint.ts`, `cli/src/gate-identity.ts`, and their tests.

## Reusable Code
- `packages/sched/src/in-flight.ts:readInFlight()` — a recorded run wins over a checkpoint
- `packages/sched/src/journal.ts:Journal` — append-only, never throws
- `cli/src/capability.ts:loadCapabilityManifest()` — the declaration `cap run` will use

## Risk Areas
- A wrong skip: every unknown re-runs the step.
- The live journal is ~74 MB: read a bounded tail only.
- Parallel work on #1308 and #1306 in the same files.

## Test Scope
- Unit tests for checkpoint matching and for the fingerprint
- Runner tests against real git repos and a fake `ai-dossier`
- Real child engine stopped between the two steps, then a second engine

## Open Questions

## Visual Review
- [x] Not required (backend/infra only)

## Base Branch
`main` — PRs for this issue target this branch.
