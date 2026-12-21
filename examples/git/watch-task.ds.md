---
name: 'watch-task'
description: 'Keep an agent attached to a long-running task until a terminal state — every wait is an armed watch (blocking loop, harness monitor, or verified scheduled wakeup; a dispatched subagent may only block in the foreground), with stall detection and bounded recovery, so no time is lost to waits that nothing ever wakes'
metadata:
  dossier.dossier_schema_version: '1.0.0'
  dossier.title: 'Watch Task — Armed Watchdog on a Long-Running Task'
  dossier.version: '1.4.0'
  dossier.protocol_version: '"1.0"'
  dossier.status: 'Draft'
  dossier.last_updated: '2026-12-13'
  dossier.objective: 'Keep an agent attached to a long-running task until a terminal state — every wait is an armed watch (blocking loop, harness monitor, or verified scheduled wakeup; a dispatched subagent may only block in the foreground), with stall detection and bounded recovery, so no time is lost to waits that nothing ever wakes'
  dossier.category: '["development"]'
  dossier.tags: '["watchdog","supervision","polling","background-agents","orchestration","autonomous","stall-detection"]'
  dossier.risk_level: 'medium'
  dossier.risk_factors: '["network_access"]'
  dossier.requires_approval: 'false'
  dossier.destructive_operations: '["May trigger caller-defined recovery actions when a watched task stalls (re-tasking or redispatching a background agent, dispatching a tail run)"]'
  dossier.inputs: '{"optional":[{"default":"check output changed since last poll","description":"How to tell the task is alive even though not terminal — e.g. a new runstate milestone, a new pushed commit, a growing log file. Default: the check output changing between polls.","name":"progress_signal","type":"string"},{"default":120,"description":"Seconds between checks. Match how fast the state actually changes — coarse for CI/merge watchers (120-180s), finer only for fast-moving state.","name":"poll_interval","type":"number"},{"default":30,"description":"Minutes without any progress signal before the task is declared stalled and on_stall runs.","name":"stall_timeout","type":"number"},{"default":90,"description":"Minutes of total watch time before the task is declared failed regardless of apparent liveness (hung-but-chatty guard). Escalate per the caller''s hand-off protocol.","name":"deadline","type":"number"},{"default":"probe, then report to caller","description":"Recovery action when stalled: probe first (read the agent''s output / logs / trail), then one caller-defined recovery (nudge, re-task, or redispatch stronger). Default: probe and report to the caller.","name":"on_stall","type":"string"},{"default":2,"description":"Recovery attempts before declaring the task failed and running the failure action.","name":"max_recoveries","type":"number"}],"required":[{"description":"What is being watched — one line, e.g. ''full-cycle run for issue #42'' or ''parked PR #431 until merged''.","example":"parked PR #431 until merged","name":"task","type":"string"},{"description":"A read-only, idempotent command whose output classifies the task as success / failure / still-running, plus the classification rules. E.g. `gh pr view 431 --json state,mergedAt,mergeable` with: mergedAt non-null => success; CONFLICTING or closed-unmerged => failure; else running.","example":"gh pr view 431 --json state,mergedAt,mergeable","name":"check","type":"string"}]}'
  dossier.authors: '[{"name":"Yuval Dimnik"}]'
  dossier.checksum: '{"algorithm":"sha256","hash":"4ec34eb78ebdfaf68ac03a37b50e00c10be02ffbb77e4c9f0c226492ecb624a7"}'
  dossier.signature: '{"algorithm":"ed25519","covers":"spec-frontmatter+body","key_id":"imboard-ai","public_key":"m97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE=","signature":"XypVciDiEaI0LEjU0ZctztM+1p9sIPhBw+IvBcLoUK4sH4Ll9Yb5Mbrt4AQ7UL6qmXrkZZPXY1GdTRPUDBnlAw==","signed_at":"2026-12-13T15:20:04.494Z","signed_by":"Yuval Dimnik <yuval.dimnik@gmail.com>"}'
---

# Watch Task — Armed Watchdog on a Long-Running Task

## Objective

Keep the supervising agent attached to a long-running task — a background agent, a parked PR, a CI run, a pool warmup — until it reaches a terminal state. This dossier exists to kill one specific, recurring failure: **the unarmed wait**. An orchestrator dispatches work, says "waiting for X", ends its turn — and nothing is scheduled to wake it. The task finishes (or hangs) and nobody ever picks it up. Hours are lost to a wait that no clock was attached to.

## The Iron Rule

**A wait is legitimate only while it is armed.** At every moment between "task dispatched" and "task terminal", exactly one of these must be true:

1. You are **inside a blocking wait** — a wait tool call that holds your turn, or a bounded polling loop running as a single foreground command — that will return control to you when the condition resolves or the timeout fires.
2. The harness will **provably re-invoke you** when the task completes (e.g. background task completion notifications) — AND you have still armed a fallback timer for the hang case, because a hung task never emits a completion event.
3. A **scheduled wakeup exists and you verified it was accepted** (harness scheduler/loop primitive, cron, `at`) that will re-run this watch.

"I'll check on it later", a poll interval written in prose with nothing executing it, or ending the turn right after dispatch — none of these are armed. If none of 1–3 holds, you are not waiting; you have abandoned the task.

**A dispatched subagent can rely only on Iron Rule condition 1**, which in Claude Code means a foreground ladder-rung-3 command. A dispatched subagent is any agent started by another agent and resumed only by its parent's messages: a fleet or full-cycle run started through an Agent/Task tool, or a reviewer. In Claude Code, a subagent's background-task and Monitor completion notices are **queued, not delivered**: they reach it only when something else starts its next turn. Condition 2 therefore never holds for a subagent. Condition 3 holds only for a scheduled job that sends the subagent a message, not one that merely runs a command. On ai-dossier#1290, a green draft sat idle for 24 minutes this way, until the orchestrator happened to message the agent (#1291; details in the Learning Loop). The top-level session, which the harness does re-invoke on a notice, keeps every condition and the full ladder.

## Choose the Wait Mechanism

Work down this ladder; take the first rung the current harness supports. Combine rungs freely (notification for the happy path + timer for the hang path is the strongest pairing). **A dispatched subagent never uses rung 1.** It may use rung 2 only with a tool that truly holds its turn, and rung 4 only when the scheduled job messages the subagent (Iron Rule, above). Claude Code offers neither, so there a subagent uses **rung 3 only**. That covers every wait inside a full-cycle run: ship's CI waits, merge confirmation and deploy watch.

1. **Completion notification + fallback timer.** If the harness re-invokes you when a background task exits (Claude Code background agents/commands do), rely on it for completion — but a hang never exits, so ALSO arm a timer at `stall_timeout` via rung 2, 3, or 4. The notification alone is NOT an armed watch.
2. **Blocking monitor/wait tool.** If the harness has a wait-until-condition tool that holds your turn until the condition or a timeout, use it with `check` and `stall_timeout`. When it returns, run the loop body below and re-arm. A tool that returns at once and streams events later is rung 1, not this rung. Claude Code's `Monitor` is such a tool ("Keep working"), whoever calls it.
3. **Bounded blocking poll loop, one command.** Run the whole wait as a SINGLE foreground command that only returns on resolution or timeout:
   ```bash
   timeout <stall_timeout_secs> bash -c \
     'while :; do out=$(<check>); <classify: success => exit 0; failure => exit 2>; sleep <poll_interval>; done'
   # exit 0 = success, 2 = failure, 124 = timeout => run the stall path
   ```
   If the harness blocks sleeping/long-running foreground commands, chunk it (e.g. 5-minute bounded loops back-to-back, never ending the turn between chunks) or fall back to rung 2 or 4 (top-level session only). Claude Code limits, measured 2026-12-13:
   - A foreground call that outlives its tool `timeout` (600000 ms at most) is **moved to the background** rather than killed, which silently turns rung 3 into rung 1. Bound every chunk below the tool timeout yourself, e.g. `timeout 540 …` under a `600000` tool timeout.
   - A command that **starts** with a long `sleep` followed by other work is blocked ("Blocked: sleep 240 followed by: …"), and the message suggests Monitor. Keep pauses inside the loop, never in front of it.
   - `timeout 540 gh pr checks <pr> --watch --interval 30`, with the Bash tool timeout set to `600000`, is a ready-made chunk for CI. Treat its exit (0, 1, 8, or 124) as "run `check` now", never as the verdict: it can report a phantom success.
   - Between chunks, the next tool call is the next chunk. A text-only reply ends the turn.
4. **Scheduled wakeup.** For waits too long to hold a session open (multi-hour CI, external humans), schedule a wakeup that re-runs this watch — a harness loop/schedule primitive, or `cron`/`at` invoking the CLI. **Verify the schedule was actually created** (list it back) before ending the turn; an unverified schedule is an unarmed wait.

## Reference Implementation (use this — do not write an ad-hoc watcher)

Install once per host at `~/.local/state/claude-fleet/watch-agent.sh` (durable path — NEVER a session scratchpad, which hosts wipe), and **re-install it whenever the version in its header is older than this dossier's** (1.4.0 adds exit 7). It implements rung 1+3 for the most common case, a background agent driving an issue to a merged PR. In Claude Code's **top-level session** run it with `run_in_background: true`: its exit is the completion notification, and the stall timeout is built in, so one command satisfies the Iron Rule. A subagent must not do this, because the notice would be queued (Iron Rule). A subagent runs its own waits as rung 3 chunks.

```bash
#!/usr/bin/env bash
# watch-agent.sh v1.4.0 (imboard-ai/git/watch-task): re-install when the dossier's version is newer.
# watch-agent.sh REPO ISSUE BRANCH WORKTREE [STALL_MIN=30] [POLL_S=120] [DEADLINE_MIN=0] [IDLE_MIN=10]
# exit 0 MERGED | 3 CLOSED-unmerged | 2 STALL | 4 DEADLINE | 5 IDLE-after-gate | 6 BLIND (gh unusable)
#      7 GREEN-DRAFT (PR still a draft, every check finished green, nothing changed for IDLE_MIN). Read-only; safe to re-arm.
# Progress = union of: branch head, last issue comment, worktree *.log mtime, PR state,
#            and CPU time of live processes running inside the worktree (silent test phases).
REPO=$1 ISSUE=$2 BRANCH=$3 WT=$4 STALL=${5:-30} POLL=${6:-120} DEADLINE=${7:-0} IDLE=${8:-10}
# Fail loudly if GitHub calls do not work (e.g. logged-out gh on PATH): a blind watcher never sees MERGED.
gh api "repos/$REPO" --jq .full_name >/dev/null 2>&1 || { echo "BLIND: gh cannot read $REPO (auth/PATH: $(command -v gh))"; exit 6; }
start=$(date +%s); last_sig=""; last_change=$start; green_since=""; head=""
while :; do
  # A failed read keeps the previous head, so a transient error is not counted as progress. A 404 prints a body: discard it.
  h=$(gh api "repos/$REPO/git/ref/heads/$BRANCH" --jq '.object.sha[0:9]' 2>/dev/null) && head=$h
  # Newest comment's time, and whether it is a blocked milestone (a draft held on purpose must not raise GREEN-DRAFT).
  cmt=$(gh issue view "$ISSUE" -R "$REPO" --json comments --jq '.comments[-1] | "\(.createdAt) blocked=\(.body | test("status=blocked"))"' 2>/dev/null)
  newest=$(find "$WT" -maxdepth 1 -name '*.log' -printf '%T@ %p\n' 2>/dev/null | sort -n | tail -1)
  logm=${newest%%.*}; logf=${newest#* }
  pr=$(gh pr list -R "$REPO" --head "$BRANCH" --state all --json number,state,headRefOid,labels,isDraft \
       --jq '.[0]|"\(.number) \(.state) \(.headRefOid[0:9]) \([.labels[].name]|join(",")) \(if .isDraft then "draft" else "ready" end)"' 2>/dev/null)
  # Cumulative CPU seconds of processes whose command line runs in the worktree.
  read -r nproc cpu < <(ps -eo time=,args= 2>/dev/null | grep -F -- "$WT" | grep -v -e 'grep' -e 'watch-agent' |
    awk '{ n++; t=$1; d=0; if (index(t,"-")) { split(t,x,"-"); d=x[1]; t=x[2] }
           k=split(t,p,":"); s=(k==3)? p[1]*3600+p[2]*60+p[3] : p[1]*60+p[2]; c+=d*86400+s }
         END { print n+0, c+0 }')
  sig="$head|$cmt|$logm|$pr|cpu=$cpu"; now=$(date +%s)
  [ "$sig" != "$last_sig" ] && { last_sig=$sig; last_change=$now; }
  case "$pr" in *" MERGED "*) echo "MERGED: $pr"; exit 0;; *" CLOSED "*) echo "CLOSED: $pr"; exit 3;; esac
  quiet=$(( (now-last_change)/60 ))
  # Draft PR whose checks all finished green (>= 1 pass, none pending/failing): the agent should be marking it
  # ready now (ship Step 3b.5). Green AND quiet for IDLE minutes = it is idle beside a green PR (ai-dossier#1291).
  green=""
  case "$pr|$cmt" in *" OPEN "*" draft|"*"blocked=false")
    read -r cpend cfail cpass < <(gh pr checks "${pr%% *}" -R "$REPO" --json bucket --jq \
      '"\(map(select(.bucket=="pending"))|length) \(map(select(.bucket=="fail" or .bucket=="cancel"))|length) \(map(select(.bucket=="pass"))|length)"' 2>/dev/null)
    [[ "$cpend $cfail $cpass" =~ ^[0-9]+\ [0-9]+\ [0-9]+$ ]] && [ "$cpend" -eq 0 ] && [ "$cfail" -eq 0 ] && [ "$cpass" -ge 1 ] && green=1 ;;
  esac
  if [ -n "$green" ]; then green_since=${green_since:-$now}; else green_since=""; fi
  if [ -n "$green_since" ] && [ $(( (now-green_since)/60 )) -ge "$IDLE" ] && [ "$quiet" -ge "$IDLE" ]; then
    echo "GREEN-DRAFT ${quiet}m #$ISSUE pr=$pr"; exit 7; fi
  # Gate finished (its log ends with an exit= line), nothing running, nothing changed: the agent is idle NOW.
  if [ "$nproc" -eq 0 ] && [ -n "$logf" ] && [ -f "$logf" ] && tail -n 3 "$logf" | grep -q 'exit=' && [ "$quiet" -ge "$IDLE" ]; then
    echo "IDLE ${quiet}m after gate #$ISSUE log=$logf"; exit 5; fi
  [ "$quiet" -ge "$STALL" ] && { echo "STALL ${STALL}m #$ISSUE procs=$nproc sig=$sig $(date -u +%FT%TZ)"; exit 2; }
  [ "$DEADLINE" -gt 0 ] && [ $(( (now-start)/60 )) -ge "$DEADLINE" ] && { echo "DEADLINE #$ISSUE sig=$sig"; exit 4; }
  sleep "$POLL"
done
```

On every exit: MERGED → verify deploy, then the caller's success action. GREEN-DRAFT (7) → the run's PR has been green and untouched for `IDLE` minutes while still a draft, and its newest comment is not a `blocked` milestone. The agent is almost certainly idle on a background CI wait whose notice never reached it (#1291). Message it with fleet-cycle Phase 4 rule 4c's nudge (in short: "PR #<n> is a draft and CI on head <sha> looks green; re-run ship Step 3b.5 item 2's poll batch and continue from its `RESULT=`; wait in the foreground from here on"), then re-arm. Never mark the PR ready yourself: one read here is not ship's two confirmed reads, and the run still owes the verdict re-check and the policy-file hold. A failing observe-only check keeps this exit from firing, which errs toward silence; the STALL exit still covers that case.

## Orchestrator Duties While Watching Background Agents

1. **Relay everything that lands on you about an agent's work.** Reports from an agent's own sub-reviewers (conformance, security, docs…) *and the agent's own background-task / monitor notifications* (e.g. its ci-parity outcome) are often delivered to the orchestrator's queue, not to the agent that started them. Otherwise they are held on the agent until something else starts its next turn (#1291). The agent then idles "waiting on X" forever. Treat every such notification as a watch event: relay it to the owning agent at once, verbatim in substance — or, if the agent is gone, act on it yourself (the result is the next step of the task).
2. **An agent "idle" / "waiting for X" notification is a probe trigger, not rest.** Check whether X can actually reach it; if X arrives at you, see duty 1.
3. **Keep durable state outside the session.** The plan, cycle state, and the watcher script live in a durable path (e.g. `~/.local/state/claude-fleet/`), not the scratchpad.
4. **Never end a turn with an in-flight agent and no live watcher** — check the background task list before ending the turn.
5. **After a context compaction, the summary is not state.** A compaction can swallow queued notifications and freeze stale facts ("ci-parity still running") into the summary. The first action after any compaction/resume is to run `check` for every in-flight task and re-arm its watcher — never end the post-compaction turn without both.
6. **Tell agents not to end their turn on a background wait.** Dispatch prompts must say: run gates and CI waits in the foreground, as bounded calls under the tool timeout that are re-run until done (e.g. `timeout 540 gh pr checks <pr> --watch` with the Bash tool timeout set to `600000`, in a loop); never use Monitor or `run_in_background` for a wait; never end a turn waiting on a background task. An agent that ends its turn on "waiting on X" depends on a notification that is either routed elsewhere or queued until something else wakes it (#1291).
7. **Own the tail when an agent hands back before the merge.** Long full cycles often run out of turn budget while CI is still running and hand back with "PR open, not merged". The orchestrator takes over at once: (a) stop the agent so two drivers never push the same branch; (b) if the PR is a draft, run ship Step 3b.5 items 2–6 yourself before `gh pr ready`: CI green on two batch reads, the Step 3a.5 re-check if the head moved, and the policy-file hold. Never mark a policy-file PR ready. Draft-skipping checks such as a security reviewer only start once it is ready. Alternatively, redispatch a run that resumes at `ship-wait`. (c) arm a blocking CI watch (`timeout <s> gh pr checks <n> --watch`: in the background only from the top-level session; a subagent runs it as foreground rung-3 chunks) — the agent's own CI monitor died with it; (d) on red, read the failing job log, fix on the same branch, re-arm; (e) merge with `--match-head-commit`, verify the merge, close the issue if the PR did not, remove the worktree. Dispatch prompts should ask the agent to put "handed back before merge" + PR URL + head SHA on the first line of its report.
8. **Recover a hand-back that never arrived.** If an agent (or its sub-reviewer) finished but its report did not reach you, its transcript is still on disk: `/tmp/claude-<uid>/<project>/<session>/tasks/<agentId>.output` (a symlink to the subagent JSONL). Do not read it whole — extract only the last long assistant text, e.g. `tail -n 50 <file> | jq -r 'select(.type=="assistant") | .message.content[]? | select(.type=="text") | .text' | tail -c 6000`.

## The Watch Loop

Each time the watch wakes (poll tick, monitor return, notification, scheduled wakeup):

1. Run `check` and classify: **success**, **failure**, or **running**.
2. **Success** → perform the caller's success action (e.g. dispatch the tail run, advance the wave), report, and end the watch.
3. **Failure** → perform the caller's failure action (e.g. mark failed, block dependents, hand off), report, and end the watch.
4. **Running, with a fresh `progress_signal`** → reset the stall clock, re-arm (ladder above), continue.
5. **Running, no progress for ≥ `stall_timeout`** → the task is **stalled**:
   a. **Probe** — read what the task actually did last: agent output, runstate trail, pushed commits, logs. Distinguish "slow but alive" (reset clock, widen `poll_interval`, continue) from "wedged".
   b. **Recover** — if wedged, run `on_stall` (nudge the agent, re-task it, or redispatch per the caller's escalation ladder). Count it. Reset the stall clock and re-arm.
   c. **Cap** — after `max_recoveries` recoveries, stop recovering: declare the task **failed**, run the failure action, and escalate per the caller's hand-off protocol with everything the probes found.
6. **`deadline` exceeded** → treat as failed regardless of liveness signals; escalate as in 5c. A task that is "making progress" for 90 minutes on a 10-minute job is a hang with a heartbeat.

**Never trust the task's own "done" signal as the terminal state.** An agent exiting, going idle, or saying "done" is a reason to run `check` NOW — it is not itself success. Only the caller-defined check classifies (fleet rule: verify `mergedAt` non-null yourself, never believe the agent).

## Ending the Watch

The watch ends in exactly one of three states, and always reports which: **success** (check confirmed), **failure** (check confirmed, or recovery cap / deadline hit — with the last probe's findings), or **handed off** (a scheduled wakeup now owns the watch — named explicitly, with proof it exists). Ending any other way — silence, "still waiting" with nothing armed — is the bug this dossier exists to prevent.

## Pitfalls

| Pitfall | Rule |
|---|---|
| The unarmed wait — "monitoring" written in prose, nothing executing it | The Iron Rule. If no blocking call, notification+timer, or verified schedule is live, you are not monitoring anything. |
| Trusting agent exit / idle / "done" as success | It only triggers a check. The check output is the sole classifier. |
| Completion notification treated as sufficient | It covers completion, not hangs. Always pair with a timer. |
| Scheduled wakeup assumed created | Verify by listing it back before ending the turn. |
| Poll interval mismatched to the state's rate of change | ~8-min CI deserves one ~2-3 min cadence, not 10s hammering (API rate limits) — and not 30 min (lost time on a 2-min state change). |
| Stall clock measured from dispatch instead of last progress | A long healthy task would false-trip; a task that died right after a burst would trip late. Clock from the last `progress_signal`. |
| Check command with side effects | The check runs dozens of times; it must be read-only and idempotent. Recovery actions are separate and counted. |
| Recovering forever | `max_recoveries`, then fail + escalate. A watchdog that endlessly re-kicks a wedged task is its own kind of lost time. |
| Progress signal from ONE source (e.g. issue comments only) | Blind to long gates: agents post no milestone during a 60-min test run, so the watcher false-trips or (worse) exits and is not re-armed. Use the union: branch head, issue comments, worktree log mtimes, PR state. |
| Watcher exit treated as the end of watching | Every exit is either terminal (report) or a probe+re-arm. Nothing else. |
| Sub-reviewer report lands on the orchestrator; the agent waits forever | Relay it (Orchestrator Duty 1). |
| Plan/watcher kept in a session scratchpad | Hosts wipe it; keep them in a durable path. |
| Agent's own background-task notification routed to the orchestrator | The agent ends its turn "waiting on ci-parity"; the outcome lands in the orchestrator's queue. Relay it or act on it (Duty 1); dispatch agents to wait blocking (Duty 6). |
| A dispatched agent arms a Monitor / background wait, says "waiting for CI", and goes idle; its PR sits as a green draft until someone messages it | Subagent notifications are queued, not delivered, until its next turn (#1291). The agent must wait with rung 3 only (Iron Rule). The orchestrator catches it with the GREEN-DRAFT exit (7) or fleet-cycle rule 4c and nudges it with the facts. |
| A foreground wait "moved to the background" after 10 minutes | The harness backgrounds a call that outlives its tool timeout. Bound each chunk below it (`timeout 540` under `600000`) and re-run. |
| Orchestrator compaction with an agent in flight | Queued notifications can be dropped and the summary keeps stale state. Re-check and re-arm first thing after the compaction (Duty 5). |
| The same stall class recurs and only gets a nudge | Second occurrence ⇒ add a rule here (Learning Loop). |
| Silent test phase read as a stall | Full test gates (e.g. ci-parity) can print nothing for ~1h. Count CPU time of processes running in the worktree as progress (reference script does), and size `stall_timeout` above the longest silent phase. |
| Long `stall_timeout` makes a finished-and-idle agent slow to catch | Separate the two: a short IDLE check (gate log ended with `exit=`, no live worktree processes, nothing changed for ~10 min) alongside the long STALL. |
| Agent hands back mid-CI and nobody owns the merge | Duty 7: stop the agent, un-draft, arm a CI watch, fix, merge, tear down. |
| Watcher's `gh` is unauthenticated (rotated creds, different PATH in the orchestrator's shell) | Every GitHub signal comes back empty, so the watcher never sees MERGED and false-STALLs. The reference script checks `gh` can read the repo at start and exits 6 BLIND. Launch watchers with the same PATH and credentials the agents use. |
| Babysitting an owned wait | If a server-side watcher owns the merge, watch the terminal condition (mergedAt) at a coarse interval — do not re-implement its job by polling CI checks. |

## Validation

- [ ] At no point between dispatch and terminal state was the watch unarmed (an Iron Rule condition held continuously; for a dispatched subagent, only condition 1)
- [ ] Check command read-only and idempotent; classification rules stated before the watch began
- [ ] Completion notifications, where used, were paired with a fallback timer, and were used only by a top-level session (a dispatched subagent waited only in the foreground, rung 3, each chunk under the tool timeout)
- [ ] Scheduled wakeups, where used, were verified to exist before the turn ended
- [ ] Stall clock ran on progress signals, not on elapsed-since-dispatch
- [ ] Stalls probed before recovering; recoveries counted and capped at `max_recoveries`
- [ ] `deadline` enforced even on an apparently-live task
- [ ] Every watcher exit was followed by a terminal report or a probe + re-arm
- [ ] Every sub-agent hand-back about the task was relayed to the owning agent
- [ ] Watch ended in an explicit reported state: success, failure, or handed-off-with-proof

## Learning Loop

This dossier is improved after every watch failure. When a stall costs time: write the RCA, add or sharpen a Pitfall/Duty above, bump the minor version, re-publish, and append a row here.

| Date | Incident | Rule added |
|---|---|---|
| 2026-12-08 | fc-5476 full-cycle agent idled ~9h on a lost background-command notice | (nudged only — no rule; recurred next night) |
| 2026-12-09 | fc-5479 idled 5.5h (01:43→07:20Z) after ci-parity failed 1 suite; orchestrator's comment-only watcher had exited unre-armed; plan file lost with the wiped scratchpad; conformance hand-back routed to orchestrator | v1.1.0: reference `watch-agent.sh` (multi-signal), Orchestrator Duties 1–4, 5 pitfalls, this loop |
| 2026-12-10 | fc-5523: ci-parity passed 17:38Z, but the outcome notification was queued to the orchestrator, not the agent (which had ended its turn "waiting on ci-parity"); orchestrator compacted 18:25Z, summary said "still running", post-compaction turn ended with no watcher (Duty 4 broken). PR opened 07:27Z next day — ~14h lost | v1.2.0: Duty 1 widened to background-task notifications; Duties 5 (post-compaction re-check) and 6 (agents wait blocking); 2 pitfalls |
| 2026-12-09/10 | Watcher false STALL twice during ci-parity's silent ~1h test phase (fc-5479, fc-5516); fc-5487 idled 11 min after its gate ended, caught only by a manual check because STALL had been raised to 60 | v1.3.0: CPU-time-of-worktree-processes progress signal; IDLE-after-gate exit (5) |
| 2026-12-09/11 | fc-5516 and fc-5543 both handed back with PR open and CI running (turn budget); each agent's CI monitor died with it; fc-5543's PR was a draft so the security reviewer never ran. A sub-reviewer hand-back was also lost and recovered from its transcript | v1.3.0: Duty 7 (own the tail), Duty 8 (recover a lost hand-back), pitfall rows |
| 2026-12-11 | GitHub auth on the box moved to an App wrapper on a new PATH; the orchestrator's shell predated it, so its 4 watchers called a logged-out `gh`, got empty PR/comment signals and never saw merges (fc-5543 false STALL 2h after its PR merged) | v1.3.1: startup `gh` check, exit 6 BLIND; pitfall row |
| 2026-12-13 | fc-5551 (imboard-monorepo#5564) and fc-ad1289 (ai-dossier#1290) each armed a background CI wait during ship's ready gate and ended the turn "waiting for the result". fc-ad1289's Monitor ended green at 13:28:57Z, and its notice was queued until the orchestrator's message at 13:52:48Z. The two PRs sat as green drafts for about 40 and 24 minutes. Earlier in the same run, a 600 s foreground call was auto-backgrounded and a leading `sleep 240` was blocked, which pushed the agent to Monitor | v1.4.0: the Iron Rule's subagent carve-out (rung 3 only), the Claude Code foreground limits under rung 3, GREEN-DRAFT exit (7), a sharper Duty 6, two pitfall rows; the watcher reads the branch head through `gh api` (no hard-coded URL, so the dossier lints clean) (#1291) |

## Relationship to Other Dossiers

- **Used by**: `imboard-ai/git/fleet-cycle` (supervising dispatched runs and parked PRs), `imboard-ai/git/full-cycle-issue` (confirming the watcher's merge, Phase 5).
- **Generic by design**: nothing here is git-specific — any long-running task with a read-only check fits (deploys, CI, pool warmup, external queues).
