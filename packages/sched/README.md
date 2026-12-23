# @ai-dossier/sched

[![npm](https://img.shields.io/npm/v/@ai-dossier/sched.svg)](https://www.npmjs.com/package/@ai-dossier/sched)

**Use one portable AI-agent skill across Claude Code, Codex, OpenCode, and MCP-compatible workflows.**

`@ai-dossier/sched` is for engineering teams running parallel coding agents. It is a deterministic scheduler that queues work, manages worker slots, verifies completion, watches PRs, and recovers stalled multi-agent workflows without invoking an LLM itself.

> **Part of the ai-dossier ecosystem**: use [`@ai-dossier/cli`](../../cli/README.md) to run workflows, [`@ai-dossier/worktree-pool`](../worktree-pool/README.md) for ready worktrees, and the [ai-dossier project](https://github.com/imboard-ai/ai-dossier) for the complete platform.

Deterministic scheduler core for dossier batch cycles — queue, worker slots, typed state
machines, crash-safe persistence, the **dispatch engine** (#464: spawning agent
processes, verifying their completion against ground truth, mechanizing the
stall/escalation ladder), and since #468 the **PR watcher + tail work** (parked-PR
watching, script-based teardown, cheap-tier report dispatch — retiring the fleet
pattern of re-dispatching a full-cycle run for the tail), and since #472 **batch failure
recovery** (attribution, bisect, one bounded fix, eviction, dissolve). The scheduler itself **never
invokes an LLM** — it spawns the agent process the operator configured and reconciles
the durable record (`ai-dossier runstate` / `gh` / `git`) that the spawned run leaves
behind.

Design: RFC-0001 *Batch Cycles* ([`rfcs/0001-batch-cycles.md`](../../rfcs/0001-batch-cycles.md))
§B/C.1/D — the §D state machines are frozen verbatim into the types below.
This package is the deterministic replacement for fleet-cycle's LLM-prose supervision,
whose named failure — slots sitting idle after a subagent finished — is a scheduling bug
this state machine makes impossible to forget.

## CLI surface

Consumed through the monorepo CLI (`@ai-dossier/cli` ≥ 0.19.0):

```bash
ai-dossier sched enqueue --issues 101,105..109 --deps 100 --tier strong   # flags
ai-dossier sched enqueue --from-manifest batch-prep.json                  # batch-prep output
ai-dossier sched start            # the dispatch engine: spawn, verify, escalate, watch parked PRs (Ctrl-C stops it)
ai-dossier sched start --once     # a single reconcile+refill tick (cron-style)
ai-dossier sched status           # queue (+pr/cleanup), engine lease, slots, batches, blocked/failed; --anchors adds the ledger anchor sweep (#768) plus orphaned anchors no longer in state.batches (#790)
ai-dossier sched pause            # prevent every new agent process; live units keep running
ai-dossier sched resume
ai-dossier sched resume --batch b1  # recheck a gate-inconclusive block (#583), or re-run gate + tail over a batch blocked over landed work (#822) or by a suite-unreadable gate (#1308)
ai-dossier sched stop --issue 42  # terminate one full-cycle agent (or stop a parked batch member, #832) and record it stopped (no recovery)
ai-dossier sched stop --batch b1  # terminate every batch agent (incl. parallel members) and stop unfinished members
ai-dossier sched abandon --issue 42 --reason "operator abort"
ai-dossier sched abandon --batch b1   # dissolve; every unshipped member — parked and validated ones included — requeues as full-cycle
ai-dossier sched requeue --issue 42   # a PARKED batch member (evicted / handed-back) → full-cycle from its member branch, on the batch profile (#810)
ai-dossier sched attach-pr --batch b1 4270  # record a blocked batch's own MERGED PR by hand (resolves pr-detect-ambiguous, #824)
ai-dossier sched stats --issues 4..9  # per-issue tokens/cost from ~/.dossier/runs.jsonl (#524)
ai-dossier sched stats --batch b1 --project owner-repo  # batch member/tail/report/fix costs from raw dispatch logs (#564)
```

Every subcommand except `stats` (without `--batch`) takes `--project <slug>` (default:
`owner-repo` of the current directory, falling back to the repo basename — fleet-cycle's
convention) and `--json`. `stats` without `--batch` reads `~/.dossier/runs.jsonl`, a
single global file, not the per-project state — it takes `--json` and `--issues` only;
see "runs.jsonl telemetry" below for the resulting cross-repo caveat (the same issue
number in two repos sums together). `stats --batch <id>` instead takes `--project` like
every other subcommand and reads that project's `~/.dossier/sched/<project>/runs/`
directory directly, reconstructing costs from the raw dispatch logs rather than
`runs.jsonl` (#564) — see "Batch members (#564)" below.

`pause` prevents every new agent process, including escalation and same-tier recovery
takeovers; it does not terminate agents that are already running. `stop --issue <n>` is the
single-command stop path: it PID-start-safely terminates that issue's live agent, releases its
slot, and records a terminal `stopped` outcome that will not recover or escalate. A slot-mode
member still in a live batch (pending, in work, or validated) must instead be stopped through
`stop --batch <id>` — a parked (`handed-back`/`evicted`) member can be stopped on its own (#832) —
which terminates every agent
the batch holds (its own slot plus one per running parallel member, `batch:<id>#<issue>`) and atomically stops the batch and its unfinished members. `abandon` only records failure
and releases the slot; it intentionally does not terminate its process.

Since #507, `enqueue` additionally reads each candidate issue's live GitHub labels (one
`gh issue view --json labels` call per issue, resolved against the current directory's repo
unless `--repo <owner/name>` is passed) and lands an issue carrying `decision-pending` /
`needs-clarification` / `epic` / `decomposed` as `blocked` (`reason: label:<name>`) instead
of `queued` — without spending a slot on an agent that would only rediscover the same block.
A failed `gh` lookup fails open: the issue enqueues normally, with a warning and a
`label-check-failed` journal event.

## The dispatch engine (#464)

`sched start` runs a tick loop (default 60s, `--interval` or `reconcile_interval_ms`)
where every mechanical supervision decision is code, not remembered prose:

1. **Dispatch (AC1)** — a runnable unit is spawned as a detached agent process
   (`claude -p --output-format stream-json --verbose --model <tier model>` by default —
   `json` buffers the whole session into a single write at exit, which left a 0-byte log
   for any dispatch killed before a clean exit (#524); opencode fallback;
   command/prompt/tier-models configurable), prompt on stdin, output appended to
   `runs/<unit>.log`. Each tier may fully override the command/model/prompt independently
   via `dispatch.tiers.<tier>` (#527) — a MIXED agent-CLI ladder, not just a different
   model on the same CLI: a unit can start on `opencode` for `mechanical`/`mid` and be
   rescued on `claude` at `strong`. `dispatch.tiers` is additive over the top-level
   `command`/`tier_models`/`prompt` shorthand — any field a tier leaves unset falls back
   to the shorthand, so an existing config with no `tiers` resolves exactly as before.
   The intended arrangement (#680) is cheap open-weights for member implementation and a
   stronger model for the judgment steps that actually need it. Worked example —
   opencode/GLM for the implementing tiers, claude/opus kept for `strong`:

   ```json
   {
     "dispatch": {
       "tiers": {
         "mechanical": { "command": ["opencode", "run", "--auto", "--format", "json", "--model", "{model}"], "model": "glm-5.3-flash" },
         "mid":        { "command": ["opencode", "run", "--auto", "--format", "json", "--model", "{model}"], "model": "glm-5.3" },
         "strong":     { "model": "opus" }
       }
     }
   }
   ```

   (`strong` sets only `model`, so its command falls back to the default claude template.)
   What an engine is ACTUALLY running is always visible in two places, added in #680: the
    `Dispatch (default): …` line in `sched status` (and its `--json` `dispatch` field), and the
    `▶ sched dispatch (default): …` banner `sched start` prints once at startup — both show
   `tier=agent/model` resolved exactly as spawns resolve. Note the inverse trap: running
   the batch FROM opencode/GLM does not make it run ON opencode/GLM — without a
   `dispatch.tiers` override every tier dispatches the default claude template regardless
   of which agent CLI drove the prep, so a run intended as an open-weights arm must
   assert its dispatch config before it starts (see #592).
   The opencode fallback runs `opencode run --auto …` (#506) — a git
   worktree is an `external_directory` to opencode, whose default `"ask"` policy a headless
   session can only auto-reject, killing the agent mid-phase; `--auto` approves any request
   not explicitly denied. pid, phase, role, and last-progress are persisted in `state.json`.
   Agents are unref'd: they survive a sched crash (restart reconciles by pid). The default
   full-cycle and fix prompts (`DEFAULT_PROMPT_TEMPLATE`, `DEFAULT_FIX_PROMPT_TEMPLATE`)
   append `NO_BACKGROUND_EXIT_INSTRUCTION` (#497) — a headless session ends the instant the
   model stops responding, so an agent that starts a long build/test command and reports
   "waiting for it to finish" abandons the run with the subprocess still going; the
   instruction tells it to run such commands in the foreground and wait, or poll until
   they finish. `DEFAULT_REPORT_PROMPT_TEMPLATE` is excluded — it never spawns a long
   command. The prompt instruction alone was not enough (#591): agents kept arming the
   `Monitor` tool to wait on a background command and ending their turn anyway, which the
   engine can only see as an unverified exit. Every `claude`-family command template
   (top-level `command` and each tier's own `commandTemplate`, #527) gets
   `--disallowedTools Monitor` appended automatically — set `dispatch.disallowed_tools: []`
   in `config.json` to opt out, or list your own tools to deny instead of the default
   `["Monitor"]`. Matched on the binary's basename, so an absolute or wrapper path
   (`/usr/local/bin/claude`) still gets it; never applied to a non-`claude` command or one
   that already carries the flag itself, so an `opencode` tier is unaffected. Since #685
   the same commands also get `--settings` carrying a `PreToolUse` hook that DENIES
   background execution outright: any `Bash`/`Task` call with `run_in_background` set is
   blocked at the tool layer (exit 2, the deny message fed back to the model), so the
   agent runs the command in the foreground instead — the failure mode can no longer
   occur on a `claude`-family dispatch, not merely be discouraged. The guard is
   independent of `disallowed_tools` (the `[]` opt-out removes only the flag), never
   applied to a non-`claude` command, and skipped when the template already carries its
   own `--settings` (an operator's settings file is authoritative). `opencode` tiers have
   no settings surface: there the prompt instruction plus the engine's `announced-wait`
   classification carry the load — a clean exit whose final message announces a wait on
   background work is redispatched at the SAME tier without consuming an escalation rung
   (#685), instead of burning a tier on a known-recoverable condition.
2. **Completion verification (AC2)** — an agent exiting is never proof of completion.
   On exit, the unit completes only when ground truth confirms it: the issue's latest
   runstate milestone is `report done`, or GitHub says the issue is closed — except a
   report-agent slot (`role: 'report'`), whose issue is already closed at merge: the
   closed signal is suppressed and only a `report done` milestone completes it (#500).
   An unverified exit is evaluated for retry or escalation. A `report done` milestone
   must also postdate the slot's own `spawned_at` (±60s clock-skew tolerance, #575) — a
   re-enqueued issue's PREVIOUS run's report milestone is ignored (journaled
   `stale-milestone-ignored`, at most once per dispatch since #610) rather than instantly
   completing a freshly-spawned agent on
   its first reconcile tick; a legacy slot with no `spawned_at` degrades to the old,
   unfenced check. Batch members get the same fence on their own completion signal
   (`isMemberComplete`, `phase=review status=done` on the member-trail vocabulary — `mode=slot` or `batch=<id>`, #677).
3. **Reconciliation tick (AC3)** — every tick detects externally-advanced state (someone
   finished the work outside sched → complete, kill the leftover agent, reclaim the
   slot), orphaned pids after a restart (dead pid on a running slot → exit rail →
   verify), and progress (a new milestone `at=` or a new pushed commit — the branch from
   the setup milestone watched via `git ls-remote`).
4. **Stall recovery (#1390)** — a timeout or exit without evidence of work
   retries on the same tier, even on the strongest model. An unverified exit
   after model usage, a tool call or a new milestone can advance the tier.
   These retries share a two-attempt cap. A third failure blocks transitive
   dependents. Provider errors still use the separate dispatch-health pause.

   A current trusted gate with `verified=branch,head` and `resumed_from=review`
   uses the configured review timeout even if `next=setup`. The short takeover
   watch remains in force until milestone or pushed-head progress.
   At the deadline the engine checks up to 512 KiB of this dispatch's OpenCode
   JSON output for completed review tasks and increasing TAP or passed-test
   counts from test commands. It remembers up to 32 call IDs per dispatch.
   The event time anchors progress. Plain log output and live PIDs do not.
   A progress event never establishes a passing test result. Tracked gates
   require a matching HEAD, worktree fingerprint, capability and context plus
   a successful exit and matching envelope. HEAD-only records must be rechecked.

   One exception (#596): before failing
   terminally for an UNVERIFIED EXIT (never a stall — a hung agent never had the chance
   to open anything), the engine asks ground truth whether the slot's branch already
   carries an open PR the milestone trail never recorded
   (`GroundTruth.openPrForBranch` → `gh pr list --head <branch> --state open`). A
   confirmed number parks the unit instead and the watcher owns it from there. It fails
   closed: a report slot (no branch of its own), an unknown branch, an unusable payload
   or an unreachable lookup all take the terminal path — only a confirmed PR the fleet
   itself opened parks. Which of those it was is recorded on the `unit-failed` entry as
   `pr_check=none|unreachable|no-branch`, so "we checked, there was nothing" is
   distinguishable from "`gh` was down and we wrote off a unit whose PR may have been
   mergeable" — the ambiguity that stranded imboard-monorepo#3999. The timeout is **phase-aware** (#495):
   the `implement` phase alone can run 1-3h on a large monorepo with zero intermediate
   milestone or pushed commit, so it gets a longer built-in default (90 min,
   `DEFAULT_PHASE_STALL_TIMEOUT_MS`) than every other phase's 30-min default — selected by
   the phase now IN FLIGHT (a verified resume overrides the gate's generic `next=setup`,
   otherwise use the last milestone's `next=`;
   before any milestone posts it falls back to the slot's own phase). A built-in phase
   default is a FLOOR against the global `stall_timeout_ms` — raising the global never
   silently shortens `implement`'s allowance. Override any phase via
   `dispatch.phase_stall_timeout_ms: { "<phase>": <ms> }` in `config.json` (validated
   against the known phase vocabulary — an unrecognized key is a config error, not a
   silent no-op); an explicit override always wins verbatim, even below the built-in
   default. A phase not listed keeps its built-in default (floored by the global) or
   falls back to the global `stall_timeout_ms` outright.
5. **Immediate refill (AC5)** — a slot freed by a terminal state is refilled in the SAME
   tick; a runnable unit never waits while a slot is idle (pinned by a regression test).
   Refill was always synchronous; what previously had no journal trace was the release
   itself — see `slot-released` below (#525).
   **Auto-upgrade and child supervision (#1244):** `sched start --auto-upgrade`
   (including `--once`) defers installation and process replacement while any
   recorded slot agent is alive, or this engine/its tick worker still owns a child
   awaiting its exit callback. This includes parallel members, tail, fix and report
   agents, even after their slot is released. Upgrades retry at later tick boundaries
   once those agents drain; the old engine never writes after installing the update.
   On Linux a `/proc/<pid>/stat` state of `Z` is dead for reconciliation, not an
   unkillable agent. Owned children are reaped by libuv when their event loop runs;
   detecting `Z` alone does not reap a child adopted from an older engine image.
   If Linux reports inherited zombies after all live agents and known child
   callbacks drain (including after a tick-worker crash), the engine exits with
   code 75 instead of re-executing: the OS reaper collects the children and the
   service/watchdog starts a fresh process on retained state. An unsupervised
   engine must be started again by its operator. A deliberate upgrade deferral
   is journaled as `engine-auto-upgrade-deferred` with recorded slot/PID and child
   information; unchanged deferrals are deduplicated, and drain is recorded once.

   To recover an existing `agent-unkillable` batch without abandoning its work:
   `ai-dossier sched resume --batch <id> --project <slug>`. It rechecks every
   recorded batch/member agent's PID and start identity under the state lock and
   refuses while any is genuinely alive. Once all are dead (including zombies),
   it resumes the retained executing position. Members, landed commits, worktrees,
   branches and dispatch profile stay intact; the next tick finishes the original
   member decision. This does not toggle the global pause state. Avoid `abandon`
   when the goal is to keep the batch.
6. **Journal (AC6)** — every event (assigned, spawned, exit-detected, external-advance,
   progress, stalled, redispatched, fence-written, fence-failed, unit-failed,
   dependents-blocked, slot-released, suspect-dispatch, dispatch-unhealthy, dispatch-failure,
   run-log-recorded, run-log-no-usage, run-log-skipped, run-log-failed, engine-stale,
   engine-auto-upgrade-attempted, engine-auto-upgrade-failed, stale-milestone-ignored, …) is
   appended to `events.jsonl`; `sched status` shows the live phase per unit, plus each
   slot's `gen` and `fenced` state (#504).
   `engine-stale`/`engine-auto-upgrade-attempted`/`engine-auto-upgrade-failed`
   (#537) are journaled OUTSIDE the engine — `sched start`'s CLI-side staleness check
   appends them directly, not through `tick()`. The label events
   (`label-blocked`/`label-check-failed`/`label-cleared`) come from BOTH sides: `sched
   enqueue` appends the first two at enqueue time before dispatch (#507), and since #544
   the engine appends all three from its own per-tick label re-check. `slot-released` (#525) marks the exact tick a held
   slot reaches `idle` on a per-issue dispatch terminal path — verified completion,
   external-advance, a direct failure, a blocked dependent's release, or a
   detached-ship park — carrying the freed `slot` id and a closed `reason`
   (`verify-complete` / `external-advance` / `unit-failed` / `report-failed` /
   `dependents-blocked` / `parked`, the exported `SlotReleaseReason` union), journaled
   right after that path's own cause event so an occupancy report reads release time
   directly instead of inferring it from the next `assigned` on that slot. Not yet
   journaled by `sched abandon` or by batch-slot release, which walk a slot to `idle`
   through their own copies of the same edge table (tracked as a follow-up).
7. **Dispatch-health pause (#505)** — an unverified exit within `SUSPECT_DISPATCH_WINDOW_MS`
   (60s) of a slot's last progress is `suspect-dispatch`: real work rarely produces zero
   milestones that fast, but an operator-billing quota/auth wall (a Claude Code weekly
   limit, a provider credit cap, …) that rejects the agent's very first request does,
   every time. `DISPATCH_UNHEALTHY_THRESHOLD` (2) consecutive suspect-dispatches from
   DIFFERENT units — the cross-unit correlation that tells a wall apart from one unit's
   own flakiness — auto-pauses new assignments (`state.paused = true`, journaled
   `dispatch-unhealthy`) exactly like `sched pause`: already-live slots keep running, only
   new assignments stop, including report-agent dispatch. The per-unit stall/escalation
   ladder above is unchanged — this only stops MORE units from being dispatched into a
   known-bad wall. A healthy dispatch outcome (verified completion or park) resets the
   streak; the pause itself clears only via `sched resume` (never automatically — an
   operator's explicit "I've addressed this," not a heuristic that could re-dispatch into
   a wall that hasn't actually cleared), which also clears the streak so `sched status`'s
   warning doesn't linger against a wall the operator already acted on.

   **Confirmed dispatch failures (#629)** are a SEPARATE, deterministic signal alongside
   the timing heuristic above: a dispatch result carrying `api_error_status` or
   `terminal_reason: "api_error"` (`parseDispatchApiError`, `@ai-dossier/core`) is a
   confirmed provider wall — a 429 spend/rate limit, an auth failure the provider itself
   rejected — never an agent that ran, journaled **`dispatch-failure`** with the
   provider's own status/reason/message and reset time (when supplied). Unlike
   `suspect-dispatch`, a repeat from the SAME unit COUNTS toward its own
   `consecutive_dispatch_api_errors` counter — no cross-unit correlation is needed when
   the classification is a parsed field rather than a timing inference, and the incident
   that motivated this (a batch tail respawning nine times in 33 minutes) was the SAME
   unit throughout. At the same `DISPATCH_UNHEALTHY_THRESHOLD` it reuses `setPaused`/
   `dispatch-unhealthy`. The redispatch itself does NOT escalate — same tier,
   `recoveries` unchanged, `ESCALATION_CAP` never consumed, since a spend wall is not the
   issue's fault — so once paused, BOTH the per-issue rail (`enterRecovery`/
   `reconcileRecovering`, held in `recovering` until `sched resume`) and every batch
   respawn wedge in `runBatchTick` (tail, member continuation, fix, report, and the
   `ready` → `claimAndSetup` claim — `runValidate`'s local suite run is unaffected) stop
   respawning into the wall, which previously ignored `paused` entirely. (Unverified
   tail/report exits that are NOT API errors are capped separately since #832 —
   `respawn-cap:tail`, or a merged batch closed without its report.) `dispatch-
   health.ts` is its own module (not `engine.ts`) specifically so it is shared by BOTH
   dispatch paths without `engine.ts` and `batch-dispatch.ts` importing each other.
   Batch dispatch logs (per-role, append-mode) are fenced to `log_offset_at_spawn`,
   stamped by each batch spawn function — a later dispatch that dies with NO result event
   at all is never misclassified against a stale `api_error` result left in the same log
   file by an earlier attempt. A verified completion/park resets the streak on the
   per-issue path; a successful member/tail/report resets it on the batch path; `sched
   resume` resets it on both.

Config schema moves to 1.4.0 (#527): `dispatch` gains `tiers` — a per-tier
`{ command?, model?, prompt? }` spawn spec. `command`/`tier_models`/`prompt` remain valid
as the shorthand and are the fallback for any field a `tiers` entry leaves unset, so a
1.3.0 config with no `tiers` at all resolves identically to before — there is no on-disk
migration, only resolution-time fallback in `resolveDispatch`.

Config schema moves to 1.6.0 (#562): `dispatch` gains `suite_command` — an explicit argv
override for the aggregate batch-suite command, the middle tier of the new resolution
 order (active `cap run test.full` manifest → `dispatch.suite_command` → a repo-detected safe
 default that never forwards extra flags through an unrecognized wrapper script). An active
 `test.full.timeout_ms` applies only to the cap run; a timeout is terminal rather than a
 retry through a guessed fallback. Also new:
the `blocked` `BatchStatus` and `batch-blocked` journal event — an unreadable suite report
blocks the batch (worktree and every member commit preserved) instead of dissolving it,
distinct from `dissolving`'s "a red suite named no offender." `blocked` is a new
persisted-field *value*, not a new field, so no `state.json` schema-version bump or
backfill is needed on load — but it is NOT downgrade-safe: an older build's
`BATCH_STATUSES` (derived from its own `BATCH_TRANSITIONS`) will reject a `state.json`
containing a `blocked` batch with "unknown batch status", bricking that project's whole
`SchedStore.load()`. Resume or abandon any blocked batch before downgrading past this
version.

Config schema moves to 1.7.0 (#563): a new top-level `dissolve_policy` key —
`{ fraction, min_evictions_before_dissolve }`, both required when the key is present —
overrides the batch dissolve threshold (default `{ fraction: 1/3,
min_evictions_before_dissolve: 1 }`, RFC-0001 §F.8's ⅓ with no additional floor). An
absent key falls back wholesale to the default; an invalid one degrades the WHOLE config
file to built-in defaults, same as every other config field (`loadConfig`'s
degrade-to-defaults contract). This release also adds the `partial` `dissolveBatch`
strategy and the `batch-preserved` journal event (see Batch failure recovery above) — both
are behavioral, not persisted-shape changes, so they carry no schema-version bump of their
own.

Config schema moves to 1.8.0 (#565): a new top-level `default_batch_priority` key
(integer) — the `BatchEntry.priority` a batch gets when created with no explicit
`batch_priority` (see Unit priority below). Absent → `DEFAULT_BATCH_PRIORITY` (10); an
invalid value degrades the whole config file to built-in defaults, same contract as every
other field.

Config schema moves to 1.9.0 (#707): `dispatch.dispatch_profiles` names complete
dispatch configurations for batch runs. A profile has the same `command`, `tier_models`,
`prompt`, and optional per-tier `tiers` overrides as `dispatch`; the batch records the
profile name at enqueue time, and every member, tail, report, and recovery agent resolves
through that profile. For example:

```json
{
  "dispatch": {
    "dispatch_profiles": {
      "claude": { "command": ["claude", "-p", "--model", "{model}"], "tier_models": { "mechanical": "haiku", "mid": "sonnet", "strong": "opus" } },
      "glm": { "command": ["opencode", "run", "-m", "{model}", "--"], "tier_models": { "mechanical": "glm-flash", "mid": "glm", "strong": "glm-strong" } }
    }
  }
}
```

Use `sched enqueue --mode slot --batch <id> --dispatch glm` to select a profile
explicitly. Without `--dispatch`, a new batch detects Claude Code from `CLAUDECODE` or a
configured agent binary in its parent process chain. Detection is convenience only: if
profiles exist and detection is inconclusive, enqueue fails and names the available
profiles rather than silently choosing the default. `--dispatch` is intentionally rejected
for full-cycle entries; no profiles means legacy dispatch behavior remains unchanged.

Host defaults live at top-level `dispatch_profiles` in `~/.dossier/config.json`.
Scheduler projects inherit those profiles even before their own config exists. A
project's `dispatch.dispatch_profiles` overrides matching names only, leaving other
host profiles available. `sched status` reports every effective profile's source as
`user` or `project`.

Two engine-safety policies were explicit product decisions on #464:

- **Pid identity is hybrid-verified (decision 1, option C).** Every spawn records the
  child's `/proc/<pid>/stat` start-time and persists it in `state.json` (`pid_start`);
  `kill`/`isAlive` refuse a pid whose current start-time no longer matches — a reused
  pid is never signalled, across engine restarts too. Platforms without `/proc`
  (macOS/Windows) and legacy pids without a recorded start-time stay best-effort.
- **Unreachable ground truth pauses decisions (decision 2, option A).** A FAILED
  milestone poll (`undefined`) is distinct from a verifiably-empty trail (`null`):
  while a poll is unreachable (gh auth expired, `ai-dossier` missing from a cron PATH,
  network down), stall and verify-fail decisions pause for that unit — an outage can
  never kill a healthy agent or fail a unit as "unverified". An agent that exits during
  an outage holds in `verifying` until truth returns. Each pause is journaled as
  `ground-truth-unreachable` — since #632 once per unbroken streak (carrying `since` and
  `ticks_persisted`) rather than once per tick, re-announced every 20 ticks and re-armed
  when truth recovers and fails anew, so an outage across `max_slots` units no longer
  emits one line per unit per reconcile interval. Two sites are deliberately undeduped:
  `failOrAdoptOpenPr`, which is terminal and so fires at most once per dispatch, and
  `runTeardownFor`, which is audited but not yet fixed (#636).
- **A completion milestone is fenced to its own dispatch (#575).** `isVerifiedComplete`
  (issues) and `isMemberComplete` (batch members) both accept the current dispatch's
  `SlotEntry.spawned_at` and reject a `report done` / `review done mode=slot` milestone
  that predates it (±60s clock-skew tolerance) — a re-enqueued issue or a member re-added
  to a fresh batch run must not read as instantly complete against a PREVIOUS run's
  milestone. The rejection is journaled as `stale-milestone-ignored`; `spawned_at=null`
  (a legacy slot) degrades to the old, unfenced check.

  #610: the event is emitted at most ONCE PER DISPATCH, on both rails. The decision is
  stamped on `SlotEntry.stale_milestone_ignored_for` and compared against `spawned_at`
  itself, so a redispatch's new `spawned_at` re-arms it for free — no reset at any spawn
  site. Previously it re-fired every reconcile tick for as long as the stale milestone
  stayed latest (~20 identical lines for a 40-minute unit, each forwarded to Telegram by
  `tick.sh`, burying the events an operator is actually watching for). The entry's `at`
  is the time the ENGINE made the decision and `milestone_at` is the ignored milestone's
  own timestamp — one vocabulary for both emitters (`journalStaleMilestoneIfIgnored` in
  `engine.ts`, `reconcileMemberSlot` in `batch-dispatch.ts`), so nothing reading
  `events.jsonl` has to know which rail produced a line to know what `at` means.

This applies to `issue:<n>` unit dispatch (`dispatchAssignments`). `batch:<id>` units run
through a separate pass with its own claim/reconcile logic — see
[Batch dispatch (#523)](#batch-dispatch-523) below.

### Waiting for a red base branch (#1418)

A unit whose agent exits on `ship blocked reason=base-red` is parked, not recovered: the CLI
proved that its PR is blocked only by security advisories the base branch has too
([how](../../cli/README.md#waiting-for-a-red-base-branch-1418)). It holds no slot and spends no
retry or escalation. The entry carries `reason: base-red:<check>` and `base_wait_checked_at`, and
`sched status` lists it as "waiting for its base branch".

Every 10 minutes (`BASE_WAIT_CHECK_INTERVAL_MS`), and for one unit per tick, the engine runs
`ai-dossier runstate base-wait check --escalate`:

- `ready`: the unit goes back to `queued`. The next tick reads its hold labels and dispatches it;
  the run resumes at ship. A second base failure starts a new wait.
- `expired`: the unit fails with `base-wait-expired`, and its dependents block. The CLI has told
  the issue, once.
- `none`: someone is running the issue by hand. The unit keeps waiting, so that a merge or a new
  base failure is still noticed.
- `unknown`, or no answer: keep waiting. The first such check in a row and every 20th after it are
  journaled as `ground-truth-unreachable` with `condition: base-wait-unanswered`.

The check needs an `ai-dossier` of at least 0.112.0 on the engine's PATH. A wait that never gets
an answer still ends 78 hours after the unit parked: the engine adds the `decision-pending` label,
comments on the issue, and fails the unit. If GitHub refuses the comment, it tries again for
6 hours, then fails the unit without it and says so in the journal. With more than three
waiting units the interval grows, because each check makes dozens of GitHub reads.

The PR watch still accepts a merge and fails on a closed PR. It ignores conflicts,
`auto-merge-blocked` and `no-merge-mechanism` during the wait, because resuming is what deals
with them.

### Supervised deployment (#679, #945)

**The way to run the engine is `ai-dossier sched service install`** (run it from the project's
checkout). The engine is safe to kill at any instant, but it cannot restart itself — the service is
what makes it come back by itself, so no session ever has to start, stop or babysit it.

```bash
ai-dossier sched service install [--alert-issue <n>]   # systemd user unit; cron watchdog if no systemd
ai-dossier sched service install --path-prepend <dir>   # put <dir> first on the service PATH, and remember it
ai-dossier sched service install --takeover             # move an engine started by hand under the unit
ai-dossier sched service status                         # supervised? engine live? heartbeat? gates in flight (#1233)?
ai-dossier sched service uninstall
```

- **systemd** (default when a user manager is running): writes
  `~/.config/systemd/user/dossier-sched-<project>.service` — `Restart=always` (a clean exit, such as
  a graceful stop, comes back too) with **crash-loop bounds**: exponential `RestartSec` backoff
  (10 s up to 300 s, systemd >= 254; older versions keep 10 s) and `StartLimitBurst=10` per
  `StartLimitIntervalSec=600` — past that the unit is left `failed` for an operator
  (`systemctl --user reset-failed <unit>`); `KillMode=process`, `TimeoutStopSec=60`
  (`ENGINE_SERVICE_STOP_TIMEOUT_SEC`: the engine's own 45 s stop deadline plus a 15 s margin, so its
  `stop-timeout` line is journaled before systemd's SIGKILL, #1301), `WorkingDirectory` = the project's
  **main checkout** (never a linked worktree; validated against `--project`, override with
  `--repo-dir`), and the service `PATH` (see **Service PATH** below). Install refuses
  node / entry-point / repo paths that are missing, relative, or under a temp or `worktrees/`
  directory, and warns that an nvm node path must be re-pinned (re-run `install`) after a node
  upgrade. It runs `sched start --auto-upgrade` (opt out with `--no-auto-upgrade`); after a
   completed tick and after all recorded agents and owned children drain, a stale engine
   installs the latest CLI and re-execs the same command before another state write. The
  new version migrates state on load; older engines reject newer schemas. If the Node runtime
  cannot replace the process directly, exit code 75 asks systemd/the watchdog to restart the
  updated entry point.
  Output goes to the journal (`journalctl --user -u <unit>`) and the durable trail is the
  project's `events.jsonl`. Run `loginctl enable-linger $USER` once so it starts at boot without a
  login. Before installing the memory-limited unit for the first time, drain existing
  episodes. Only newly dispatched episodes enter separate scopes. Preserve the existing
  install options as described in the [CLI guide](../../cli/README.md).
  Re-running `install` restarts an existing unit (agents keep running), including after
  a render-only update. Installation reloads the manager, enables and starts/restarts the unit,
  then allows 10 seconds for loaded/active state and a live engine lease matching its MainPID.
  Failed activation or readiness exits nonzero with systemd diagnostics; the unit may already
  be enabled/running, so inspect `systemctl --user status <unit>` and
  `journalctl --user -u <unit>` or remove it with `sched service uninstall`.
  `WorkingDirectory=` is unquoted with percent specifiers escaped. Systemd mode refuses
  paths containing `.` or `..` segments, quotes, backslashes, control characters and trailing whitespace;
  ordinary interior spaces are supported. `service status` exposes load state and load errors
  in human output and in JSON (`systemd.loadState`, `loadError`, `error`). Cron and render-only
  installs do not perform the engine-readiness check.
- **Service PATH** (#1302, systemd and cron): the installing shell's PATH, absolute entries only,
  minus directories that will not outlive that shell: anything under the temp directory, `/tmp`,
  `/var/tmp`, `/run/user/`, fnm's `fnm_multishells/` or a `worktrees/` directory, `~/.claude/*` (except `~/.claude/local`), and any path
  with a directory named by a bare hash or UUID. Install prints what it left out, and which of `node`, `npm`,
  `git`, `gh` and `claude` the shell ran from there. If node's own
  directory is not on that PATH (fnm, for example), it takes the place of the first entry left out;
  if nothing usable remains, the system directories are used. A systemd drop-in that sets `PATH`
  still overrides the unit.
- **`--path-prepend <dir>`** (#1302, repeatable) puts a directory first, for example one with a `gh`
  wrapper. It is stored in `<sched-dir>/service.json`, so a later `install` from any shell keeps it,
  and `uninstall` leaves it there. Passing the option again replaces the stored list;
  `--no-path-prepend` clears it. `--print` shows the result without storing anything; `--no-activate`
  does store it. The directory must exist, be absolute, contain no `:`, and not be one the PATH filter
  above would leave out. A stored directory that has since disappeared only causes a warning. An
  invalid `service.json` stops the install instead of dropping the list.
- **Standby** (#1302): while an engine outside the unit holds the lease, each start of the unit exits
  0 with `already running (pid N)` and systemd retries it, at most 5 minutes apart, so the unit takes
  over when that engine exits. `service status` and the `sched start` notice report this as
  `supervised (standby; pid N holds the lease)` (`standby.holder_pid` in `--json`; null, with the text
  saying the lease is free, between that engine's exit and the next retry). The refused start records
  itself in `<sched-dir>/engine-standby.json`. Only a unit in `auto-restart` whose last run is the
  recorded one counts, so a crash-looping unit is still reported as NOT supervised. A plain `install`
  in this state exits nonzero but leaves the unit standing by. On systemd < 254 the retries stay 10 s
  apart and reach `StartLimitBurst`, which leaves the unit `failed` and not supervised.
- **Takeover** (#1302, systemd only): `install --takeover` moves the lease from such an engine to the
  unit. It starts the unit first and waits up to 30 s until the unit's own engine was refused the lease;
  a unit that cannot run an engine leaves the current one untouched. An engine then comes back even if
  the installer dies. It
  journals `engine-takeover`, sends SIGTERM to the lease holder, waits up to 130 s for it to exit (its
  agents and gates keep running), restarts the unit and runs the readiness check. Success means the
  lease belongs to the unit's MainPID. It signals only a process confirmed as this project's engine:
  the pid's start time matches the lease (a reused pid is refused), its command line is `sched start`,
  and its `--project` (or its cwd's repository) is this project. Otherwise it exits nonzero before
  writing anything. Identity is checked again right before the signal; a refusal there signals nothing
  and leaves the unit standing by. It never sends SIGKILL: if the engine does not exit, install fails
  and the unit stands by (on systemd < 254 it may be `failed` by then; the message says which).
- **cron fallback** (no systemd): a tagged crontab block with `@reboot` and a per-minute
  `sched ensure-running` watchdog (`%` is escaped for cron). The watchdog starts a detached engine
  (output to `<sched-dir>/engine.log`) when no live engine holds the lease, after raising the
  once-per-episode stale-lease alert; a healthy minute does nothing (no `gh` call). Restarts back
  off exponentially while the engine keeps dying: at a 60 s cadence the first restarts are
  immediate, then gaps of 2, 4, 8 … minutes up to 30, and a live engine resets it. The existing
  crontab is read strictly — only "no crontab for <user>" counts as empty; any other `crontab -l`
  failure aborts the install and changes nothing. The engine takes the lease atomically, so two
  watchdogs — or a watchdog plus the systemd unit — never run two engines. To stop the engine on
  purpose under the watchdog: `sched ensure-running --disable` (`--enable` to resume).
- **Crash alerts are deduplicated:** repeats of the same alert kind within an hour are ONE tracking
  comment on `--alert-issue`, edited with a repeat count, not a comment per restart.
- `install` / `uninstall` exit non-zero and print `✗` when anything failed (systemctl, crontab).
  `--no-activate` renders the unit / cron block without calling `systemctl` or `crontab` and says
  plainly that nothing is installed; `--print` prints it.

The manual shapes below remain valid, and explain the rules the service encodes.

Two supported shapes, one rule: **dispatched agents must outlive the tick or engine that
spawned them.** Agents are spawned detached and unref'd precisely so they survive a sched
crash or restart (restart reconciles by pid) — any supervisor that tears down the process
tree on exit defeats that by construction. The symptom when it happens is cruelly
misleading. Agents that die without evidence of work get classified as
`unverified-exit` and consume the same-tier retry budget.

**Long-running engine** — `Type=simple` user service:

```ini
# ~/.config/systemd/user/dossier-sched-<project>.service
[Unit]
Description=dossier sched engine (<project>)

[Service]
Type=simple
ExecStart=%h/.local/bin/ai-dossier sched start --project <project>
Restart=on-failure
# Kill ONLY the engine process on stop/restart. The default (control-group)
# kills every dispatched agent with it — the engine's own restart would then
# read those deaths as failed runs and escalate the units (see above).
KillMode=process

[Install]
WantedBy=default.target
```

**One-shot tick** — cron or a `Type=oneshot` unit running `sched start --once` needs the
same rule: the tick exits immediately after dispatching, so under the default
`KillMode=control-group` the control group is torn down while every freshly spawned agent
is still starting — EVERY tick kills EVERY agent it dispatched. `KillMode=process` on the
unit (or spawning each agent into its own transient scope,
`systemd-run --user --scope --collect …`) is required, not cosmetic.

Verify a deployment survives its own ticks: dispatch one unit, let the tick or engine
process that spawned it exit, and confirm the agent process is still alive 60 seconds
later (`ps -p <agent-pid>`), with `run-log-no-usage` absent from the project's
`events.jsonl` for that unit.

Note the engine's own log (redirected stdout) carries one `✓ [ts] …` line per tick even
when a tick does nothing (`nothing to do`) — a log that stops growing while
`systemctl status` still says `active (running)` means the loop died silently, which is
the failure mode #679 fixed: the engine exited cleanly after its first tick because its
inter-tick sleep handles were unref'd.

### Engine exit logging, heartbeat and crash alerts (#945)

The engine must never die silently. Every exit the process can observe writes a final
`engine-exit` journal line with its `reason` (every cause is kept: a crash during a stop
adds a second line with its stack):

| reason | cause | lease |
|---|---|---|
| `signal:SIGTERM` / `SIGINT` | graceful stop: finish the tick (or, since #1301, park it), agents keep running. A `engine-stopping.json` marker is written first; a second signal exits at once (`signal-repeat`); a hard deadline (`DEFAULT_STOP_TIMEOUT_MS`, 45 s) forces `stop-timeout` if the stop never completes. Since #1301 a stop that finds the tick waiting on a recorded gate appends a second `signal:<SIG>` line `gate <cap> pid N left for adoption (started … in …; logs …)` — or, when the tick was about to launch a gate, `stop requested before launching gate <cap> in <cwd>; …` — clears the stopping marker and exits 0 at once. A stop that lands during an `--auto-upgrade` install appends one naming the install it did not re-execute | released |
| `signal-ignored:SIGHUP` | SIGHUP never stops the engine (nohup / a closing terminal must not kill an unattended engine); journaled, engine keeps running | kept |
| `normal` | the loop returned after a stop request (or `--once` finished its tick) | released |
| `stop-timeout` | a requested stop was still running at the deadline; forced exit. The detail names the gates this engine launched or waits on, and an unrecorded gate holding the stop (#1301) — or says there was no gate in flight (a non-gate step: teardown, warm-up, git/gh call), or that the in-flight records were unreadable | released |
| `uncaught-exception` / `unhandled-rejection` | crash, stack in `detail`, exit code 70 | **kept** as the crash marker |
| `process-exit` | a bare `process.exit()` nothing else logged | released |
| *(no line)* | SIGKILL — the OOM killer, or a host process reaper (cron jobs killing long-lived TTY-less `node` processes); check `journalctl -k`, allowlist `ai-dossier sched` / `ai-dossier cap run` in reapers (#1233) — unobservable | left stale |

The exit logger is installed immediately after the lease is acquired, so no later startup
step can exit unlogged. A tick that is blocked in a synchronous call cannot run signal
handlers, so every synchronous exec on the tick path is timeout-bounded (`defaultExec`: 120 s;
the engine's own execs have explicit budgets) and the stop is therefore bounded too.
Since #1233 the continuous `sched start` loop runs each tick in a worker thread
(`DOSSIER_SCHED_INLINE_TICK=1` restores the inline tick; `--once` is always inline), so
SIGTERM/SIGINT are handled and journaled at once even during a 25–55 min batch gate. The
graceful stop reaches the tick too (#1301): the main thread shares its stop flag with the
worker, so a stopping tick starts no new dispatch, batch pass or gate, and a tick waiting on a
recorded gate parks — the engine journals the gate left for adoption, releases the state lock
and lease and exits within seconds. A stopping tick's first skipped step is journaled once
(`engine-stop-deferred`). The gate runs in its own process group, keeps running, and the next
engine adopts it from `<state>/in-flight/` instead of launching a duplicate. An UNRECORDED gate
(its in-flight record could not be written) is never left behind — the stop waits for it and a
`stop-timeout` names it. The service unit's `TimeoutStopSec` (`ENGINE_SERVICE_STOP_TIMEOUT_SEC`,
60 s) outlasts the engine's own 45 s deadline, so a stop busy elsewhere still journals its
`stop-timeout` before systemd's SIGKILL.

The lease's `updated_at` is a heartbeat rewritten (compare-and-swap on the lease id) every
tick and, since #1233, every 30 s while an off-thread tick is waiting on a live gate this
engine launched or adopted, within that gate's own deadline (`waitingOnLiveGate`; a hard
4 h ceiling backs it up) — a tick stuck anywhere else still goes stale; `sched status` shows it. A live pid whose heartbeat is older than the hung threshold
(10 x the reconcile interval, never under 5 min; `$DOSSIER_SCHED_HUNG_INTERVALS` overrides
the multiplier) with unfinished work is an `engine-hung` warning/alert. Visible alerts are
journaled, printed to stderr, and posted as a comment when a tracking issue is given
(`--alert-issue <n>` or `$DOSSIER_SCHED_ALERT_ISSUE`; validated at `sched start` startup):

- `engine-restarted-after-crash`: a `sched start` reclaimed a lease whose holder died without
  releasing it (crash, SIGKILL, OOM). If the previous engine had begun a stop (marker for the
  same pid) it is reported as `stop-interrupted` (a wedged stop), not a crash.
- `stale-engine-lease-alert`: the lease holder is dead (`reason=stale-lease`) or alive but
  hung (`reason=engine-hung`) while work is unfinished. Once per episode (an `O_EXCL` marker
  file, so racing watchers cannot double-alert); raised by a watcher — `sched status --alert`
  (cron-able). An unwritable store never makes the watcher throw.
- Since #1233 these alerts name the SIGKILL suspects (`SIGKILL_SUSPECTS_HINT`: oom-kill,
  host process reapers) and list the gates recorded in `<state>/in-flight/`
  (`describeInFlight`), which the next engine adopts instead of relaunching.
- `engine-blind-alert`: the engine is alive but cannot read GitHub — see
  [Blind engine detection](#blind-engine-detection-1300).

### Gate lifecycle and verification checkpoints (#1303)

Every tracked gate (the batch gate, the member gate, batch-setup's `worktree.prepare`) writes its
life to `events.jsonl`:

| Event | Meaning |
|-------|---------|
| `gate-launched` | started and recorded in `<state>/in-flight/`; `detail` says why a recorded result was not reused, if there was one |
| `gate-untracked` | started, but the in-flight record could not be written |
| `gate-adopted` | a gate another engine launched was taken over; `reason` is `live` or `finished`, `detail` names the adopting pid and the run's log directory |
| `gate-discarded` | such a gate was not used; `reason` is `dead`, `expired`, or `head-`, `tree-`, `capability-` or `context-` followed by `changed` or `unknown` |
| `gate-finished` | the verdict, in `outcome`: one of `cap run`'s four, or `no-verdict` when the gate died, could not be started (`reason: launch-failed`) or its envelope was not trusted. `detail` says why it did not pass |
| `gate-timeout` | killed by the scheduler at its own deadline. A capability that hits its manifest `timeout_ms` is a `gate-finished` with `automation-broken` |
| `gate-reused` | a member verification step was not run, because the same step already passed on the same state |

Each carries `capability`, `cwd`, `pid`, `launcher_pid`, `started_at`, `head` and `outcome` (`null`
until there is one), plus `unit` and `issue` when known. A gate that could not be started has no
`pid`, `started_at` or `head`.

After a restart, a member's verification (`typecheck.run`, then `test.focused`) resumes at the
first step without a result. A step is skipped only when the latest lifecycle event for that
worktree and capability, other than `gate-reused`, is a `gate-finished` with `outcome: ok`, for the
same batch and member, whose gate started under 24 h ago, and all of these are known and unchanged:
HEAD, the uncommitted state (tracked and untracked files), the capability's manifest entry, and the
batch variables it runs with. A pass that is journaled after a newer run has started (by an engine
that hung meanwhile) does not count. The state must also have been the same before and after the recorded
run. Anything else runs the step again, including:

- a member whose fork point cannot be resolved, or that runs in the shared batch worktree;
- a worktree whose state git cannot vouch for (assume-unchanged or skip-worktree files, a dirty
  submodule, more than 2,000 files or 64 MiB of changes); `detail` names the cause;
- a record further back than the last 16 MiB of the journal.

Not compared: git-ignored files (`node_modules`, build output, `.env`), anything outside the
worktree, and a rewrite git itself treats as no change (line endings under `text=auto`, a lossy
clean filter).

The batch gate and `sched resume --batch` never reuse a journaled result. They can still adopt a
gate recorded in `<state>/in-flight/`. Adoption also needs all four parts known and unchanged
since the launch, so after a restart a gate that writes non-ignored files into its own worktree is
waited for and then run again. A record left by an engine before 0.78.0 carries only HEAD, so it
cannot certify success. Wait for the live process and rerun against the current tree.

A finished gate is adopted once (#1314). Adopting it removes its record, so the next attempt on the
same state launches the gate (or reuses a recorded pass, as above). Discarding it removes the record
too, and the same attempt launches the gate. A launcher or another reader still using the result
keeps the run directory alive. Discarded diagnostics stay for about 24 hours from discard.
A later gate launch sweeps day-old `run-*` directories once no record or live reader needs them.

### Blind engine detection (#1300)

An engine whose own `gh` cannot read the repository (PATH resolves an unauthenticated `gh`,
an expired token, revoked app access) fails every GitHub poll with
`ground-truth-unreachable` while its lease heartbeat stays healthy — on hcc one ran 3.5 days
that way (#1299) with nothing alerting. `sched start` (cli) now probes
`gh api repos/{owner}/{repo}` with the engine's own environment before the first tick, again
every 10 min (`$DOSSIER_SCHED_BLIND_RECHECK_MS`; `$DOSSIER_SCHED_BLIND_CHECK=off` disables the
probe), and on the first `ground-truth-unreachable`
a tick journals while sighted. It journals only the transitions — `engine-blind` (`reason`
∈ `gh-not-found`/`gh-unauthenticated`/`gh-forbidden`/`gh-timeout`/`gh-api-failed`, `gh_path`,
stderr tail in `detail`) and `engine-sighted` on recovery, with no restart — raises the
`engine-blind` alert, and records the state in `<state>/engine-blind.json`. While blind,
`sched status` and `sched service status` print `ENGINE BLIND: … (since <ts>, gh=<path>)`
first (JSON: `engine_blind`) — only while the record describes a running engine (the live
lease holder's, or probed within two recheck intervals), so a stopped engine leaves no
stale line. A new engine that starts still blind journals `engine-blind` once more
(`still blind since …`); rechecks and `--once` runs never repeat it. The probe is async
(15 s timeout, SIGKILL), so it never blocks the event loop; a `gh` killed by an outside
signal (e.g. `systemctl stop`) is inconclusive, not blind. The engine keeps running:
dispatch-only work still has value. The `--alert-issue` comment usually cannot be posted —
the engine's `gh` is the thing that is broken — so a watcher outside the
engine raises it instead:

**`sched status --alert` (#1306)** reads `engine-blind.json` and, once the running engine has
been blind for 30 min (`$DOSSIER_SCHED_BLIND_ALERT_AFTER_MS`), raises the alert with the
**caller's** `gh` and journals `engine-blind-alert`. Until a second probe confirms the first
(the engine rechecks only between ticks, and a gate can hold one for an hour) it waits 4x as long.

- One comment per blind episode, however often it runs: the episode is the onset (`since`), so
  rechecks and engine restarts do not repeat it. `engine-sighted` ends it; the next episode
  opens a new comment.
- A comment that could not be posted is retried on the next run, after looking for one that
  GitHub accepted anyway.
- If the engine's own comment did get out in this episode, the watcher stays silent and journals
  nothing.
- A run without an alert issue warns on stderr once per episode and leaves the comment to a run
  that has one.

Nothing schedules this for you. Neither `sched service install` mode runs it (the cron
watchdog `sched ensure-running` only looks for a dead engine), so add it to the host:

```cron
*/5 * * * * cd <project checkout> && PATH=<dir of an authenticated gh>:<dir of node and ai-dossier>:/usr/bin:/bin ai-dossier sched status --project <owner-repo> --alert --alert-issue <n> >/dev/null
```

The `cd` is required: the comment is posted only when the current directory is the project's
repository. So is `--project`, the same slug the engine runs with: without it a failing `gh`
makes either side fall back to the directory name and use another state directory. Use a `gh`
login that does not share the engine's failure.

`engine-started` carries `tick_mode` (`worker`/`inline`), `supervised`
(`systemd`: systemd runs this engine or its unit stands by to take over, #1302; `cron`; `none`) and `gh_path`.

**#920's silent exit:** the log ended in `nothing to do`, which is just an idle tick's line.
Only SIGINT had a handler, so a SIGTERM/SIGHUP (another session's restart, a closing
terminal) killed the engine with no line and no lease release. That is now logged; if the
2026-09-29 cause was SIGKILL/OOM, the missing `engine-exit` plus the stale lease is now the
documented signature (`journalctl -k` for the OOM window).

### Restart never discards work (#945, #940)

Before the engine respawns an agent onto a worktree that already exists — a batch **tail**, a
batch **member** reusing its worktree, an issue **takeover** — it preserves whatever the dead
agent left there (`preserve.ts`):

- a WIP commit under the **non-branch** ref `refs/sched-rescue/<unit>-<timestamp>` (adds no branch,
  triggers no CI), holding every tracked change (`git add -u`, deletions and staged renames
  included), the unpushed commits, and those untracked / staged-new files that pass the **secret
  and size filter**, journaled as `work-preserved` (`branch` = the ref). **Only tracked changes and
  unpushed commits are ever pushed.** A rescue whose tree also holds untracked / staged-new files
  stays **local** (the ref lives in the local repo; the worktree and its `.git` survive a respawn
  anyway) and says `local only` in the journal and the respawn prompt. The final tree is filtered
  once more: any path new relative to HEAD (a rename into a secret name, `git add -N`, staged-new)
  matching `.env*`, `*.env.*`, `*.pem`/`*.key` (and `*.pem.*`/`*.key.*`), `id_rsa*`, `id_ed25519*`,
  `*credentials*`, `*secret*`, `*token*`, `*.p12`, `*.pfx`, `*.tfstate*`, `*.tfvars`, `kubeconfig`,
  `.kube/`, `.docker/config.json`, `.pypirc`, `.vault-token`, `.htpasswd`, `.s3cfg`, `.npmrc`,
  `.netrc`, `.ssh/` … is dropped. Untracked files over 1 MiB, past 500 files / 16 MiB, tracked
  changes over 50 MiB and submodule/nested-repo contents are not captured; they stay in the
  worktree and the journal / prompt count what was skipped and why. This filter is
  defence-in-depth: the rescue bypasses the pre-commit secret scan;
- **TTL is housekeeping, not privacy.** A pushed rescue ref is **world-readable on a public
  repository, and deleting a ref does NOT unpublish it** (GitHub keeps objects reachable by SHA).
  Rescue refs older than 14 days (by the timestamp in the ref name) are deleted locally and on
  origin (listed with `git ls-remote`, so refs pushed from other clones are covered) together with
  their `sched-rescue-pushed-<sha>` markers: at `sched start` and then daily outside the state
  lock. A ref whose remote deletion fails for any reason but "already gone" is kept and retried.
  Find live ones with `git for-each-ref refs/sched-rescue`;
- built with a throwaway index, so the worktree, its index and its HEAD are untouched — the
  respawned agent still finds the files in place, and preservation cannot itself lose work;
- idempotent: an unchanged tree reuses its existing rescue ref instead of minting one per tick;
- the respawned agent's prompt gets a `PRESERVED WORK` instruction naming the ref and forbidding a
  reset to the last pushed head. A failed push is journaled (`pushed: false` in the detail) and is
  not fatal; an unpreservable worktree journals `work-preserve-failed` and is left as it is.

A takeover's worktree path comes from a setup milestone (an issue comment), so it is acted on only
when `git worktree list` registers it in this repository, it is under the sanctioned `worktrees/`
roots, and it is not the main checkout. The registered branch must agree with any branch in the
milestone. A batch or competing issue claim, or unreadable competing ownership evidence, skips rescue.
The engine journals `work-preserve-failed` once per unit and reason and allows the respawn. **The takeover rescue runs outside
the state lock** (it shells out to `gh`, `git` and `git push`): a stalled unit enters recovery on
one tick and its takeover is spawned on the next, after the rescue. Takeover preservation is on
only when the engine is given a `rescueExec` (the CLI wires one, 120 s per call).

**Batch tail, respawn only:** when the previous tail exited unverified and its worktree holds
tracked changes or captured untracked files, the engine blocks respawn. A failed rescue treats
all dirty files as work. Excluded untracked logs alone permit respawn. If the NEWEST `gate.batch` row in `caps.jsonl` for that worktree (matched by realpath of `cwd`) is a
passing run on a **dirty** tree (`dirty: true` or `git_probe` set — #941's fields) newer than the
last pushed head while local work exists, the engine does **not** respawn. Rows without #941's
fields (the engine's own post-landing gate rows) and clean rows are never evidence; an older dirty
row is superseded by a newer clean or failed one. It blocks the batch `tail-dirty-worktree`, with the evidence and the
rescue ref in the journal and `sched status`. Commit or discard the work in the worktree, then
 `sched resume --batch <id>`. A tail that left only unpushed commits is respawned, told to resume
 from the rescue ref. `sched resume --batch` deliberately does NOT re-run this guard: by resuming, the operator has looked at the worktree.

### Zombie-run fencing (#504)

The ladder redispatches the SAME run, so a takeover inherits the run id and its milestone
trail. In the #472 race that turned out to be a hole: `enterRecovery` kills the pid it
knows about, but an agent it cannot see or signal — throttled, cwd outside the worktree —
survives, and nothing on the trail tells that agent it was replaced. Both runs implemented
the same issue, and both kept posting milestones on one trail. The doctrine, one step past
"an agent exiting is not proof of merge": **no visible process is not proof of death.**

A **generation** now fences the trail:

- Before the takeover is spawned, the engine calls `ai-dossier runstate fence`, which
  posts a `status=superseded` milestone carrying `gen=<n>` and `takeover=<label>`.
  Written first, on purpose, so it survives the takeover dying too.
- The takeover is told its generation in its prompt and passes `--gen <n>` to every
  `runstate post`. **The CLI refuses any post below the trail's fenced generation**, so
  the superseded agent cannot extend the trail even though it never checks — and an agent
  running an older dossier implicitly sits at generation 0, fenced out the moment
  generation 1 exists.
- `ai-dossier runstate check --issue <n> --run <id> --gen <g>` exits `3` when the caller
  has been superseded: the checkpoint a workflow runs before implement, review, and ship.
- A takeover that posts NOTHING is watched on the **shorter** of
  `fence_takeover_timeout_ms` (default 15 min) and the phase's own stall allowance — the
  fence window can only ever bring recovery forward, never delay it — so a takeover that
  dies at birth re-enters the ladder in minutes and the next fence supersedes it in turn.
  The first progress signal disarms the short window. `ESCALATION_CAP` still bounds the
  whole ladder.
- Report agents ride the same rail: a fenced report slot is told its generation too, or
  its `report done` milestone would be refused and it would recover to the cap on a PR
  that already merged.
- The read side is hardened, because a milestone is an issue comment: only comments from
  a repo owner / org member / collaborator (or an allowlisted GitHub App, #1289) count as a fence, a forged `takeover=` label is dropped
  rather than echoed into an agent's prompt, and the engine refuses to fence a run id that
  does not belong to the issue it is working on (that would journal success while the real
  zombie stayed free to write).

Fencing is defense-in-depth, not a precondition: if the fence cannot be written (no run id
on the trail yet, gh unreachable, no fencer configured) the redispatch proceeds unfenced
and journals `fence-failed`. Stranding a stalled unit forever would be the worse failure —
but the unprotected redispatch is never silent.

### Fence lifecycle: write → bind → release (#683)

A fence used to outlive its owner. A run killed abnormally (engine kill, #679's cgroup
teardown, reboot, OOM) left its fence standing, and every successor dispatched to that
issue then read the fence, correctly stepped aside to avoid duplicating the owner's work,
and was classified `unverified-exit` — escalating a tier for being polite, until
`unverified-exit-at-strongest-tier`. The fence was doing its job; the only broken part was
that it outlived the run it granted ownership to. Three records on the trail now close
that loop, and a fourth classification keeps the ladder honest:

- **Write** — unchanged (#504): `runstate fence` posts the `status=superseded` milestone
  with `gen=<n>` and `takeover=<label>`. The label comes from one helper
  (`takeoverLabelFor`), is descriptive only, and is **never matched**: ownership is
  decided by run id + generation, because slot labels rotate.
- **Bind** — right after spawning the takeover, the engine calls
  `runstate fence-bind --pid <pid> --pid-start <start>`, posting a `bound=true` record at
  the fence's own generation. The pid + `/proc` start-time pair is what lets every later
  reader (`runstate check`, `post`'s guard) tell a **live owner from a ghost** using the
  same identity rule the engine itself uses (#472: a reused pid is not the old process).
  A fence with no bind still fences — fail-closed, exactly as before #683; the bind is a
  liveness witness, never the fence itself.
- **Release** — when the engine's `exit-detected` hook sees the owning dispatch end
  (abnormally or not), it calls `runstate fence --release --gen <n>`, posting a
  `released=true` record: every fence of that run up to generation n is lifted. Release
  is best-effort (gh down → `fence-release-failed`, and the stale-on-read backstop below
  still unblocks successors). Released generations are never reused — the generation
  arithmetic keeps counting them — so a takeover of a takeover cannot collide with a
  released fence.
- **Stale on read** — the backstop for a release that was missed: an active fence whose
  bound pid is dead is STALE. `runstate check` reports the run as live (exit 0) with a
  stderr note naming the ignored fence, and `post`'s guard passes while saying why. An
  **unbound** fence never reads as stale — with no pid on record, no reader can tell a
  live owner from a ghost, so it keeps fencing.

The fence-driven abort itself is reclassified: an agent whose dispatch log carries its own
supersession-checkpoint verdict (`runstate check`'s `SUPERSEDED` output for the trail's
run id) is journalled **`deferred-to-owner`**, not `unverified-exit` — a deliberate,
correct no-op that counts as a healthy dispatch and redispatches at the **same tier
without consuming an escalation rung** (the #629 unescalated rail). The
`runstate check --comment` abort comment names the owning run, its generation, its
takeover label, its bound pid, and that pid's liveness, so a human reading the issue can
tell a live owner from a ghost. Distinct from #679: those agents died with
`run-log-no-usage` before doing anything, while a deferring agent ran, recorded, and
exited cleanly — and `KillMode=process` fixes neither the stranded fence nor the
misclassification.

## Batch failure recovery (#472)

What happens when a batch's aggregate suite goes red, or its PR will not merge
(RFC-0001 §F.2/F.8/F.9).

**Wired into `sched start` since #523** — the `validating → attributing → fixing/evicting`
rail below is called directly from `batch-dispatch.ts`'s `runValidate`/`evictOffender`
(a red AGGREGATE suite, after every member individually went green). A member that never
went green in the first place (its own gate failed) evicts through a separate, simpler
rail that never touches this module — see
[Batch dispatch (#523)](#batch-dispatch-523). These modules remain independently tested
against real scratch repos.

```
validating → attributing → fixing (ONE bounded attempt) → validating
                         → evicting (revert the member's commits) → validating
  evictions > max(ceil(N × fraction), min_evictions_before_dissolve), or a
  revert conflict → dissolving → members requeued (`dissolve_policy`, #563;
                           #810: in-flight members park, and with VALIDATED
                           members present → blocked `dissolve-refused:<why>`)
  same threshold crossed, but the survivors' re-run suite came back green
                         → reviewing (batch preserved; only the evicted
                           members requeue — strategy=partial, #563)
  suite report unreadable, after the fallback retry when one applied
                         → blocked → validating (nothing requeued/reverted; #562;
                           via `sched resume --batch`, #1308)
awaiting-merge (CONFLICTING | auto-merge-blocked)
                          → rebasing → re-validating → shipping
                          → (2nd occurrence) dissolving into two half-batches
                          #840: with VALIDATED members, keep them landed;
                          #867: the PR watch automatically enters this rail
```

1. **Attribution (AC1)** — `attributeByOverlap` maps each failing test to a member by
   focused-test match, then by changed-path overlap. Exactly one candidate attributes;
   more than one is AMBIGUOUS and none is UNATTRIBUTED — neither is ever guessed. When
   the caller supplies a `BisectSpec`, both go to `runAttributionBisect`: a real
   `git bisect run` over the branch's `good..bad` range executing ONLY the failing tests,
   whose first-bad commit is mapped to a member through the `(#N)` subject trailer on the
   branch's issue-boundary commits (every unresolved test is then attributed to that
   member). A first-bad commit with no trailer, or an abbreviated sha matching two
   commits, reports `unattributable` rather than blaming a neighbour. The bisect refuses
   to run at all unless the test command actually discriminates — it must fail at `bad`
   AND pass at `good`, so a missing runner cannot silently convict the earliest member —
   and it always resets the checkout to where it found it. Without a `BisectSpec`,
   overlap is the whole verdict and unresolved tests stay unattributed.
2. **One bounded fix attempt (AC2)** — `beginFixAttempt` returns the mid-tier command and
   prompt for the CALLER to spawn (sched never invokes an LLM) and records the attempt.
   A second call for the same member returns `null`: the next step is eviction, so a
   batch cannot burn its budget on one broken member.
3. **Eviction (AC2)** — `evictMembers` reverts the member's commits newest-first across
   members (an eviction group reverts together), requeues it as full-cycle with
   `failure_evidence` attached (batch, reason, failing tests, attribution method, reverted
   commits), re-runs the suite and checks the dissolve trigger. A reverted member's entry is
   dropped from `batch.ranges` (#1310), so it cannot stop the survivors. The engine first
   re-reads the ranges from git and adds what the failed fix attempt committed, whatever
   those subjects say (`fix_attempts[].head`/`commits`). A conflicting revert is
   aborted so the worktree is clean and the batch dissolves — the reverts that already
   landed ride along on the abandoned branch, which is why it is abandoned rather than
   reused. An eviction group that reaches an already-shipped member dissolves instead of
   reverting merged work. Crossing the dissolve trigger no longer always dissolves (#563):
   if the re-run suite came back green for the survivors — and every evicted member's
   commits were actually found and reverted — the batch is PRESERVED instead: trimmed to
   its survivors and carried straight to `reviewing`, only the evicted members requeue. A
   red or unreadable re-run, or an evicted member whose commits were never found on the
   branch, still dissolves in full. A member already named in `batch.evictions` is never
   recorded twice (#595): `appendEvictions` (the one place either eviction rail —
   `evictMembers` here or `evictMemberDirectly`'s no-commits path in
   [Batch dispatch (#523)](#batch-dispatch-523) — appends to `evictions[]`) is a no-op
   for a repeat issue and journals `eviction-duplicate` instead; the repeat requeue is
   skipped with it, so a second call cannot overwrite the first eviction's
   `failure_evidence` or kill a live re-dispatch of that member. Since #613 the duplicate
   is a no-op for the CALLER too, not just for the append: `evictMemberDirectly` returns
   `{ dissolved, duplicate }` and, on `duplicate: true`, `evictMemberAndContinue` journals
   no `unit-failed` and does not advance the batch — record and journal share one
   lock-protected claim, so they can never disagree about which member the batch advanced
   past. **Read
   `docs/agent-traps.md` before "fixing" the dissolve rule:** the dissolve trigger has
   counted DISTINCT member ids since #572 (`evictedMemberIds`) and was never inflatable
   by a duplicate. What a duplicate did inflate is the raw `evictions[]` array itself —
   any eviction-RATE metric derived from it (RFC-0001 §E.5) and `sched status`'s eviction
   column. `buildStatusReport` de-dups on read as well (`distinctEvictions`), so a
   `state.json` persisted before this fix shows one row per member in both `sched status`
   and `sched status --json`; the stored array is left as written.
4. **Dissolve (AC3)** — `dissolveBatch` marks the batch `dissolved` and requeues every
   UNSHIPPED member (#810 exceptions for `full`: already-parked members are left as they
   are, in-flight members with a member branch are parked `evicted`, and validated members
   make the batch BLOCK instead — see [Parked members](#parked-members-hand-back-vs-eviction-810)): `full` (each as its own full-cycle run), `halved` (one or two fresh
   `forming` half-batches — a single remaining member yields one — entries retagged,
   eviction groups inherited where they survive the split), or `partial` (#563 — never
   marks the batch `dissolved` at all: drops the evicted members from `batch.members` and
   its `eviction_groups`/`ranges`, transitions `validating → reviewing`, and requeues
   nothing itself, since the caller's eviction loop already did; falls through to `full`
   if that would leave zero survivors, so an empty batch never ships). Shipped and
   terminal members keep their outcome; nothing green is discarded, and no git runs — the
   batch branch is simply left behind unmerged, since sched deletes nothing. Every dissolve
   decision — all three strategies — journals its policy inputs (`N=`, `evictions=`,
   `threshold=`), so it is explainable without re-deriving the formula.
5. **PR conflict (AC4)** — the PR watch routes a CONFLICTING or auto-merge-blocked batch
   into `handlePrConflict`, which rebases the integration branch, re-runs the suite, and
   force-pushes the rewritten branch with a lease before resuming the existing PR watch. A second occurrence,
   a conflicting rebase, a failed fetch, an unusable branch, a checkout that is not on the
   batch branch, or a red suite after a clean rebase dissolves into two half-batches when no
   member is validated. With validated members, #840 keeps their landed work: a clean rebase
   and red suite re-gates the retained batch; every other give-up case blocks it as
   `dissolve-refused:<reason>`.
6. **Milestones (AC5)** — every eviction and dissolve posts a `batch-validate` /
   `batch-ship` milestone to the batch ANCHOR issue via `ai-dossier runstate post`, with
   the reason, the evicted/requeued/preserved members and the attribution method (a
   successful re-ship posts `batch-ship awaiting-merge`); each per-member outcome is
   journaled and kept in the batch's `evictions` (the classifier feedback signal). A batch
   with no `anchor` or no `run_id` cannot post — the CLI requires both — so the milestone
   it could not post is journaled in full instead of vanishing.

Thirteen journal events carry the detail: `suite-failed`, `attributed`, `fix-dispatched`,
`fix-resolved`, `member-evicted`, `eviction-duplicate` (#595 — a second eviction call
named a member already in `evictions[]`; the append, the requeue, the caller's own
`unit-failed` and the batch advance are ALL no-ops — since #613 the duplicate claim is the
single gate on all four — and the attempt is journaled rather than dropped), `revert-conflict`, `batch-rebased`,
`batch-dissolved`,
`batch-preserved` (#563 — the dissolve threshold was crossed but the survivors' re-run
suite came back green, so the batch ships them instead of dissolving), `batch-blocked`
(#562 — the suite report was unreadable), `batch-split` and `milestone-post-failed`, plus
`git-failed` for any git command that returned non-zero (the injected `ExecFn` collapses
every git failure into `null`, so the command that produced one is always recorded).

Schema 1.3.0 carries the new state: `BatchEntry` gains `anchor`, `branch`, `run_id`,
`eviction_groups`, `evictions`, `fix_attempts` and `rebase_attempts`; `QueueEntry` gains
`failure_evidence`. 1.2.0 states migrate on load.

Schema 1.4.0: `SlotEntry` gains `role` (`'cycle' | 'report'`) — set when the slot is
assigned and never resynced from polled milestones the way `phase` is, so a report
agent's completion-suppression signal survives `phase` drifting back to the issue's
pre-report milestone mid-run (#500). 1.3.0 states migrate on load: `role` is inferred
from the unit's queue entry (`shipped` + `pr` + `cleanup` — the same guard that assigns
a report slot in the first place) with the persisted `phase` as a fallback when no
matching entry exists. A backfilled role is a best-effort inference, not a guarantee —
see `validateState` in `state.ts` for the exact rule.

Schema 1.6.0: `SlotEntry` gains `gen` (number — the runstate generation the slot's agent
owns, 0 for a first dispatch) and `fenced_at` (ISO string or null — set when a takeover is
fenced in, cleared by its first progress signal; #504 above). 1.5.0 states migrate on
load: nothing was fenced before fencing existed, so `0`/`null` is the exact backfill, not
a guess. Both reset with the slot on release (`CLEARED_SLOT_FIELDS`).

Schema 1.5.0: `SchedState` gains `consecutive_suspect_dispatches` (number) and
`last_suspect_dispatch_unit` (string or null) — the dispatch-health pause's cross-unit
suspect-dispatch streak (#505 above). The two fields are a single fact and must agree
(`0 ⇔ null`); `validateState` rejects a state where they disagree. 1.4.0 states migrate
on load: no suspect dispatches were ever tracked under them, so `0`/`null` is the exact
backfill, not a guess.

Schema 1.8.0: `SlotEntry` gains `spawned_at` (ISO string or null — when the CURRENTLY
held unit was (re)spawned, distinct from `last_progress_at`, which later progress
signals overwrite) and `log_offset_at_spawn` (number or null — the dispatch log's byte
size at that same instant). Both feed `runs.jsonl` per-dispatch telemetry (#524): the
log is per-UNIT and opened in append mode, so a redispatch's output lands after the
prior dispatch's in the same file — `log_offset_at_spawn` is what lets the engine read
only the current dispatch's own slice rather than concatenating (claude) or
double-counting (opencode) a prior one. 1.6.0 states migrate on load, backfilling both
to `null` — an in-flight dispatch's start time and log position are unknown, not zero —
as do 1.7.0 states (#523 took 1.7.0 for the batch fields; these two landed after it).
Both reset with the slot on release (`CLEARED_SLOT_FIELDS`).

Schema 1.9.0: `SchedState` gains `last_label_poll_at` (ISO string or null — when the
engine last re-read hard-block labels, #544 below). 1.8.0 and earlier states migrate on
load, backfilling `null`: no label re-check ever ran under them, so the first tick after
the upgrade polls immediately rather than waiting out a throttle window it has no
evidence for — the exact backfill, not a guess.

Schema 1.10.0 (#565): `QueueEntry` gains `priority` (integer, default 0) and `BatchEntry`
gains `priority` (integer, default `DEFAULT_BATCH_PRIORITY` = 10) — see Unit priority
below. 1.9.0 and earlier states migrate on load, backfilling absent OR explicit `null` to
those same defaults: nothing before this field existed was ever weighted differently, so
the backfill is exact, not a guess.

## Per-member review level (#771)

A slot member carries `review: 'light' | 'full'` on its `QueueEntry` (default `light`;
pre-#771 `state.json` entries backfill to `light` on load — exact, since every earlier slot
member got the light, relevance-scoped review). `review=full` is how a risk-floor issue
(billing/security/auth/deploy/migration) joins a batch instead of being forced out to
`mode=full` (#770, operator Option A):

- **Enqueue** — set per manifest entry (`"review": "full"`) or with `sched enqueue --mode
  slot --review full`. Rejected on a `mode=full` entry (a full cycle always reviews fully).
  At most `MAX_FULL_REVIEW_MEMBERS` (2) `review=full` members per batch, counted over the
  batch's whole membership after the call so an incremental join cannot slip a third in;
  a violating call is rejected with an `EnqueueError` and writes nothing. The cap is
  overridable per project via `config.json`'s `max_full_review_members` (a non-negative
  integer), resolved by the CLI and passed to `enqueueEntries` as
  `options.maxFullReviewMembers` — the core stays config-free.
- **Dispatch** — `memberDispatchTier` floors a `review=full` member at `strong`, whatever
  tier its manifest asked for; the recorded `QueueEntry.tier` stays as written. Only the
  tier moves: the batch's dispatch profile still resolves the executor for that tier, so the
  batch stays one agent family. The member's `spawned` journal event carries `review: "full"`.
  The floor follows the member: its bounded fix attempt dispatches at `strong` (not
  `FIX_ATTEMPT_TIER`), and a requeue to full-cycle (abandon, or `sched requeue` of a parked
  member, #810) rewrites its `tier` to the
  floored value (and `review` back to `light`, a slot-only concept) so the full cycle keeps it.
- **Prompt** — `buildMemberPrompt` substitutes a `{review}` placeholder.
  `DEFAULT_MEMBER_PROMPT_TEMPLATE` places `{review}` itself (#804), so both `light` and `full`
  members see their level and are told to run member-cycle Step 4b's self-review at it before
  handover (`full` → the full review-issue tier incl. Security; `light` → at least
  Conformance), then post `review done` naming the agents that ran — never `agents_done=0`.
  An operator `member_prompt` template without `{review}` gets `FULL_REVIEW_MEMBER_DIRECTIVE`
  appended for a `review=full` member; a `light` member's prompt from such a template is
  byte-identical to before. A member's `review partial` (an agent could not finish) is a
  terminal hand-back like `blocked` (`reason=review-partial:<agents_pending>`).
- **Status** — `sched status`'s Queue table has a `review` column for slot members, and the
  `tier` column shows the floor as `mid→strong` when it applies.


`readiness.ts`'s `runnableUnits` ranks EVERY candidate — issues and batches together — by
`priority` desc, then readiness age (`updated_at`) asc, then a numeric tiebreak (an
issue's own number, or a batch's anchor issue) asc, via the exported `compareByPriority`
comparator and its `entryRank`/`batchRank` helpers. A batch's default priority
(`DEFAULT_BATCH_PRIORITY`, 10, or the configured `default_batch_priority`) outranks a
full-cycle entry's default (0) so a ready batch is offered a free slot before a
same-readiness issue competing for it — closing the gap
`docs/reports/batch-pilot-2-execution.md` §13.4 found (an operator manually deferring
full-cycle entries by hand so a batch could claim its slot).

Applying that ordering to who actually DISPATCHES took more than sorting: `engine.ts`'s
`dispatchAssignments` (the issue-only dispatch pass) now runs `computeAssignments` as a
READ-ONLY dry run over both kinds each tick, discards the returned state, and applies
only the issue winners — reserving a free slot for a higher-priority ready batch instead
of handing it to a same-tick issue. `batch-dispatch.ts`'s own ready-batch claim loop
(which never goes through `computeAssignments`/`runnableUnits` itself) later that same
tick claims the capacity the reservation left free, sorted by the same comparator when
more than one batch is ready. The reservation is gated on the batch pass actually being
configured (`batchExec`/`runBatchSuite`) — without that gate, a `ready` batch with
nothing able to claim it would withdraw capacity from issues forever instead of one tick.

`sched enqueue --priority <n>` sets a full-cycle entry's own priority; with `--mode slot`
it instead sets the BATCH's priority — a batch-level fact like `anchor`/`run_id`,
agreement-checked on a later join (an incremental `--more-members-expected` call, or a
manifest split across `--from-manifest` calls, must never silently re-point it). `sched
reprioritize --issue <n>|--batch <id> --priority <n>` adjusts a queued unit's weight in
place — no abandon/re-enqueue round trip, which would also reset every other field
`enqueueEntries` does not accept as a re-supply — and deliberately does not bump
`updated_at` (the readiness-age tiebreak), journaling a `reprioritized` event with the
previous value instead. `sched status`'s Queue and Batches tables both show a `priority`
column; a slot-mode member's own priority is never read by the scheduler (only the BATCH
row governs assignment), so the Queue table renders `-` for it rather than a number that
looks load-bearing but is not. A batch dissolve (`recovery.ts`'s `dissolveBatch`) carries
the parent batch's priority forward onto both split halves.

## The batch gate — `gate.batch` (#777)

`runValidate` runs the injected `runSuite(worktree, ctx)` once per `validating` pass;
`ctx` is `{ batchId, baseRef: 'origin/<base_branch>' }` (`BatchSuiteContext`, also passed
on attribution/fix re-runs). The CLI's runner (`cli/src/batch-suite-runner.ts`) prefers the
repo's active `gate.batch` capability — the same CI-parity gate a normal PR pays — over
`test.full`, exporting `ctx` as `DOSSIER_BATCH_ID` / `DOSSIER_BATCH_BASE`; outcomes map
identically either way (`ok` / red-and-attributable / `suite-unreadable` block).
`sched enqueue` refuses to form a batch whose only full gate is a `test.full` marked
`timeout_prone: true`. Details: `docs/reference/capabilities.md`.

## Batch dispatch (#523)

`batch-dispatch.ts`'s `runBatchTick` — called from `tick()` after the issue-level pass,
only when `batchExec`/`runBatchSuite` are both configured on `EngineDeps`, and not while a stop is
requested (`EngineDeps.stopRequested`, #1301; the pass also re-checks between batches) — drives every
`batch:<id>` unit through:

```
ready → executing(serial: member i/N ⟲ | parallel: members ∥, ordered landing) → validating → reviewing → shipping
  → awaiting-merge → merged → deployed → reported → done
failure rails: executing → dissolving (a member self-reports blocked)
               validating → attributing → (fixing | evicting) → validating → dissolving
               validating → blocked (suite report unreadable, #562) → validating
                 (`sched resume --batch <id>` re-runs the gate; nothing requeued/reverted, #1308)
               executing → blocked (gate-inconclusive:<cap>, #583) → executing
                 (`sched resume --batch <id>` re-runs the gate; nothing requeued/reverted)
               (dissolve refused | tail) → blocked (dissolve-refused:* / tail-blocked:* /
                 members-mismatch:* / respawn-cap:tail) → validating
                 (`sched resume --batch <id>` re-runs gate + tail over the landed members, #822)
```

- **One shared worktree/branch per batch**, claimed once by a deterministic (no LLM)
  `batch-setup` step, named `batch/<id>-<date>`, plus a fresh `ai-dossier runstate mint`
  against the anchor issue. Tries a pool claim first (`npx worktree-pool claim` —
  already warm by construction, `BatchEntry.pool_claimed`); on the cold `git branch`/
  `push`/`worktree add` path, batch-setup warms the worktree itself before returning
  (#561) — `cap run worktree.prepare` when the repo's manifest declares it, else
  package-manager-detected install/build (`@ai-dossier/worktree-pool`'s command
  resolution — respects the repo's `.worktree-pool.json` `project_subdir`/
  `warm_commands` even in repos that never use the pool for anything else).
  This shared tree is the batch's INTEGRATION branch: members branch off it, and
  the tail work (aggregate suite, review, ship) runs in it (#677).
- **Members run in PARALLEL by default (#809)** — each member's `member-cycle` agent holds
  its OWN slot (`batch:<id>#<issue>`, bounded by config `member_parallelism`, default
  `max_slots`, and free capacity), in its own worktree cut off the integration branch, so
  a batch's member phase costs ≈ max(member), not sum(member). Nothing lands until a
  member-order prefix is verified: each verified member is rebased onto the integration
  TIP in its own worktree, its pushed branch refreshed (`--force-with-lease`), then
  `merge --ff-only`-landed — the same linear, `(#<issue>)`-trailed history (and
  `memberRanges` attribution) as serial landing. A member whose diff no longer rebases
  onto the members landed before it is evicted (`landing-conflict`; since #810 parked
  `evicted` with its pushed branch recorded, never requeued automatically) — batch-integrate's eviction verdict; a parent repair agent (#813) for
  that conflict is a follow-up. A gate-inconclusive member still lands and keeps its
  tree; once every member resolves the batch blocks on it exactly as in serial mode
  (`sched resume --batch` works unchanged). The mode is decided ONCE at the
  `ready → executing` claim and persisted (`BatchEntry.member_dispatch`, `member_runs`
  per member; schema 1.23.0): **serial** when `member_parallelism` is 1, the batch has
  an eviction group, or a member `deps` on another member; a batch already past `ready`
  with no recorded mode (claimed by a pre-1.23.0 engine) stays serial across the upgrade.
  Dissolve, `sched stop --batch` and `abandon` stop/release every member slot.
  A run's `torn_down` is set only after its tree teardown verifiably landed (path gone
  and unlisted, or the pool reports it returned); a failed one records
  `teardown_failed_at`, journals `teardown-failed` once and is never retried — the tree
  stays for the operator and `sched status` names it (`kept-worktree`) (#855). A kept batch's (`worktree_kept`) runs are never torn
  down by the scheduler.
- **Serial mode: members run `member-cycle` one fresh agent at a time — each in its OWN
  worktree** on its OWN branch `batch/<id>-m<n>-<issue>` (#677, RFC-0001 §J.3), cut off
  the integration branch, warmed, and pushed before the agent spawns; the agent never
  creates either. When the member's incremental gate passes, the scheduler LANDS the
  member's branch onto the integration branch (`git merge --ff-only` + push) and tears
  the member worktree down (pool-return or remove) before the next member prep. A
  member's completion signal is `phase=review status=done` carrying the member-trail
  vocabulary — `mode=slot` or `batch=<id>` — on its OWN issue (the member workflow
  posts no phase of its own past `review` — ship is batch-owned); its commit range on
  the integration branch is recomputed (`git log`) after every landing and kept on
  `BatchEntry.ranges` for eviction. An incremental gate (`ai-dossier cap run
  typecheck.run` / `test.focused`, when the repo has a manifest) runs after each member
  IN ITS MEMBER WORKTREE before landing — a second, independent check that the
  member's self-reported "done" is real (`resume --batch` rechecks run there too).
  Four-way outcome policy (#583, split further by #594): a `task-failed` whose
  `output_tail` carries recognizable evidence that the capability EARNED it — failing-test
  output for a `test.*` capability, compiler/build errors for the others
  (`hasEarnedFailureEvidence`) — evicts the member (same rail as a self-reported block;
  its commits never landed, so there is nothing to revert); a `task-failed` with an
  empty or framing-only capture proves nothing and joins
  `automation-broken`/`capability-unavailable` — the gate itself couldn't reach a verdict
  — on the block-the-batch path instead of silently proceeding (`gate-inconclusive:<cap>`,
  `member_gates`/`blocked_reason` on `BatchEntry`, surfaced in `sched status`; the journal
  detail names WHICH of the two branches fired). `sched resume --batch <id>` re-runs the
  gate later to resolve the block once the capability is fixed, and applies the same
  evidence bar on the recheck — a still-unevidenced `task-failed` stays blocked rather
  than evicting on a resume. A capability that ran and DECLINED (its manifest-declared
  `decline_exit_code`, opt-in since #1284 — envelope `capability-unavailable` with a numeric
  `exit_code`, `CapabilityGateResult.exitCode`) is skipped instead
  (`gate-skipped-declined:<cap>`, #1281), live and on a recheck; the batch gate covers that
  member, and `resumeBlockedGate` reports `skippedBy: 'declined'` (vs `'timeout'`). The
  runner is handed a `CapabilityGateContext` (`batchId`; on the live gate also
  `integrationRef` = the integration branch and `forkPoint` = the member's merge-base SHA,
  #1284), which the CLI exports as `DOSSIER_BATCH_ID` / `DOSSIER_BATCH_INTEGRATION_REF` /
  `DOSSIER_BATCH_FORK_POINT`. It also gets `issue` (live and recheck) and, on the live gate with
  a known fork point, `resumable`: the runner may then return a recorded pass instead of running
  the step (#1303).
- **The batch's own slot is claimed FRESH for each live step** (a serial member, the tail
  agent, the report agent, a bounded fix agent) — never held across a wait; parallel
  members hold their own member slots instead. The aggregate
  suite itself runs with NO slot claimed at all (deterministic engine work, not an LLM
  step).
- **Two failure rails.** A member that never went green evicts directly (nothing to
  attribute — see the #472 section above for what "directly" skips). A red AGGREGATE
  suite (every member individually green, but integration-level conflict) routes through
  the #472 attribution/fix/evict library.
- **The tail**, after the last member: the aggregate suite runs deterministically; green
  spawns ONE bounded strong-tier agent that runs `review-issue` aggregate mode then
  `ship-issue` batch mode (rebase-merge, a `Closes` list) and parks the PR exactly like a
  detached full-cycle run; the engine's own PR watcher (a batch-granularity mirror of the
  per-issue one) accepts the merge and dispatches a cheap mechanical-tier agent for
  `report-issue`'s batch variant.
- **Scope cuts, recorded rather than discovered later:** no `git bisect` stage for an
  ambiguous aggregate failure (an unattributable red suite dissolves instead); no
  per-phase stall/escalation ladder for batch sub-agents (a dead-without-verification
  agent is treated as blocked, not redispatched stronger).

Schema 1.7.0: `BatchEntry` gains `worktree` (absolute path of the shared batch worktree,
null until batch-setup lands), `ranges` (`MemberRange[]` — each member's commit range,
recomputed after every member completes) and `pr` (the batch PR parked on auto-merge,
persisted so a restart mid-watch still knows what to poll). 1.6.0 states migrate on load:
no batch was ever dispatched under them, so `null`/`[]`/`null` is the exact backfill, not
a guess. `BatchEntry` also gains `pool_claimed` (#561) — pre-#561 states carry no such
key at all, and backfill it to `false` on load (no batch was ever pool-claimed before
batch-setup had pool integration). Config schema moves to 1.3.0: `dispatch` gains
`member_prompt`, `batch_tail_prompt` and `batch_report_prompt` (the three new agent
prompt templates).

Schema 1.11.0 (#583): `BatchEntry` gains `member_gates` (most recent incremental-gate
result per member, keyed by issue number as a string — `{capability, outcome,
output_tail, at}`) and `blocked_reason` (why the batch is `blocked` — persisted so
`sched status` can show it; previously `blockBatch` only journaled/posted the reason,
never stored it on the entry, so this also retroactively covers the #562 case). 1.10.0
states migrate on load: no gate has ever produced a non-`ok` verdict, and no batch has
ever been blocked, under them, so `{}`/`null` is the exact backfill, not a guess.

Schema 1.12.0 (#610): `SlotEntry` gains `stale_milestone_ignored_for` (ISO string or
null — the `spawned_at` already covered by a `stale-milestone-ignored` journal entry, so
the event fires once per dispatch rather than once per reconcile tick). Held as the
timestamp rather than a boolean: a fresh dispatch stamps a NEW `spawned_at`, so the
marker goes stale automatically and needs no explicit reset at any spawn site. 1.11.0
states migrate on load, backfilling `null` — nothing was ever recorded per-dispatch
under the old once-per-tick behavior, so null is exact, not a guess. Resets with the
slot on release (`CLEARED_SLOT_FIELDS`).

Schema 1.13.0 (#630): `BatchEntry` gains `pr_watch_failed_reason` (the reason already
journalled for the batch's current `pr-watch-failed` streak, null when the watch is
healthy), `pr_watch_failed_since` (ISO, when the streak began) and
`pr_watch_failed_ticks` (ticks the streak has persisted, silent ones included) — so
`pr-watch-failed` fires once per distinct condition rather than once per reconcile tick,
re-announcing every `JOURNAL_DEDUP_REANNOUNCE_TICKS` (20) ticks. 1.12.0 states migrate on
load, backfilling `null`/`null`/`0` — no dedup marker was ever recorded under the old
once-per-tick behavior, so it is exact, not a guess. Cleared whenever the batch leaves
`awaiting-merge` (`CLEARED_PR_WATCH_FIELDS`), since the marker is scoped to one
awaiting-merge stretch and a batch can return to that status on the same id via
rebase-and-reship.

Schema 1.14.0 (#632): `QueueEntry` gains `ground_truth_unreachable_since`/`_ticks` and
`pr_watch_waiting_since`/`_ticks` — the same dedup scoped to the issue rather than the
batch, because these sites span slot-held, parked and stale-failed units alike and
`QueueEntry` is the one record every unit has either way. 1.13.0 and earlier states
migrate on load, backfilling `null`/`0` — exact, not a guess. Reset on every requeue
(`CLEARED_ENTRY_DEDUP_MARKERS`, applied by `requeueMember`,
`requeueOrphanedDispatches` and the label-cleared path): a requeue is a fresh attempt,
and a streak from the previous run must not silence this one's first occurrence. Written
with `touchUpdatedAt: false` — `QueueEntry.updated_at` is load-bearing for
`isStaleFailedPark`'s 7-day window, `status.ts`'s "parked since" and `readiness.ts`'s
tiebreak, and a silent dedup tick must not reset them. `patchBatch` takes the same flag
for the same reason on the batch rail.
Schema 1.13.0 (#629): `SchedState` gains `consecutive_dispatch_api_errors` (number) and
`dispatch_pause_reset_at` (string or null) — the confirmed-dispatch-failure streak and
the provider's own reset time. Unlike the #505 suspect-dispatch pair these are NOT a
single fact: a provider that reports no reset time leaves `dispatch_pause_reset_at`
null while the counter is nonzero (`validateState` only enforces the reverse — a reset
time can never outlive a streak that has already cleared to zero). 1.12.0 states
migrate on load, backfilling `0`/`null` — no confirmed dispatch failures were ever
tracked under them, so those values are exact, not a guess.
Schema 1.16.0 (#682): `SlotEntry` gains `progress_milestone_for` (the milestone key
`` `${run}:${phase}/${status}` `` already covered by a milestone-driven `progress`
entry), `progress_milestone_since` (ISO, when the streak began) and
`progress_milestone_ticks` (ticks the streak has persisted, silent ones included) —
the #630/#632 dedup idiom scoped to the slot rail. A milestone-driven `progress`
entry journals once per distinct milestone: a NEW milestone — different
phase/status, or the same one re-reached under a NEW run id (a resumed or
redispatched run legitimately re-reaching `setup/done`) — always journals, while an
unchanged one stays silent and re-announces only every
`JOURNAL_DEDUP_REANNOUNCE_TICKS` (20) ticks, carrying `since` + `ticks_persisted` so
"still at implement/done after 40 min" is legible from one line. The same fix
attributes the entry to its real trigger: a push-driven signal now reads
`detail: "new pushed commit"` with the head sha — previously it was labelled with
the unchanged milestone whenever one existed, which is how ~29% of all `progress`
entries came to read as repeats of a milestone that had not moved. 1.15.0 states
migrate on load, backfilling `null`/`null`/`0` — no progress streak was ever
recorded under the old behavior, so those values are exact, not a guess. Cleared
with the slot on release (`CLEARED_SLOT_FIELDS`), so the next unit assigned there
journals its first milestone fresh.

Schema 1.18.0 (#677): `BatchEntry` gains `member_branch` and `member_worktree` (the
CURRENT member's own branch `batch/<id>-m<n>-<issue>` off the integration branch and
the worktree holding it — the `{worktree}`/`{integration_branch}` inputs the member
prompt carries, and where the incremental gate runs pre-landing) and
`member_pool_claimed` (teardown reads it to decide pool-return vs remove, mirroring
`pool_claimed` at member granularity). 1.17.0 states migrate on load, backfilling
`null`/`null`/`false` — pre-#677 members ran in the shared batch worktree, so those
values are exact, not a guess. Persisted (not re-derived) so a takeover redispatch or
a `sched resume --batch` recheck after an engine restart lands in the SAME
worktree/branch.

New journal events: `batch-setup-done`, `batch-setup-failed`, `member-advanced`,
`member-worktree-reused` (#677 — an on-disk member worktree reused by a takeover
redispatch or a crash-window re-prep; a spawn-time event, never per-tick),
`member-landed` (#677 — the member's verified branch fast-forward-landed onto the
integration branch), `landing-failed` (#677 — the mechanical landing failed; BLOCKS
the batch for an operator, like `batch-blocked`), `member-worktree-torn-down` (#677 —
the member's own worktree/branch cleaned up after it resolved) and
`stale-member-worktree` (#677 — persisted member context that does not belong to the
current member was discarded for a fresh prep),
`batch-warmup-done`, `batch-warmup-failed` (#561 — the cold-path warm step only; a pool
claim emits neither). `gate-inconclusive` (#583 — the incremental gate came back
`automation-broken`/`capability-unavailable` rather than a definite `ok`/`task-failed`;
sits alongside `batch-blocked` as the per-member analogue of the aggregate suite's
"block, don't dissolve" precedent; #594 routes an unevidenced `task-failed` here too).
`eviction-duplicate` (#595 — `evictMemberDirectly` and `evictMembers` both emit it when
asked to evict a member already in `evictions[]`; since #613 it also suppresses the caller's
`unit-failed`/`member-advanced` pair and the member advance, so the pair is emitted exactly
once per member and names the member the batch is advancing FROM) and
`member-advance-skipped` (#613 — a resolution that lost the one-shot claim on
`executing_member` and so advanced nothing; journaled rather than dropped, so a batch that
stops advancing never does so silently). Member/tail/report/fix-agent spawn, progress,
completion and park events reuse the existing unit-generic names (`assigned`/`spawned`/`unit-failed`/
`external-advance`/`pr-parked`/`merge-accepted`/`report-dispatched`/`teardown-done`/
`teardown-failed`) with `unit = batch:<id>`; the member `spawned` event also carries
`worktree` (#677) naming the member worktree the prompt was built with.

### Parked members: hand-back vs eviction (#810)

A batch member that leaves its batch before landing is **parked**, never auto-requeued:

- **`handed-back`** — the member posted its own terminal hand-back (`status=blocked
  reason=<x>` at any phase, or `review partial`). A hand-back is a valued outcome, not a
  batch failure: its `evictions[]` record carries `kind: 'handed-back'` and it **never
  counts toward the dissolve threshold**. Journals `member-handed-back`.
- **`evicted`** — an engine-decided failure (unverified exit, incremental-gate
  `task-failed`, landing conflict, worktree prep, and — since #840 — an aggregate-suite
  eviction after landing). Counts toward the threshold. Journals `unit-failed` (or
  `member-evicted ... — parked on <branch>` for the post-landing case).

Both keep `mode: slot` + `batch`, record the member branch (`evictions[].branch`,
`failure_evidence.branch` — the pushed remote copy survives the member teardown) and stamp
the batch's `dispatch_profile` onto the entry. Neither is runnable until an operator runs
`sched requeue --issue <n>` (full-cycle on that profile, based on the member branch — see
below) or `sched abandon --issue <n>`.
`sched status` lists them under `== Parked members ==` with reason, branch, profile and
those exact commands (`parked_members` in `--json`).

The pre-#810 rail requeued every eviction `mode: full, dispatch_profile: null` from the
base branch — discarding the member's commits and running it on the config-default
provider (imboard b-20260924-02/-04).

Dissolve never throws validated work away:

- On the executing rail, an eviction that crosses the threshold while members are already
  `validated` (landed on the integration branch) does **not** dissolve: it journals
  `dissolve-suppressed` and the batch continues with its remaining members.
- `dissolveBatch({ strategy: 'full' })` with validated members **blocks** the batch
  (`blocked_reason: dissolve-refused:<reason>`, milestone `validated=`) instead of
  requeueing them. Every other unshipped member is released as a dissolve would (in-flight
  parked, the rest requeued on the batch profile), running member agents are stopped and
  every slot is released, so the blocked batch holds only its validated work. `sched status`
  names the members and the exits: for an unattributed failure or a missing profile,
  `gh pr create --head <integration branch> --base <base>` — once it merges,
  `reconcileStaleBlockedBatches` settles the validated members to shipped; for a red suite
  or a partial revert, inspect/fix the branch first; `sched abandon --batch` requeues them
  full-cycle instead. Since #822, `sched resume --batch <id>` re-runs the gate and the tail
  over the validated members instead (see [below](#resuming-a-batch-blocked-over-landed-work-822)). Without validated members it dissolves
  as before, except that in-flight members with a member branch are parked `evicted` and
  every requeue carries the batch's dispatch profile (`carryDispatchProfile: false` only
  for `dispatch-profile-missing:*`, where the profile itself is what broke).
- #840: a PR-conflict give-up (`handlePrConflict`: a recurred conflict, a conflicting or
  failed rebase, a red suite after a clean rebase) never re-batches a validated member.
  Validated members stay landed in the batch; only the unshipped, UNVALIDATED members with
  no commits on the integration branch are split into half-batches (`batch-split`) and
  trimmed out of it. A clean rebase with a red
  suite re-runs the gate over the landed members (`re-validating → validating`,
  `batch-regate`, `executing_member` pinned to the end — the shape of `sched resume
  --batch`); anything else blocks `dissolve-refused:<reason>` (milestone `batch-ship`,
  `validated=`; the recorded PR can be resolved by hand, or closed before `sched resume
   --batch`). With no validated member it still dissolves into halves. Since #867,
   `reconcilePrWatch` routes a CONFLICTING or auto-merge-blocked batch PR into this recovery
   path automatically.

#### Member branches live until the batch ends; a requeue resumes on them (#840)

- A member's remote branch (`batch/<id>-m<n>-<issue>`) is **kept after it lands** — only
  its tree and local branch go. `teardownBatch` (batch `done`, or dissolved) deletes the
  batch's member branches from origin (`pruneMemberBranches`, one delete per ref,
  `member-branches-deleted`), except any a NON-terminal queue entry's
  `failure_evidence.branch` still names (a parked or branch-requeued member's work);
  `sched abandon --batch` prunes the same way (verified project repo only). A kept batch
  (`worktree_kept`) keeps them.
- An aggregate-suite eviction (`evictMembers`, after `beginAttribution`) therefore PARKS the
  reverted member `evicted` with `branch=` recorded (`EvictionOutcome.parked`, milestone
  `parked=`), like a pre-landing eviction, instead of requeueing it from the base. A member
  whose branch is no longer on origin (a pre-#840 landing) still requeues full-cycle; when
  origin cannot be listed only a recorded branch is parked on (journaled `git-failed`).
- `sched requeue` of a parked member is based on its branch **by the engine**: at the
  entry's first dispatch, `EngineDeps.resumeSeeder` (`createExecResumeSeeder`: `runstate
  mint` + `runstate post`) seeds the issue's trail with a `setup done` milestone
  (`branch=<member branch> base_branch=<batch base> pool_claimed=false remote=pushed
  seeded_by=sched from_batch=<id>`). The agent's gate (`runstate verify`) then resumes at
  `plan` on that branch, and full-cycle's Resuming path builds the worktree from it — the
  documented resume contract, no dossier change. The run id is stamped on
  `failure_evidence.resume_run` so a respawn never re-seeds; `resume-seeded` /
  `resume-seed-failed` journal it (a failure falls back to the `PRIOR WORK` prompt
  instruction, which now names the seeded run when there is one, and — for a post-landing
  eviction — the commits reverted on the integration branch, which a rebase onto a base
  carrying those reverts would silently drop; engine-side re-application is #866). A branch
  gone from origin makes `verify` answer `resume_from=setup` — a fresh run off the base.

State schema 1.24.0: `IssueStatus` gains `handed-back`; `EvictionRecord` gains optional
`kind`/`branch`, `FailureEvidence` optional `branch`.

### The tail runs over landed members; a tail verdict is final (#832)

- **Landed members only.** The tail (aggregate review + integrate/ship) is dispatched with
  `{members}` = the batch's validated members (`validatedMembersOf`), never the raw
  `batch.members`, which still lists members that were stopped, handed back, evicted,
  parked or requeued. Before claiming a slot the engine makes the tail's own two-way check
  for free (`tailMembersRefusal`): no landed members blocks `no-landed-members`; when
  `batch.ranges` records boundary commits, a landed member with none blocks
  `members-mismatch:no-boundary-commit-<n>`, and a boundary commit for a member that did
  not land blocks `members-mismatch:unlanded-boundary-commit-<n>`. No tail agent is spent.
- **Evicted members (#1310).** A member the aggregate suite evicted does not stop the
  survivors once all of its commits are reverted; the tail prompt names those commits so the
  agent leaves them out of its own members list. The tail still refuses when the evicted
  code may be on the branch:
  - `members-mismatch:unreverted-commits-<n>`: a commit of the member has no revert in
    effect. The `evicted-commits-in-effect` journal line names the commits. `git revert`
    each in the batch worktree (the engine reads the `This reverts commit` line), then
    resume. A commit without a `(#N)` trailer next to the member's commits counts as the
    member's. If it is a survivor's, revert it and commit the change again with the
    survivor's trailer.
  - `members-mismatch:unreverted-member-<n>`: the eviction could not be verified
    (`evictions[].unreverted`): the member had landed but no commit of its was found, or the
    fix attempt's commits could not be told (unreadable log, rewritten history, or a fix
    attempt started by an engine before #1310). A record from such an engine that names a
    failure but no reverted commits counts too. `resume` always refuses: remove the code and
    open the PR by hand, or abandon the batch.
  - `members-mismatch:branch-log-unreadable`: members left the batch and `git log` failed in
    the batch worktree. Fix that, then resume.

  After a rebase a revert still names the old sha. The engine then matches it to the commit
  its subject names and whose changed lines it exactly undoes. If conflict resolution
  changed those lines there is no match, and the tail refuses with `unreverted-commits`:
  check the branch and open the PR by hand. State from an engine before #1310 may still hold
  the range of a reverted member; it is ignored when the eviction record lists every commit
  in it.

  If the evicted member's work, or part of it, reached the base on its own, a rebase drops
  that part of its commit but keeps the whole revert, and the PR would delete merged work.
  The engine's conflict rebase compares the lines the batch changes before and after; when
  they differ it puts the branch back and gives up with `rebase-changed-batch-diff`. The
  merge itself and the tail's own rebase are not checked (#1322).
- **`sched stop --issue` on a parked member.** A `handed-back`/`evicted` member of a live
  batch can be stopped on its own (the operator's cleanup after a hand-back). It moves to
  `stopped` and keeps its exit record, so it stays out of the landed set. A member still in
  the batch (pending, in work, or validated) is still refused: use `sched stop --batch`.
- **A blocked tail blocks the batch.** A `batch-review` or `batch-ship` `status=blocked`
  milestone posted by THIS tail dispatch (fenced by the slot's `spawned_at`, which tail and
  report spawns now stamp; a slot from an older engine with no `spawned_at` skips this
  check and falls to the capped path below) releases the slot and blocks the batch
  `tail-blocked:<reason>` once, in one lock. It is never read as an unverified exit to
  respawn. The agent's milestone is already on the anchor, so the engine posts none. The
  reason is reduced to a slug.
- **Per-phase respawn cap.** `BatchEntry.agent_exits` (`{ phase: 'tail'|'report', count }`,
  schema 1.26.0) counts unverified exits of the phase's agent; each is journaled with its
  position (`unverified exit 2/3 (log: …)`). #629 API-error exits are not counted: they
  have their own pause. After `MAX_BATCH_AGENT_RESPAWNS` (2) respawns, the next unverified
  exit ends the phase:
  - **tail** → the batch blocks `respawn-cap:tail`;
  - **report** → the batch (whose PR is already merged and deployed) closes
    `deployed → reported → done` without its report, journaling `report-failed
    respawn-cap:report — batch closed without its report`. A block would not hold there:
    `reconcileStaleBlockedBatches` walks a blocked batch with a merged PR straight back to
    `deployed`, and the report agent would respawn.

  Verified progress (review done, park, report done) clears the count, and so does blocking
  the batch. A spawn that finds the count already spent (a crash between the count and the
  block) refuses instead of spawning. Before #832, b-20260924-04's tail was respawned four
  times at the strong tier (~375k tokens) until an operator stopped the batch.
- **Clearing these blocks.** `sched status` names the evidence (the anchor's blocked
  milestone, or the tail log) and the exits. For `members-mismatch:*`, `tail-blocked:*` and
  `respawn-cap:tail`: fix the cause, then `sched resume --batch <id>` (#822, below), or open
  the integration branch's PR by hand (`gh pr create --head <branch> --base <base>`; once it
  merges, `reconcileStaleBlockedBatches` settles the batch), or `sched abandon --batch <id>`
  (requeues the landed members full-cycle). Resume never clears `unreverted-member-<n>` (above). `no-landed-members` has nothing to resume:
  abandon it.

### Resuming a batch blocked over landed work (#822)

`sched resume --batch <id>` on a batch blocked `dissolve-refused:*` (#810) or on one of #832's
tail blocks (`tail-blocked:*`, `members-mismatch:*`, `respawn-cap:tail`, `tail-dirty-worktree`),
or `suite-unreadable` (#1308, differences below) — `LANDED_RESUMABLE_BLOCK_PREFIXES` — calls `resumeLandedBatch`: `blocked → validating`, with
`blocked_reason`/`agent_exits` cleared and `executing_member` pinned to the last member (so
`runValidate` never re-admits a member the dissolve released). The engine's next tick
re-runs the batch gate and then the tail over the landed members only; a gate still red
re-blocks it once. It journals `batch-resumed` (naming any tail exits it cleared). Refused,
with the reason, when no member is landed, the batch still holds a slot, it has no
integration worktree/branch/anchor, a PR is already recorded against it (let the stale-blocked
reconcile settle it), or the tail's own members check would refuse the same landed set again
(`tailMembersRefusal`). The CLI also refuses when the integration worktree is gone from disk
or a profiled batch's dispatch profile no longer resolves (restore it first).
`gate-inconclusive:*` keeps its own recheck (`resumeBlockedGate`).

**`suite-unreadable` (#1308)** resumes the same way, with two differences:

- `executing_member` is kept, not pinned. A member can join while the suite runs (#714), so the
  block can predate its run; a green gate then re-admits it. `resumeLandedBatch` returns those
  members as `pending`.
- The CLI first makes the integration worktree and its branch on origin the same commit
  (`syncIntegrationWorktree`): it fast-forwards when origin is ahead and pushes (never forced)
  when the worktree is. It refuses when the worktree is on another branch, has uncommitted
  tracked changes or has diverged from origin, or when origin cannot be reached. Untracked files
  are allowed but listed, since the gate sees them and the PR will not. `--json` reports `head`,
  `sync` (`none` / `fast-forwarded` / `pushed`) and `untracked`.

To recover such a batch: read the `suite-failed` journal line, commit the fix on the integration
branch (any extra commit is fine), then run `sched resume --batch <id>`. The gate reads its
manifest from the batch worktree, so a fix to it (such as a longer timeout) must be on that branch
too, not only on the base. A still-unreadable gate
blocks the batch `suite-unreadable` again and keeps everything; a readable red one is attributed
as usual. A fix commit whose subject ends in `(#N)` for an issue outside the batch is not
recorded as a member range, and the tail prompt names it so the tail does not read it as a
members mismatch.

### Wrong-procedure members are re-prompted once (#822)

A member whose dispatch posts a full-cycle-line milestone (`gate` … `report`) carrying neither
`batch=` nor `mode=slot` ran the WRONG PROCEDURE (imboard #4174 ran full-cycle as a
member: `review done next=ship`) — `isWrongProcedureMilestone`, fenced to this dispatch. A
hand-back shape (`blocked`, `review partial`) never counts: it keeps its own path. Both
member rails then:

- stop a live agent and wait for it to be gone before anything else (a dying full-cycle run
  could still push, post or open a PR in that worktree). The first sight sends SIGTERM
  (re-sent each tick), stamps `SlotEntry.kill_sent_at` and journals `member-stop-requested`
  once; an agent still alive `KILL_ESCALATION_MS` (120 s) later
  is sent SIGKILL — to its process group when its recorded start time confirms its identity
  (every agent is spawned detached, so it leads one), else to the pid alone — and
  `kill-escalated` is journaled once (#844). Pre-#844 an agent ignoring SIGTERM held its
  member here indefinitely;
- if the milestone shows the run already SHIPPED (a `ship`/`report` phase or a `pr=` key —
  `wrongProcedureShippedPr`), evict it at once `wrong-procedure-shipped`, naming the stray PR
  (`stray_pr`) for the operator to close or reconcile — a re-prompt cannot undo a PR;
- otherwise, the first time, record it in `BatchEntry.reprompted_members`
  (`{ issue, milestone_at, reprompted_at }`, schema 1.27.0) and journal `member-reprompted`:
  it respawns in place, in the same worktree, with `wrongProcedureDirective` appended to its
  prompt (engine values only — no milestone text);
- a later wrong-procedure milestone posted strictly after `reprompted_at` (no skew tolerance:
  the killed first dispatch's milestones would otherwise still count inside the 60s fence)
  evicts it `wrong-procedure` (parked `evicted`, branch kept, #810).

### A member's slot release and its eviction are one write (#844)

Every member-failure rail — serial dead/blocked, the incremental gate's `task-failed`, both
wrong-procedure evictions, and their parallel twins — hands the slot release to
`evictMemberDirectly`, which applies it inside the same lock that parks the member and
appends its `evictions[]` record. Pre-#844 the release was its own earlier write, and an
engine exit between the two left the member in-work with no slot: the serial wedge arm or
`spawnParallelMembers` then dispatched it once more, with no eviction in the journal. An exit
AFTER the combined write but before the serial advance is recovered too: the wedge arm finds
the current member already in `evictions[]`, journals `member-advance-recovered` (carrying the
record's `reason`/`kind`, since the exit may have beaten the `unit-failed` line), and finishes
what the eviction would have done — the dissolve its threshold tripped, or the advance —
instead of respawning it. The same one-write rule covers the parallel run's `evicted` status
and `sched resume --batch`'s `blocked → executing` transition before a recheck eviction.

## API surface

```ts
import {
  SchedStore,            // persistence: load/save/withLock per project dir
  enqueueEntries,        // validated queue appends (cycles, dupes, mode/batch rules)
  parseManifest,         // batch-prep JSON → EnqueueInput[]
  computeAssignments,    // pure: fill idle slots with runnable units, bounded by max_slots
  runnableUnits,         // pure: which units may run right now (dep-gated), in assignment
                         //   order — priority desc → readiness age → issue/anchor (#565)
  compareByPriority,     // the priority/age/tiebreak comparator runnableUnits sorts with —
                         //   also used directly by batch-dispatch.ts's ready-batch claim loop
  entryRank, batchRank,  // PriorityRank of a QueueEntry / BatchEntry (#565)
  reprioritizeIssue,     // sched reprioritize --issue: adjust priority in place, no
  reprioritizeBatch,     //   abandon/re-enqueue round trip; refuses a terminal unit
  tick,                  // one engine cycle: reconcile + verify + refill + spawn,
                         //   and since #468: park-watch, teardown, report dispatch
  runLoop,               // the sched start loop (tick, sleep, repeat)
  installEngineExitLogging, type EngineExitLogger, // #945: engine-exit journal lines; #1301: logStopExit, inFlightDetail
  DEFAULT_STOP_TIMEOUT_MS,          // #945/#1301: the engine's own stop deadline (45 s)
  ENGINE_SERVICE_STOP_TIMEOUT_SEC,  // #1301: TimeoutStopSec the service installer writes (60 s)
  type RunLoopOptions,   // #1233: runTick (off-thread tick) / heartbeatMs / maxTickHeartbeatMs / shouldHeartbeat
  writeInFlight, readInFlight, removeInFlight, listInFlight, // #1233: <state>/in-flight/ gate registry
  gateStopCommand,       // termination hint for a gate process-group leader PID
  hasLiveGateReaders,    // whether a run directory is pinned by a live reader
  takeInFlight,          // #1314: take a finished run out of the registry before reading it
  sweepOrphanRunDirs,    // #1314: delete day-old unregistered runs without live readers
  listOwnInFlight,       // #1301: the gates one engine pid launched or waits on
  inFlightAlive, inFlightFinished, inFlightDir, ensureInFlightDir, describeInFlight,
  waitingOnLiveGate, pidExists, IN_FLIGHT_RUN_FILES, IN_FLIGHT_RUN_DIR_PREFIX,
  type InFlightCapRun, type InFlightListing,
  findGateCheckpoint,                  // #1303: the recorded pass for one verification step, or why there is none
  gateIdentityMismatch, gateResultFresh, batchUnit,
  type GateIdentity, type GateIdentityMismatch, type GateDiscardReason,
  type GateCheckpointKey, type GateCheckpointLookup, type GateCheckpointMiss,
  SIGKILL_SUSPECTS_HINT, // #1233: alert text naming oom-kill / host reapers
  releaseOwnStateLock,   // #1233: free a state lock a dead tick worker left naming this pid
  procStatFields,        // /proc/<pid>/stat post-comm fields (state, pgrp, starttime)
  type TickResult,       // what one tick did (spawned/parked/merge-accepted/stale-reconciled/
                         //   dependents-unblocked/report-dispatched/teardown/completed/
                         //   redispatched/failed/blocked, and since #544
                         //   label-cleared/label-blocked/label-check-failed)
                         //   — since #523 also carries
                         //   `batch:<id>` unit ids (issue numbers for `blocked`)
  type EngineDeps,       // inject everything the engine touches (store/journal/spawn/ground
                         //   truth/clock/repoDir/teardownExec/fencer/batchExec/runBatchSuite/
                         //   runBatchCapability — #523)
  createSpawnDeps,       // real detached-spawn process I/O
  KILL_ESCALATION_MS,    // #844: SIGTERM → SIGKILL bound (120 s) for an agent the batch
                         //   wrong-procedure wait is stopping
  type KillSignal,       // #844: 'SIGTERM' | 'SIGKILL' — SpawnDeps.kill's optional 3rd arg
                         //   (SIGKILL targets the agent's process group on confirmed identity)
  createExecGroundTruth, // runstate/gh/git ground truth via subprocesses (injectable exec);
                         //   since #468 also gh pr view PR state + setup info from comments;
                         //   since #789 also mergedPrForBranch, and since #824
                         //   batchPrCandidate, when constructed with a verified `repo`
                         //   (resolveProjectRepo) — which also pins prState with -R
  resolveDispatch,       // config → resolved command/prompt/report-prompt/tier-models/timers/
                         //   per-tier spawn specs (tiers — #527)
  buildTierCommand,      // resolved dispatch + tier + issue → argv, using that tier's OWN
                         //   command/model (#527) — what the mixed-CLI ladder spawns with
  resolveTierSpawn,      // resolved dispatch + tier + issue → { cmd, model } together (#527) —
                         //   the single call every spawn site uses so a journal entry can
                         //   never disagree with what was actually spawned
  journalCmdModelFields, // { cmd, model } → spawned/redispatched/fix-dispatched journal fields
  stallTimeoutForPhase,  // the stall allowance for the phase now in flight (#495 per-phase
                         //   map → global, hardened against a prototype-name phase)
  stallTimeoutForSlot,   // #504: that allowance, shortened to fenceTakeoverTimeoutMs while
                         //   a takeover has posted nothing (Math.min — never longer)
  takeoverInstruction,   // the TAKEOVER prompt suffix appended for gen > 0
  SUPERSESSION_CHECKPOINT_INSTRUCTION, // the check-before-implement/review/ship clause
                         //   every dispatch prompt carries
  createExecRunFencer,   // default fencer: shells `ai-dossier runstate fence --json`
  parseFenceGeneration,  // fence stdout → the installed generation (null = unfenced)
  type RunFencer,        // inject the takeover-record writer: (issue, run, phase, takeover)
  type FenceOutcome,     // {ok, gen} | {ok: false, reason} — a failure carries its cause
  FENCE_TIMEOUT_MS,      // fence subprocess timeout (60 s — two gh round trips)
  DEFAULT_PHASE_STALL_TIMEOUT_MS, // built-in per-phase stall allowances (implement: 90 min)
  buildReportPrompt,     // report-agent prompt ({issue}/{pr}/{cleanup}/{gen} substituted)
  reportTierFor,         // report (re)dispatch tier after N escalations
  isParkedMilestone,     // ship-phase awaiting-merge + pr= → the park signal
  isBaseWaitMilestone,   // ship blocked reason=base-red + pr=, from this dispatch (#1418)
  parseBaseWaitJson,     // runstate base-wait check --json → BaseWaitCheck, or undefined
  type BaseWaitCheck,    // {verdict, reason}; verdict is one of BASE_WAIT_VERDICTS
  BASE_WAIT_VERDICTS,    // waiting, ready, expired, merged, closed, unknown, none
  BASE_WAIT_REASON,      // 'base-red'
  BASE_WAIT_EXPIRED_REASON, // 'base-wait-expired'
  BASE_WAIT_CHECK_INTERVAL_MS, // time between two checks of one unit (10 min)
  BASE_WAIT_GIVE_UP_MS,  // the engine's own limit for a check that never answers (78 h)
  BASE_WAIT_TELL_MS,     // how long it then tries to tell the issue (6 h)
  prOfMilestone,         // a milestone's pr= key as a positive integer
  parsePrViewJson,       // gh pr view --json → PR truth (mergedAt/mergeable/blocked label)
  parseOpenPrListJson,   // gh pr list --head <b> --state open → the open PR we opened (#596)
  parseMergedPrListJson, // gh pr list --head <b> --base <base> --state merged → MergedPrLookup
                         //   found/none/ambiguous — a hand-opened batch PR the ledger never
                         //   recorded (#789)
  type MergedPrLookup,   // { kind: 'found', pr, mergedAt } | { kind: 'none' } |
                         //   { kind: 'ambiguous', matches } — GroundTruth.mergedPrForBranch's
                         //   own return type (#789)
  checkBatchPrCandidate, // the #789 candidate checks (fork/head/base/merged/created-after)
                         //   → { ok: true, pr, mergedAt } | { ok: false, check } — shared by
                         //   parseMergedPrListJson and attachBatchPr (#824)
  type BatchPrCheck,     // which check failed: fork|head|base|unmerged|created-before-batch|number
  parsePrCandidateJson,  // gh pr view --json → the PR object (GroundTruth.batchPrCandidate, #824)
  attachBatchPr,         // sched attach-pr: verify an operator-named PR, record batch.pr,
                         //   clear the pr-detect-ambiguous streak, journal pr-attached (#824)
  type AttachPrDeps,     // { store, journal, groundTruth (repo-verified), repo? }
  type AttachPrResult,   // { outcome: 'attached', pr, mergedAt, clearedAmbiguousTicks } |
                         //   { outcome: 'already-attached', pr }
  setupInfoFromMilestones, // trusted `runstate list --json` trail → teardown inputs (#1289)
  parseSetupInfo,        // gh issue view --json comments → teardown inputs (association-only; unused by ground truth)
  resolveSetupWorktree,  // portable worktree= (<repo>/…, <local>/…, #1085) → local path
  runTeardown,           // #468 script teardown for a merged unit (pool return / worktree remove)
  isSafeWorktree,        // worktree-path containment check (CWE-22)
  TEARDOWN_TIMEOUT_MS,   // teardown subprocess timeout (120 s)
  attributeByOverlap,    // #472 pure stage-1 attribution: failing tests → members
  parseVitestJson,       // vitest --reporter=json → failing tests
  isReadableVitestReport, // #562: a parseable { testResults: [...] } document exists —
                          //   distinct from "zero failures"
  hasFailingTestEvidence, // #594: an output_tail that PROVES a suite ran and went red —
                          //   an empty/framing-only capture, or a green report, is not
                          //   a real task-failed
  hasEarnedFailureEvidence, // #594: the same bar per capability — test.* is held to
                          //   failing-test output, others may prove it with compiler errors
  parseBoundaryCommits,  // git log → issue-boundary commits via the (#N) trailer
  memberRanges,          // boundary commits → each member's commit list
  runAttributionBisect,  // stage-2: real git bisect over the failing tests only
  beginAttribution,      // validating → attributing (overlap, then bisect if needed)
  beginFixAttempt,       // the ONE bounded mid-tier fix dispatch instruction
  resolveFixAttempt,     // record its outcome, back to validating
  evictMembers,          // revert + requeue with evidence + suite re-run + dissolve check
  checkDissolveTrigger,  // pure: evicted > max(ceil(N × fraction), min floor) — dissolve_policy, #563
  dissolveBatch,         // full | halved | partial (#563); preserves everything green
  blockBatch,            // #562: unreadable suite report → blocked; no requeue, no revert
  type BlockOptions,     // { reason, milestonePhase? } for blockBatch
  handlePrConflict,      // reship | dissolve; #840: regate | block over validated work
  createExecMilestonePoster, // batch milestones via `ai-dossier runstate post`
  expandEvictionGroups,  // members that must revert together (§E.4 eviction groups)
  requeueMember,         // the one requeue path (abandon, aggregate eviction, dissolve, sched requeue)
  parkMember,            // #810: park a member `evicted` / `handed-back` — never auto-dispatched
  requeueParkedMember,   // #810: `sched requeue` — a parked member → full-cycle on its park-time profile
  PARKED_MEMBER_STATUSES, MEMBER_EXIT_KINDS, // #810: evicted | handed-back
  memberDispatchProfile, // #810: a member's profile (its own, else its batch's)
  recordedMemberBranch,  // #810: where a member's un-landed work is
  validatedMembersOf,    // #810: the work a dissolve must never throw away
  priorWorkInstruction,  // #810: the PRIOR WORK prompt suffix for a requeued parked member
  appendEvictions,       // #595: the one evictions[] append — skips an issue already
                         //   recorded, returns the duplicates so the caller can journal
  distinctEvictions,     // #595 read side: one record per member for a legacy state.json
  duplicateEvictionDetail, // the one eviction-duplicate wording, shared by both rails
  isPreservedMember,     // the single definition of "already green"
  createBatch,           // the single BatchEntry constructor
  batchMemberUnit,       // #809: a parallel member's slot unit, `batch:<id>#<issue>`
  slotsForBatch,         // #809: every live slot a batch holds (its own + member slots)
  type RecoveryDeps,     // inject exec/repoDir/journal/milestone-poster/suite-runner/clock
  type SuiteRunner,      // re-runs the aggregate suite after a revert or rebase
  type BatchMilestonePoster, // batch-milestone sink (createExecMilestonePoster is default)
  Journal,               // append-only events.jsonl
  appendJsonl,           // the shared mkdir+append+swallow JSONL write
  transitionIssue, transitionBatch, transitionSlot,  // typed §D transitions
  patchSlot, patchBatch, // §D.3 METADATA patches without a status change — `id`/`status`
                         //   excluded (and stripped at runtime): status goes through the
                         //   typed rails above. patchSlot moved out of engine.ts in #610
                         //   so batch-dispatch.ts can share it.
  TRANSITIONS,           // the transition tables themselves (for previews)
  buildStatusReport,     // machine-readable status incl. blocked/failed sets
                         //   (+ optional `anchorSweep` → `anchors`/`orphan_anchors`, #768/#790)
                         //   (+ optional `worktreeReader` → `kept-worktree` warnings, #791)
  keptWorktreeCandidates, buildKeptWorktreeWarnings, defaultKeptWorktreeReader,  // #791
  sweepAnchors, classifyAnchor, membersShippedVerdict, anchorLedgerBlockers,
  shippingEvidence,      // #768 anchor-close predicate (pure; readers injected)
  closeAnchor,           // #768 idempotent comment-then-close, `-R <repo>` explicit
  anchorCloseMarker, renderAnchorCloseComment, openAnchorBatches, formatBatchStatus,
  sweepOrphanAnchors, classifyOrphanAnchor, parseOrphanAnchorBody, batchAnchorStillOpen,
                         // #790 orphan sweep — batches gone from state.batches entirely;
                         //   pure, GitHub/git only via the injected list/read (never exec)
  ORPHAN_SWEEP_MAX_ANCHORS, ORPHAN_SWEEP_MAX_MEMBERS, DEFAULT_BASE_BRANCH, // #790
  BATCH_ANCHOR_LABEL,    // #790, also used by cli/src/batch-compose.ts (single source)
  issueCloseReader, parseIssueCloseTruthJson, parseRepoName,
  resolveProjectRepo,    // #768 owner/name of the cwd repo only when it IS the project's
  hasLabel,              // case-insensitive label match (#768)
  validateState,         // strict persisted-state validation (1.0.0-1.23.0 files migrate)
  DEFAULT_ISSUE_PRIORITY, DEFAULT_BATCH_PRIORITY, // priority defaults (0 / 10, #565)
  IllegalTransitionError, EnqueueError, CorruptStateError, LockTimeoutError,
  SchedNotFoundError,
  EngineTooOldError,     // state schema newer than installed engine — not corruption (#537)
  // #524: per-dispatch runs.jsonl telemetry (see "runs.jsonl telemetry" below)
  buildSchedRunLogEntry, // AgentRunUsage-sourced RunLogEntry for one completed dispatch
  appendSchedRunLog,     // JSONL append to ~/.dossier/runs.jsonl, gated by schedTelemetry (not cli's auditLog)
  readDispatchLog,       // read a unit's dispatch log, optionally from a byte offset
  schedRunsLogPath,      // ~/.dossier/runs.jsonl (re-export of @ai-dossier/core's runsLogPath)
  schedTelemetryEnabled, // false when the operator set schedTelemetry:false in ~/.dossier/config.json
  usageParserFor,        // claude/opencode usage-parser selection by spawned binary
  type SchedRunLogInput, // buildSchedRunLogEntry's input shape
  dispatchLogPath,       // <runsDir>/<unit>.log — shared by spawn (offset) and record (read)
  fileSizeOrZero,        // byte size of the dispatch log at spawn time, or 0
  // #564: reconstruct a batch's dispatch costs from raw per-unit logs on
  // disk, for batches with no runs.jsonl coverage (pre-#564, or torn down)
  listBatchDispatchLogs,   // every raw dispatch log found for a batch id, parsed from its filename
  buildBatchRunLogEntries, // ...to RunLogEntry rows, same shape a live dispatch produces
  type BatchLogEntry,      // one parsed log entry (member/tail/report/fix)
  runBatchTick,          // #523: one batch reconcile+refill pass; called by tick() after
                         //   the issue pass — loads/saves state itself, holds no lock
                         //   across the call
  type BatchDispatchDeps, // inject store/journal/groundTruth/spawnDeps/exec/runSuite/
                         //   runCapability(optional, returns CapabilityGateResult)/fsExists(optional)
  type BatchTickResult,  // spawned/completed/parked/mergeAccepted/failed (batch:<id> ids)
                         //   + blocked (issue numbers, dissolve-requeued)
  type CapOutcome,       // ok | task-failed | automation-broken | capability-unavailable
  type CapabilityGateResult, // {outcome: CapOutcome, outputTail?, reason?} — runCapability's return shape (#583)
  resumeBlockedGate,     // #583: sched resume --batch <id> — re-run the gate that blocked a batch
  resumeLandedBatch,     // #822: sched resume --batch <id> over landed work — blocked → validating; returns landed + pending
  SUITE_UNREADABLE_REASON, // #562: the blocked_reason of an unreadable batch gate
  syncIntegrationWorktree, type IntegrationSync, // #1308: sync the integration worktree with origin before a suite-unreadable resume (the CLI calls it; resumeLandedBatch does not)
  isLandedResumableBlock, LANDED_RESUMABLE_BLOCK_PREFIXES, // #822: which blocks resumeLandedBatch accepts
  isWrongProcedureMilestone, wrongProcedureShippedPr, // #822: wrong-procedure detection; did the stray run already ship?
  wrongProcedureDirective, WRONG_PROCEDURE_MARKER, // #822: the re-prompt text and its fixed opening
  type RepromptRecord,   // #822: BatchEntry.reprompted_members ({ issue, milestone_at, reprompted_at })
  buildMemberPrompt, buildBatchTailPrompt, buildBatchReportPrompt, // #523 prompt builders (#677: member carries {issue}/{batch}/{worktree}/{integration_branch})
  memberBranchFor, // #677: the member branch name, `batch/<id>-m<n>-<issue>` — one definition, every recovery surface derives from it
  DEFAULT_MEMBER_PROMPT_TEMPLATE, DEFAULT_BATCH_TAIL_PROMPT_TEMPLATE,
  DEFAULT_BATCH_REPORT_PROMPT_TEMPLATE,
  isMemberComplete, isMemberBlocked, // member milestone predicates (member-trail gated: mode=slot or batch=<id>, #677)
  isBatchTailParked,     // batch-ship awaiting-merge + pr= — the batch park signal
  isBatchPhaseDone,      // <phase> done on the anchor (batch-review/batch-report)
  batchPhaseBlockedReason, // #832: slugged reason of a `<phase> blocked` anchor milestone posted by THIS dispatch; null otherwise
  MAX_BATCH_AGENT_RESPAWNS, // #832: tail/report respawns after unverified exits before the phase ends (2)
  type BatchAgentExits, type BatchAgentPhase, // #832: BatchEntry.agent_exits ({ phase: 'tail'|'report', count })
  batchOfUnit,           // batch:<id> → <id>; null for issue units or malformed ids
} from '@ai-dossier/sched';
```

All state functions are pure (state in, new state out — the worktree-pool pattern);
`SchedStore` is the only state-I/O boundary and every mutation runs under its lock. The
engine polls ground truth OUTSIDE the lock and mutates state under it, so a slow `gh`
call never blocks other sched commands. Almost all process I/O is injectable — the
tests spawn fake agents and stub ground truth; no LLM calls anywhere. The one exception
is `runs.jsonl` telemetry (#524): `appendSchedRunLog`/`readDispatchLog` read/write the
real filesystem directly rather than going through an injected dependency, with only
`EngineDeps.homeDir` (a path override, test-only) as a seam — see "runs.jsonl
telemetry" below.

## State layout

```
~/.dossier/sched/<project>/
├── state.json     # hot operational truth — atomic tmp+fsync+rename writes;
├── config.json    # durable intent: max_slots, stall_timeout_ms, reconcile_interval_ms,
│                  # pr_poll_interval_ms, dispatch (incl. report_prompt,
│                  # phase_stall_timeout_ms, fence_takeover_timeout_ms, tiers — #527,
│                  # suite_command — #562, disallowed_tools — #591), auto_upgrade — #537,
│                  # dissolve_policy — #563, default_batch_priority — #565,
│                  # max_full_review_members — #771, member_parallelism — #809
├── events.jsonl   # append-only event journal (the operator's flight recorder)
├── service.json   # `service install --path-prepend` directories (#1302)
├── engine-standby.json  # the unit's last start that found the lease taken (#1302)
├── runs/          # per-unit agent output logs (issue-<n>.log)
└── .sched-lock/   # cross-process directory mutex (pid; stolen from dead holders)
```

Sched also writes OUTSIDE this per-project tree: one `runs.jsonl` entry per completed
dispatch goes to `~/.dossier/runs.jsonl` (#524) — the same global, cross-project file
`cli`'s `ai-dossier run` already appends to, read by `ai-dossier sched stats` and
`ai-dossier history` alike. See "runs.jsonl telemetry" below.

### runs.jsonl telemetry (#524)

`packages/sched/src/run-log.ts` closes a gap where scheduler-dispatched agents never
appeared in `~/.dossier/runs.jsonl` — per-issue cost could not be baselined. One entry
is appended per completed dispatch (`recordDispatchRunLog` in `engine.ts`, called from
every place a dispatch's exit is first detected: the dead-pid rail, the
external-advance rail, a stall-timeout kill, and a dependents-blocked kill), sourced
from the agent's `modelUsage` map — never blended with the top-level `usage` block,
the fix for a ~43% fabricated-saving discrepancy the two blocks were found to produce.
`recordDispatchRunLog`/`recordMemberRunLog` also return the last tool the dispatch called
(`parseLastToolUse`, `@ai-dossier/core`, #591), when the log yielded one — the exit itself
attributes to a concrete cause (e.g. `Monitor`) without opening the transcript. It rides the
non-terminal `verify-incomplete` event on every unverified exit and, once the escalation
ladder is exhausted, the terminal `unit-failed` (`agent-exited-unverified` /
`unverified-exit-at-strongest-tier`) as `last_tool`; a stall-timeout kill carries it too. Only
the dead-pid detection rail and the stall kill RECORD a fresh log slice (a `runs.jsonl`
entry) in the same tick — `recordDispatchRunLog` is once-per-dispatch and refuses to
append a second entry over the same slice. Since #620 a slot already `exited`/`verifying`
when reconciled again still ATTRIBUTES one: `readDispatchSignalsForSlot` re-parses the
same static slice (since #629, for the last-tool-call AND API-error-classification
signals together — see the dispatch-health section above), writing nothing, so it
carries no exactly-once constraint. That matters because the verify decision lands on a LATER tick than the
dead-pid detection whenever ground truth was unreachable in between — previously the
tool name was simply lost on exactly the runs hardest to diagnose. The read is deferred
behind a thunk so only the tick that reaches the unverified-exit decision pays for it,
never the ticks that return early on an outage.

The dispatch log (`runs/<unit>.log`) is per-UNIT and opened in append mode
(`createSpawnDeps`), so a redispatched unit's second agent writes its output AFTER the
first's, in the SAME file — `SlotEntry.log_offset_at_spawn` (schema 1.8.0, stamped
right before every spawn) is what lets `recordDispatchRunLog` read only the current
dispatch's own slice, so a redispatch's entry is never corrupted by concatenation
(claude) or double-counted (opencode) against a prior dispatch's output.

Every dispatch log opens with a `{"type":"sched-dispatch","ts":…,"cmd":[…]}` preamble
line written at spawn, followed by a `{"type":"sched-dispatch","event":"spawned","pid":…}`
marker once the child exists — so a log is never 0 bytes for a unit that ran, each
dispatch's slice is self-describing, and a slice can be joined to its `events.jsonl`
record by pid rather than by timestamp alone. Every `@ai-dossier/core` usage parser
skips that `type`.

**Why the default dispatch command streams.** `--output-format json` buffers the entire
session and writes ONE object at process exit. The batch pilot's six 0-byte logs are
exactly the six units advanced by ground truth (`external-advance`) and killed while
still alive — the one-shot write never happened. `--output-format stream-json --verbose`
fills the log per turn, and `parseAgentUsage` sums per-turn `assistant` usage when a
dispatch was killed before its final `result` event, so an interrupted run still reports
real tokens instead of null.

**Opt-out.** Writing is gated by `schedTelemetry` in `~/.dossier/config.json` (default
**on**), read directly here because `sched` cannot depend on `cli`. This is deliberately
NOT the CLI's `auditLog`, which scopes `ai-dossier run`'s own entries: honouring it would
silently leave an opted-out operator with zero scheduler cost visibility, and ignoring it
would just as silently widen a flag whose documented scope is the audit log. A skipped
write is journaled `run-log-skipped reason=telemetry-disabled`, so a missing entry is
never indistinguishable from a lost one.

**Reading the journal when a row is blank.** An entry whose token fields are all null is
journaled `run-log-no-usage` with a `reason` — `log-unreadable`, `log-empty`, or
`no-usage-events` — so a row of dashes in `sched stats` can be explained without
re-deriving it. A successful append is journaled `run-log-recorded`; a failed one,
`run-log-failed` with the target file. Dispatches ended by `sched abandon` release the
slot without recording, so they are not costed. (`finalizeRunLogEntry` in `run-log.ts`
is the single implementation of this journal-then-append tail, shared by
`recordDispatchRunLog` here and batch dispatch's `recordMemberRunLog` below — #564.)

**Batch members (#564).** `batch-dispatch.ts` spawns members/tail/report/fix agents
directly (`deps.spawnDeps.spawn()`), bypassing `recordDispatchRunLog` above entirely —
`runs.jsonl` had zero coverage for batches even after #524/#531 shipped the per-issue
capture. `recordMemberRunLog` (`batch-dispatch.ts`) closes that gap for MEMBER
dispatches, attributed to the same `issue:<n>` unit scheme ordinary dispatches use, so a
member's cost shows up in the default `sched stats` view with no new read-side logic.
Tail/report/fix agents still never write to `runs.jsonl` (wiring that in needs each of
their spawn functions to stamp `SlotEntry.spawned_at` first, same as the original
member bug); `sched stats --batch <id>` (`packages/sched/src/batch-stats.ts`) instead
recovers their cost — and any historical batch's, predating #564 or already torn down —
by reading the raw dispatch logs on disk directly, the same recovery a human previously
 did by hand (`docs/reports/batch-pilot-2-execution.md` §13). Claude-shaped and recognizable
 OpenCode logs reproduce tokens, reasoning, steps, provider, and cost availability; a
 token-consuming all-zero OpenCode cost is `unpriced`. `Duration`/`Tier` are always `-` for a `--batch`-reconstructed row (a raw log
carries neither the dispatch's spawn time nor its tier) — a structural limit of
after-the-fact recovery, not a missing-data bug.

- **Crash safety**: a process killed between writes leaves the previous complete state,
  never a partial file; restart resumes identically (proved by `restart.test.ts`) —
  running slots with dead pids are re-detected and verified, slots left `assigned` by a
  crash between assign and spawn are spawned, and a dispatched entry no slot holds is
  requeued.
- **Corrupt state is loud**: `load()` throws `CorruptStateError` naming the file and
  offending record/field. Preserve the original and repair only that record; resetting
  the queue loses local cleanup obligations that GitHub cannot reconstruct.
  Malformed uniquely identified **terminal** batches (`done`, `dissolved`, `stopped`)
  can be isolated automatically under the state lock, only when no active/parked
  entry or held batch/member slot references them and the entire remaining state
  validates. Before replacing the record with an inert terminal placeholder, the
  loader durably preserves the exact original snapshot in
  `quarantine/<sha256>.json`, with record indexes/IDs/reasons in the companion
  `<sha256>.manifest.json`. The placeholder retains terminal queue references but
  no executable paths, runs, PR or anchor; it warns with the evidence location on
  reopening. Original cleanup obligations remain **pending operator reconciliation**
  in that evidence, never marked successfully torn down. Reconcile only the named
  record's obligations using verified process/worktree identities; do not execute
  paths/PIDs copied from malformed evidence. Evidence write/verification/fsync failure
  leaves the original state unchanged and refuses recovery. Active, ambiguous or
  globally corrupt state still fails closed. Valid historical runs retain membership
  after re-enqueue so ordinary verified cleanup can finish; dependencies use the
  current queue entry's batch association instead of historical membership.
  Every `load()` synchronously acquires the state mutex, requires directory write
  access and can time out (`LockTimeoutError`); recovery may write evidence and
  replace state. It is non-reentrant: inside `withLock`, use the supplied state.
  On Linux the permanent `.sched-lock.guard` inode is held with util-linux
  `/usr/bin/flock` until release (and automatically released on process death);
  never delete/replace that file. Atomic ownership-directory publication prevents
  a killed reader from leaving a PID-less lock. Non-Linux platforms retain the
  directory mutex but refuse automatic stale takeover: verify the old owner is
  dead and reconcile `.sched-lock` manually before restarting. This avoids
  stealing a live replacement owner from a stale PID observation.
  A `state.json` written by a newer
  schema than the installed engine is not corruption — `load()` throws the more specific
  `EngineTooOldError` (#537), pointing at an engine upgrade rather than at deleting real
  queue data.
- **Schema**: state/config files from #460 (schema 1.0.0), #464 (1.1.0), #468 (1.2.0),
  #472 (1.3.0), #500 (1.4.0), #505 (1.5.0), #504 (1.6.0), #523 (1.7.0) and #524 (1.8.0)
  load and migrate to the current schema (1.31.0 — 1.24.0 was #810: no backfill,
  `kind`/`branch` optional, absent = an `evicted` record with no branch) automatically
  (slot `branch`/`last_head`/`pid_start`, slot `role` (inferred from the
  unit's queue entry, with the persisted `phase` as a fallback — #500), entry
  `pr`/`cleanup`/`failure_evidence`, batch `anchor`/`branch`/`run_id`/`eviction_groups`/
  `evictions`/`fix_attempts`/`rebase_attempts`, state-level `last_pr_poll_at` backfill to
  null, state-level `consecutive_suspect_dispatches`/`last_suspect_dispatch_unit`
  backfill to `0`/`null` — #505, slot `gen`/`fenced_at` backfill to `0`/`null` — #504, and
  slot `spawned_at`/`log_offset_at_spawn` backfill to `null`/`null` — #524,
  state-level `last_label_poll_at` backfill to `null` — #544, entry `priority` and batch
  `member_gates`/`blocked_reason` — #565/#583, slot
  `stale_milestone_ignored_for` backfill to `null` — #610, and state-level
  `consecutive_dispatch_api_errors`/`dispatch_pause_reset_at` backfill to `0`/`null` —
  #629; batch `anchor_closed_at` and `anchor_close_failed_reason`/`_since`/`_ticks`
  backfill to `null`/`null`/`null`/`0` — #768, schema 1.22.0; batch `member_dispatch`/`member_runs`
  backfill to `null`/`[]` — #809, schema 1.23.0 — a null mode past `ready` runs serially;
  `IssueStatus` gains `handed-back`, `EvictionRecord`/`FailureEvidence` gain optional
  `kind`/`branch` — #810, schema 1.24.0; batch `pr_detect_ambiguous_reason`/`_since`/`_ticks`
  backfill to `null`/`null`/`0` — #789, schema 1.25.0).
  Schema 1.26.0 (#832): `BatchEntry` gains `agent_exits` (the per-phase tail/report
  respawn counter); `null` is backfilled on load.
  Schema 1.27.0 (#822): `BatchEntry` gains `reprompted_members`
  (`{ issue, milestone_at, reprompted_at }` records; `[]` backfilled).
  Schema 1.28.0 (#855): `BatchEntry` gains `worktree_kept` (the members-closed keep
  decision, persisted; `false` backfilled) and `MemberRun` gains `teardown_failed_at`
  (`null` backfilled). A 1.27.0 `done` batch still carrying a live member run loads as
  kept — the old engine never recorded the decision, so the default is to keep.
  Schema 1.29.0 (#844): `SlotEntry` gains `kill_sent_at`/`kill_escalated_at` (the
  SIGTERM → SIGKILL escalation anchor and its journal dedup marker; `null`/`null`
  backfilled, cleared when the slot goes idle).
  Schema 1.30.0 (#637): `QueueEntry` gains `ground_truth_unreachable_condition` (the
  `ground-truth-unreachable` streak's stable per-site key — a changed key starts a new
  streak; `null` backfilled, cleared with the other entry dedup markers).
  Schema 1.31.0 (#1390) adds same-tier retry accounting, interrupted stall recovery,
  fence labels and tool counters. Missing counters start at zero on older slots.
  Redispatch archives logs larger than 8 MiB beside the new log to isolate stale writers.
  No version change (#1310): `EvictionRecord` gains optional `unreverted`, and
  `FixAttemptRecord` optional `head`/`commits`; absent on older records.
  No version change (#1418): `QueueEntry` gains optional `base_wait_checked_at` and
  `base_wait_unanswered`; absent = an ordinary park. An older engine ignores them and watches
  the entry as an ordinary parked PR.
- **`max_slots`** bounds live units (`assigned | running | recovering`); dependency
  edges gate readiness — an issue with an unmerged dependency, and a batch behind an
  unmerged batch, are never runnable.
- **Pause** stops new assignments only (including report-agent dispatch — #505) and,
  since #629, every batch respawn wedge in `runBatchTick` — tail, member continuation,
  fix, report, and the `ready` → `claimAndSetup` claim, which previously ignored `paused`
  entirely (`runValidate` is excepted: a local suite run, not a dispatch) — and an
  unescalated per-issue redispatch (`enterRecovery`/`reconcileRecovering`, held in
  `recovering` until resumed). Abandon routes through the typed failure rails
  (`evicted → requeued{full}` for batch members — nothing green is discarded). A pause
  can be manual (`sched pause`) or automatic (dispatch-health, #505/#629 above); `sched
  resume` clears the flag and both dispatch-health streaks.

## Status health warnings (#776, #791)

`sched status` (and `warnings[]` in `--json`) flags state nobody came back to, each with
its exact remedy. Most kinds come from `buildStatusWarnings`, pure over state + engine
lease + clock; `kept-worktree` (below) comes from the separate `buildKeptWorktreeWarnings`,
since it needs local git/fs reads — it only appears when the caller passes a
`KeptWorktreeReader` to `buildStatusReport` (the CLI always does; a test harness omits it
to skip the check entirely):

- **`long-pause`** — paused for more than 24 h (`STATUS_HEALTH_WARNING_AGE_MS`), measured
  from `paused_at`, which `setPaused` stamps on the running → paused edge and clears on
  resume. A pause recorded before `paused_at` existed is flagged as "unknown age".
- **`stale-engine-lease`** — the engine lease holder's pid is dead while queue entries are
  unfinished or slots live: nothing is ticking (`sched start`).
- **`stuck-slot`** — a live slot (`assigned`/`running`/`recovering`) with no progress for
  more than 24 h (`sched stop --issue N` / `--batch B` once the work is confirmed done or
  abandoned).
- **`stale-closed`** — each tick polls `issueClosed` for every `recovering` cycle slot; a
  closed issue sets the entry's sticky `stale_closed_at`, journals `stale-closed` once, and
  the recovery rail never respawns it (even after `sched resume`). Report slots are exempt:
  their issue is closed at merge by design. Remedy: `sched stop --issue N`.
- **`kept-worktree`** (#791) — a `done` batch whose `worktree` or `member_worktree` is
  still set in the ledger: the `members-closed` stale-blocked reconcile below
  intentionally leaves it in place (it may hold unpushed operator repair work), and
  nothing else surfaced it until now. Also (#834/#855) each parallel `member_runs[]`
  tree left on disk: every not-torn-down run of a `done` batch (a kept batch's, or one
  a crash stranded), and a run of any ended batch whose teardown FAILED
  (`teardown_failed_at` — the message says so; the cause is in the `teardown-failed`
  journal line, and the scheduler never retries it). For failed teardowns, `sched status` asks the
  operator to verify ownership before probing or touching the checkout. For each
  deliberately kept path it reports
  whether it still exists on disk; whether it is pool-claimed (the claim is held
  indefinitely until returned); and, via two local, read-only `git` probes scoped to
  that worktree's own `HEAD` (`git --no-optional-locks status --porcelain`, `git log
  HEAD --not --remotes`), whether it has uncommitted or unpushed work. The remedy is the
  proposed cleanup command. Verify the current owner, checkout and branch before
  acting, especially after an ownership refusal (#1256). For member pool claims use
  `worktree-pool return-assigned --path P --issue N --branch B --id ID` (0.7.9+).
  The displayed `git worktree remove <path>` or `worktree-pool return --path <path>` command,
  is shell-quoted for reporting and never executed by status. `reconcileKeptWorktrees`
  (`batch-dispatch.ts`, run every tick) separately clears the ledger's `worktree`/
  `pool_claimed` fields once there is DEFINITIVE evidence the cleanup already
  happened — the path no longer exists, or the pool itself reports it back as a warm
  spare — so the warning does not persist after the operator (or the pool) has already
  dealt with it. For failed member cleanup, a missing path also requires
  confirmation from Git and, for pool claims, release evidence from the original
  pool inventory. Reconciliation never removes anything itself. A candidate whose path is currently
  claimed by a different, still in-flight batch is skipped (a returned pool worktree can
  be re-issued before the done batch's own field clears). Local-git-only, capped at 10
  probed candidates per run — no network call, so unlike `sched status --anchors` this
  runs by default.

## Batch anchors close only on positive evidence (#768)

A batch's anchor issue used to close only on the happy path (batch-integrate's
post-merge step, #720). A batch that blocked, was recovered by hand, or whose members
shipped through PRs of their own left its anchor open forever (imboard#4244,
imboard#4253). Each tick now runs `reconcileAnchorClosure` (`batch-dispatch.ts`, with the
predicate in `anchor-close.ts`) over `blocked`/`done` batches touched within the 7-day
`STALE_BLOCKED_RECONCILE_WINDOW_MS` whose anchor is not yet recorded closed:

- **Closes only when every member shipped.** Each member issue must be CLOSED with
  `stateReason=COMPLETED`, and its close event's closer must be a PR of the project's own repository MERGED
  into the batch's `base_branch` or a commit reachable from `origin/<base>`
  (`shippingEvidence`). A hand close — no linked PR or commit — is not evidence: an
  issue's author can close their own issue. One more path counts for a hand close: a
  PR of the project's repository, MERGED into the base, that GitHub lists as closing
  the issue (`closedByPullRequestsReferences` — `Closes #N` parsed but not acted on,
  the imboard#4116 shape); that still needs a PR merged by someone with write access — though
  not necessarily by whoever wrote its `Closes #N`. That reference must also have merged inside
  the member's last open stretch, on every hand close: strictly AFTER the stretch began — the
  last reopen (#799; one merged before it did not finish the issue, that is why it was
  reopened: `member-closed-by-hand-ref-pr-<n>-predates-reopen`), or, never reopened, the
  issue's creation (#850; a PR merged before the issue existed can only have been linked by an
  edit made after the fact: `…-predates-issue`) — and no later than its close (#850; one merged
  after the close did not back it: `…-postdates-close`). The bounds are on when the PR merged,
  not on when its `Closes #N` was written: a reference edited into a PR that merged inside the
  stretch still vouches (#850 chose the time bound over reading when the link was made). A
  reopen, creation or close time that cannot be read refuses outright, however long the
  reference list (`member-closed-by-hand-reopen-unreadable`, `…-created-time-unreadable`,
  `…-close-time-unreadable`); a reference whose merge time cannot be read never vouches
  (`…-merge-time-unreadable`). A refusal names only the PRs failing the first bound that
  applies — merge time unreadable, then merged after the close, then merged before the
  stretch — so a mixed list does not name every rejected PR. The reference list is read one
  page (100) deep: a longer list whose first page holds no reference that vouches reads
  `unknown` (`member-closed-by-hand-refs-truncated`, #850), not a refusal — one may be on a
  later page — unless another member already makes the anchor needs-operator (the truncated
  member is then named among its reasons). It does not clear on a re-read: list every reference
  with `gh api graphql --paginate -f query='query($endCursor:String){repository(owner:"<owner>",name:"<name>"){issue(number:<n>){closedByPullRequestsReferences(first:100,after:$endCursor,includeClosedPrs:true){pageInfo{hasNextPage endCursor} nodes{number merged mergedAt baseRefName}}}}}'`
  and close the anchor by hand if one merged into the base inside the stretch. Remedy for a
  refusal: a new PR or commit that closes the member, or close the anchor by hand — reopening
  and re-closing the member does not help (the reference then predates the reopen). A member
  issue that no longer resolves (deleted/transferred) reads `member-missing` — needs-operator,
  not an outage.
- **Never over a failure trail.** Any evicted member, any member in a failure status
  (`ISSUE_UNIVERSAL_FAILURE_EDGES` + `evicted`/`handed-back`/`requeued`), any member requeued out of
  the batch, a dissolved/stopped batch, or a `decision-pending` label on the anchor or a
  member (case-insensitive, `hasLabel`) leaves the anchor open. The ledger is re-checked
  on a fresh load immediately before the close.
- **Idempotent and attributable.** The anchor gets one comment naming each member's
  shipping PR or commit, starting with `<!-- batch-close:v1 batch=<id> anchor -->`;
  only that marker on a comment by the authenticated gh user counts, so a rerun after a
  failed close closes without a second comment. `anchor_closed_at` is then recorded and
  the anchor is never polled again.
- **Only the verified repository.** The pass runs only when `EngineDeps.anchorRepo` is
  set — `sched start` sets it from `resolveProjectRepo`, i.e. only when the cwd IS the
  project's repository — and every `gh` call names it (`-R`, explicit GraphQL owner/name).
- **Members-closed reconcile evidence.** The same predicate is a third evidence kind
  for #686's stale-blocked reconcile (`members-closed`), which survives the mandated
  rebase-merge that makes the ancestry probe structurally dead. It finishes the terminal
  rail inline but never tears the blocked worktree down (it may hold unpushed work);
  since #855 the decision is persisted as `worktree_kept`, so the terminal-batch safety
  net leaves the batch's parallel `member_runs[]` trees in place too (`torn_down` stays
  false). The journal line says the worktree was kept, and `sched status` then raises a
  `kept-worktree` warning for it on every run until the ledger field clears — see
  above and `reconcileKeptWorktrees` (#791).
- **PR-detection evidence (#789).** When `batch.pr` was never recorded at all — a PR
  opened by hand, e.g. imboard#4255 — the stale-blocked reconcile also looks for
  exactly one MERGED pull request whose head is the batch branch, based against
  `batch.base_branch`, created at or after the batch's own `created_at`, and not from a
  fork (`GroundTruth.mergedPrForBranch`: `gh pr list -R <repo> --head <branch> --base
  <base> --state merged`, gated on the same verified `resolveProjectRepo` #768 uses —
  absent entirely without one). Positive evidence only: zero candidates records
  nothing and falls through to the branch/members evidence below; two or more is
  `ambiguous` — no PR is recorded, and only when no OTHER evidence reconciles the
  batch that same tick is the ambiguity journaled (`pr-detect-ambiguous`, deduped like
  `pr-watch-failed`: once per `blocked` stretch, re-announced every
  `JOURNAL_DEDUP_REANNOUNCE_TICKS`; a batch that leaves `blocked` any way — this
  reconcile's own success, `sched resume --batch`, `sched abandon` — or `sched
  attach-pr` recording the batch's PR clears the marker,
  so a later re-block never inherits a stale streak). A batch that still reconciles via
  `commits-in-base`/`members-closed` does so without a PR and finishes inline, same as
  before #789. On a match, `batch.pr` is recorded as part of the SAME `blocked →
  merged` transition (the `stale-failure-reconciled` line then also carries
  `pr_detected: true`), so the ordinary `deployed` machinery (item 6, "Report dispatch",
  under "The PR watcher + tail work (#468)" below — shared infrastructure, not
  per-issue-only despite the section's origin) dispatches the report agent exactly as if the
  fleet had opened the PR itself, and `sched status`'s existing `pr` column shows it.
  Recording `batch.pr` never closes the anchor by itself — that stays #768's own
  evidence-gated `reconcileAnchorClosure`, unchanged. An ambiguous match still lets the
  batch reconcile via its other evidence; otherwise the operator resolves it with
  `sched attach-pr` (below), or falls to `sched abandon --batch`.
- **`sched attach-pr --batch <id> <pr>` (#824).** The operator's explicit, auditable
  answer to `pr-detect-ambiguous` — and the scripted form of the `batch-integrate`
  dossier's manual-recovery step that hand-records a batch PR (Step 6b of that registry
  dossier; `<pr>` also accepts `#4270`). Positive evidence only: the project repository is verified first
  (`resolveProjectRepo`; unverifiable → refused before any PR is read), the PR is read
  with `gh pr view <pr> -R <owner/name>` (`GroundTruth.batchPrCandidate`, repo-gated like
  `mergedPrForBranch`), and it must pass the SAME candidate checks #789's automatic path
  applies (`checkBatchPrCandidate`: not a fork, head = `batch.branch`, base =
  `batch.base_branch`, a real merge timestamp, created at or after the batch) plus an
  explicit `state == MERGED` and a positively-read `isCrossRepository == false`. Any
  mismatch, a failed or unusable gh read, a batch that is not `blocked` (or has no
  branch), or a batch whose `batch.pr` is already a DIFFERENT PR refuses with a message
  naming why — nothing written, nothing journaled; the same PR already recorded is a
  no-op. There is no `--force`: every check reads a field `gh pr view` always returns.
  On success `batch.pr` is recorded and the `pr_detect_ambiguous_*` streak cleared in
  one locked write (`updated_at` is touched, which re-arms the 7-day reconcile window),
  journaled as its own `pr-attached` event — never `stale-failure-reconciled` /
  `pr_detected`, so `events.jsonl` always tells operator from automatic apart. Nothing
  else happens in the command: the next tick's stale-blocked reconcile settles the batch
  on its ordinary `pr-merged` evidence (report + teardown follow; that read, `prState`,
  is `-R`-pinned too whenever the engine's repo is verified), and the anchor closes only
  through `reconcileAnchorClosure`, which never reads `batch.pr`. A batch with a surviving
  member that was never dispatched is refused too — the reconcile would never settle it
  on PR evidence. `--json` emits `{batch, repo, outcome: "attached", pr, mergedAt,
  clearedAmbiguousTicks}` or `{batch, repo, outcome: "already-attached", pr}`.

Everything else is surfaced, never closed: `sched status --anchors` (opt-in; `status`
makes no GitHub call without it) lists each still-open anchor of a batch no longer in
flight as `closable`, `needs-operator` or `unknown`, with every member's GitHub and
ledger state, stopping its reads at the first failed one (a truncated reference list's
`unknown` is not a failed read and stops nothing, #850). A blocked batch milestone now
reads `next=operator`, not `next=done`.

Journal: `anchor-closed` (including "found already closed") and `anchor-close-failed`
(deduped like `pr-watch-failed`: once per streak, re-announced every
`JOURNAL_DEDUP_REANNOUNCE_TICKS`).

### Orphaned anchors — batches dropped from the ledger entirely (#790)

The sweep above only ever walks `state.batches` (`openAnchorBatches`) — an anchor whose
batch fell out of the ledger ENTIRELY (a lost or reset `state.json`; imboard#4244/#4253
were exactly this shape: `sched status --json` showed `batches: []` with both anchors
still open) is invisible to it. The same `--anchors` flag also runs a GitHub-only sweep
for exactly that: `gh issue list --label batch-epic --state open` for the pinned
project repo, excluding anchors the ledger sweep already covers, recovering each
orphan's members from its own issue-body checklist (`parseOrphanAnchorBody`) and
classifying with the same shipping-evidence logic (`classifyOrphanAnchor`, sharing
`readMembersShipping`/`anchorGroundVerdict` with `classifyAnchor` above) — minus the
ledger check, which cannot apply to something not in the ledger. Reported under
`== Orphaned batch anchors (not in ledger) ==` (`orphan_anchors` in `--json`, `null` when
the sweep did not run OR the GitHub list call itself failed — rendered `(unavailable)`,
never silently as `(none)`) as `orphan-closable-candidate`, `orphan-needs-operator`, or
`orphan-unknown` — deliberately never the ledger sweep's bare `closable`: without a
ledger there is no eviction/requeue trail to rule out, so even a clean read is a
CANDIDATE for a human to confirm. Capped at `ORPHAN_SWEEP_MAX_ANCHORS` (20) classified
per run — ledger-tracked anchors are excluded BEFORE that cap, from a GitHub fetch
(`ORPHAN_LIST_FETCH_LIMIT`, 100) wider than it, so a busy repo's tracked anchors cannot
crowd real orphans out; `orphan_anchors_truncated` (`StatusReport`) and a rendered
truncation line fire when candidates still exceeded the cap. The anchor body is
untrusted input (anyone who can edit an open `batch-epic` issue controls it): member
numbers outside the valid GitHub issue range are dropped, a body over
`ORPHAN_SWEEP_MAX_MEMBERS` (50) refuses with NO reads at all (`members-over-cap`), and
`base_branch` is checked twice — syntactically (`SAFE_REF_RE`, falling back to
`DEFAULT_BASE_BRANCH`/`main` when unsafe) and then against the expected/configured
base (`expectedBaseBranch`, default `main`): a value that names a DIFFERENT — even
syntactically valid — branch can never produce `orphan-closable-candidate`, only
`orphan-needs-operator` with reason `base-branch-nonstandard:<value>`, since it decides
what counts as shipped and an editable issue field is not trusted to pick that
unsupervised. Report-only by construction, exactly like the ledger sweep — `list`/`read`
are pure lookups with no write capability, proven by a recording-`ExecFn` test over the
real gh-argv-building path (`anchor-close.test.ts`).

Separately, `sched abandon --batch` warns — stderr line plus a journaled
`batch-anchor-open-on-abandon` event, and an additive `anchor_open` field on
`abandon --json` — rather than refuses, when it dissolves a batch whose anchor is still
open on GitHub. Nothing in this codebase currently removes a batch row from
`state.batches` (`abandonBatch` dissolves in place, status `dissolved`, still
ledger-swept above), so this is a courtesy at the one real moment an operator ends a
batch's active lifecycle — never a gate, and never a substitute for the orphan sweep. The
CLI's repo-verification exec is timed (10s) on this path too, so an abandon that used to
make no network calls at all cannot hang on an unresponsive `gh`.

## Hard-block labels are re-read every tick (#544)

#507's enqueue pre-screen resolves an issue's GitHub labels in the CLI and lands the
entry as `blocked reason=label:<name>`. That screen runs once, at enqueue time — so
before #544 a decision the human resolved never reached the queue: the entry stayed
blocked forever and `sched status` kept printing a stale reason. The engine now re-reads
the labels itself, on both sides of the same check:

- A `label:<name>`-blocked entry whose label is gone returns to `queued` (`label-cleared`),
  and normal dependency gating takes it from there — a free slot can pick it up in the
  same tick.
- A **dispatchable** entry that GAINED a hard-block label moves to `blocked`
  (`label-blocked`) before the dispatch pass, so a fresh human hand-off is never
  dispatched over. An already-`dispatched` unit is left alone: a late label must not
  abandon a live agent's work.
- A blocked entry whose label CHANGED gets its reason refreshed in place.
- An unreachable read (`gh` down, auth expired) journals `label-check-failed` and decides
  NOTHING. `issueLabels` returns `undefined` for a failed read and `[]` for a verifiably
  unlabelled issue — flattening the two would dispatch over a live hand-off whenever
  GitHub is flaky.

The watch set is every label-blocked entry plus the runnable issue units a dispatch
could actually place this tick — the latter capped at `max_slots`, so the per-tick `gh`
cost tracks the SLOT count rather than the backlog, and skipped entirely while the
scheduler is paused. A tick with work re-reads every tick; a tick with nothing else to
do (no live slot, nothing runnable) re-reads at most every `label_poll_interval_ms`
(default 10 min), from the persisted `last_label_poll_at` — so an idle fleet parked on
human decisions stays cheap. The timestamp advances only when a read actually returned
something, so `sched status` never claims a check that a `gh` outage prevented.
`HARD_BLOCK_LABELS` lives in `labels.ts` and is re-exported by
`cli/src/hard-block-labels.ts`, so the enqueue screen (#507), the classify screen (#538)
and this one cannot drift apart.

The `max_slots` cap is exact while nothing is blocked (`freeCapacity <= max_slots`, and
blocking nothing preserves candidate order, so every unit dispatched below was read). On
a tick that DID block something, units outside the read window are deferred for one tick
rather than dispatched on information nobody gathered — which costs nothing in the common
case, so #525 AC5's same-tick refill is untouched whenever no label moved.

**Scope note.** Per-issue dispatch only. Batch members (`mode: 'slot'`) and batch anchors
are not re-screened — `runnableUnits` filters to `mode: 'full'`, and `runBatchTick` has
its own claim path — so a hard-block label landing on a batch member mid-wave is not
caught here; `enqueue` still refuses to enqueue an already-labelled issue as a batch
member. Nor does the screen cover a unit that becomes dispatchable INSIDE the tick's lock
(its dependency shipped this very tick, or `requeueOrphanedDispatches` returned it to the
queue) and is dispatched before the next snapshot reads it: closing that would mean
deferring every in-lock arrival by a tick, which is exactly the guarantee #525 exists to
provide. Both are narrower than the gap this section closes — before #544 nothing was
re-screened at all — but neither is closed by it.

## The PR watcher + tail work (#468)

Dispatched runs park their PR on `auto-merge` (detached ship mode) and exit — **only where
a merge mechanism is confirmed** (#887). sched's watch only WAITS for a merge; it never merges,
so the default prompts render `{ship_clause}` from `GroundTruth.mergeMechanism()` (`gh api
repos/<r>` `allow_auto_merge` + allowed methods, and a scan of the remote default branch's
`.github/workflows` for a label watcher, both read through the GitHub API so a stale local
`origin/*` ref can never hide a newly added watcher — #921; cached 10 min). A confirmed mechanism still parks only
after `gh pr view --json autoMergeRequest` reads back non-null (the label is not proof); with no
confirmed mechanism — or an unknown one — the run ships **attached** (waits for checks, merges
with an allowed method) and blocks `no-merge-mechanism` if it cannot. A batch tail needs a
confirmed *watcher* (native auto-merge alone never confirms a detached batch ship). An
`awaiting-merge` milestone carrying `ship_mode=attached` is not a park. Backstop for custom
prompts: a parked, OPEN PR with no auto-merge request and no watcher (positively read absent —
unknown never counts) that persists past 10 minutes fails `no-merge-mechanism`; the batch PR
watch has the same backstop (#921): the batch blocks `no-merge-mechanism`, and the onset marker
(`BatchEntry.no_merge_mechanism_since`) resets when a request lands. The engine owns everything after the park:

1. **Park detection (AC1)** — an agent exit whose latest milestone is the ship
   phase's `awaiting-merge` (with `pr=`) is a VERIFIED park, not an unverified
   exit: the entry moves to `parked`, the slot is released (a waiting unit
   consumes zero slots), and the watcher takes over.
1b. **Recovery-adopted park (#596)** — a unit about to fail TERMINALLY for an
   unverified exit, whose branch ground truth reports an open PR, parks on
   that PR instead of dying as `unverified-exit-at-strongest-tier`. The
   `pr-parked` event carries `detail: "unverified-exit-recovered-open-pr"`
   and the `branch` the PR was found on, so a milestone-verified park (no
   `detail`) and a recovery-adopted one are distinguishable in
   `events.jsonl` without cross-referencing the ladder. Report slots are
   excluded — a report agent has no branch of its own.
1c. **Base-branch wait (#1418)** — an exit on `ship blocked reason=base-red`
   parks too, with a `detail` that starts "waiting for the base branch". See
   [Waiting for a red base branch](#waiting-for-a-red-base-branch-1418).
2. **PR watching (AC1)** — parked PRs are polled every `pr_poll_interval_ms`
   (default 150 s — "every 2–3 min", persisted `last_pr_poll_at` so a restart
   honors the cadence; checked on each reconcile tick when due, so a
   `reconcile_interval_ms` longer than the interval slows the effective cadence)
   via `gh pr view --json state,mergedAt,mergeable,labels`.
   A merge is accepted only when state is MERGED **and** `mergedAt` is non-null
   **and** the issue is closed — never inferred from an agent exit. An
   unreachable poll pauses the watcher (decision 2, option A).
3. **Failure states (AC3)** — `CONFLICTING`, closed-unmerged, or the
   `auto-merge-blocked` label fail the unit with the reason and block its
   TRANSITIVE dependents. The engine never merges anything itself. A unit
   waiting for its base branch (#1418) fails only on closed-unmerged or at
   its time limit.
4. **Gating on MERGE, not park (AC4)** — `parked` is not a satisfied status:
   dependents stay blocked until the merge lands (`parked → shipped`). A
   base wait can instead go back to `queued` (#1418).
5. **Teardown as a script (AC2)** — on merge, the run's setup milestone
   (read once through `ai-dossier runstate list --trusted --json` — owner / member /
   collaborator or an allowlisted GitHub App only (#1289; App fleets need CLI >= 0.96), and
   the worktree path must pass a containment check before any destructive
   subprocess) chooses the script: pool-claimed worktrees run
   `worktree-pool return --path <wt> --json` (the pool's own self-check is the
   verification); cold worktrees run
   `git worktree remove --force <wt>` with a path-gone check. Both are
   verify-first idempotent; a failed step records `cleanup=failed-<step>` on
   the entry and in the journal — degradation, never unit failure.
6. **Report dispatch (AC2)** — once teardown is recorded (when a slot is
   free — a waiting report consumes zero slots), a **mechanical-tier** report
   agent is spawned with the report-phase prompt (`dispatch.report_prompt`;
   `{issue}`/`{pr}`/`{cleanup}` substituted — the cleanup status rides into
   the report). The slot records `role: 'report'` at assignment, fixed for the
   assignment and never resynced by `phase-updated` (#500) — the issue is already
   closed at merge, so for a report-role slot the closed signal is suppressed and
   only a `report done` milestone completes the unit. A stalled report retries at the same tier.
   When the shared two-retry budget runs out, the unit
   completes (`done`, reason `report-recovery-cap` for process retries or `report-escalation-cap` for escalations) with a `report-failed`
   journal event — the work is merged, so dependents are never re-blocked.
   The full-cycle tail-run pattern (re-dispatching a whole run for
   teardown+report) is retired.
7. **Stale-failure reconcile (#501)** — a `failed reason=auto-merge-blocked`
   entry stops being watched the instant it leaves `parked`, but an operator
   can manually clear the watcher's block and re-queue the same PR outside
   the engine entirely. `pollParkedPrs` also polls these stale-failed entries
   on the same cadence — no second poll pass, though each watched entry still
   costs its own `gh pr view`/`gh issue view` — for up to 7 days after the
   failure (`STALE_RECONCILE_WINDOW_MS`); past that an abandoned failure is
   left alone rather than polled forever. Once the PR shows `MERGED` with
   `mergedAt` set and the issue closed (the same three-part gate as AC1
   above), the entry flips `failed → shipped`, re-enters the normal
   teardown → report-dispatch path (items 5–6 above), and unblocks whatever
   dependents `blockTransitiveDependents` wedged on the original (now
   reversed) failure — `sched status` stops listing it under `failed`, and
   both the reconcile and the unblock are journaled as
   `stale-failure-reconciled`. A merged PR is accepted ahead of any failure
   check even while it still carries a stale `auto-merge-blocked` label
   (GitHub does not clear labels on merge) — checking the label first would
   fail, then immediately un-fail, a unit that never actually failed.

`sched status` shows parked PRs (zero slots, with the last poll's age), a
`pr` column and a `cleanup` column on the queue; every watcher decision lands
in `events.jsonl` (`pr-parked` — three paths, see 1, 1b and 1c above,
`merge-accepted`, `pr-watch-failed`,
`pr-watch-waiting`, `teardown-done`/`teardown-failed`, `report-dispatched`,
`report-failed`, `ground-truth-unreachable`, `stale-failure-reconciled`).

Since #610/#630/#632, `pr-watch-failed`, `pr-watch-waiting` and
`ground-truth-unreachable` are emitted **once per unbroken streak** of the condition, not
once per tick, re-announcing every `JOURNAL_DEDUP_REANNOUNCE_TICKS` (20) ticks. Each
entry carries `at` (the engine's decision clock), `since` (the streak's onset) and
`ticks_persisted` (ticks the streak has run, silent ones included). Read `since`, not the
tick count, for duration: 20 ticks is ~20 min on the per-reconcile sites
(`reconcile_interval_ms`, default 60 s) and ~50 min on the sites gated on the parked-PR
poll (`pr_poll_interval_ms`, default 150 s), and both are operator-tunable. A count of
these events is therefore a count of streaks and re-announcements, not of ticks.

## Development

```bash
cd packages/sched
npm run build    # tsc → dist/
npm test         # vitest — state machines, persistence, crash/restart, engine,
                 # and integration tests with real spawned fake agents (no LLM calls)
```

No network, no GitHub in unit tests — persistence tests run on temp directories; the
integration tests spawn fake-agent fixtures against a scratch git repo with stubbed
ground truth. The #468 integration tests run the full detached-ship tail
(park → watch → merge → REAL worktree removal → report) end-to-end, including a
sched restart mid-watch.
