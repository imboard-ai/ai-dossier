---
name: 'fleet-cycle'
description: 'Take a SET of GitHub issues to merged PRs by building a dependency-aware wave plan, dispatching full-cycle-issue runs across background agents (detached where the repo can merge a parked PR, attached otherwise), and supervising every PR through merge — serial, parallel, or mixed'
metadata:
  dossier.dossier_schema_version: '1.0.0'
  dossier.title: 'Fleet Cycle — Orchestrate Multiple Issues'
  dossier.version: '1.15.0'
  dossier.protocol_version: '"1.0"'
  dossier.status: 'Draft'
  dossier.last_updated: '2026-12-14'
  dossier.objective: 'Take a SET of GitHub issues to merged PRs by building a dependency-aware wave plan, dispatching full-cycle-issue runs across background agents (detached where the repo can merge a parked PR, attached otherwise), and supervising every PR through merge — serial, parallel, or mixed'
  dossier.category: '["development"]'
  dossier.tags: '["github","issues","workflow","autonomous","orchestration","batch","parallel","fleet","full-cycle","dependencies"]'
  dossier.risk_level: 'high'
  dossier.risk_factors: '["modifies_files","network_access","executes_external_code"]'
  dossier.requires_approval: 'false'
  dossier.destructive_operations: '["Dispatches multiple full-cycle-issue runs, each of which creates branches, worktrees, PRs, and merges code","Spawns background agents that operate autonomously","Merges multiple pull requests"]'
  dossier.inputs: '{"optional":[{"default":3,"description":"Maximum number of full-cycle runs dispatched concurrently within a wave. Bounded by worktree-pool capacity.","name":"max_parallel","type":"number"},{"default":"auto","description":"Override the computed plan. ''auto'' = dependency-aware waves (default). ''serial'' = one issue at a time in number order. ''parallel'' = ignore dependencies, run all at once (unsafe; use only for known-independent issues).","name":"mode","type":"string"},{"default":"imboard-ai/git/warm-worktree","description":"Warm-worktree dossier passed through to each full-cycle-issue run.","name":"warmup_dossier","type":"string"},{"description":"Read-only production data access method passed through to each full-cycle-issue run (and on to plan-issue''s reachability check). No default: passed only when set; when unset it is omitted and plan-issue applies its own generic default. Use exactly `none` to skip plan-issue''s production query for a project that deliberately grants no production access.","name":"prod_data_access","type":"string"},{"default":"auto","description":"Default target branch for issues that do not declare their own. Passed through to each full-cycle-issue run.","name":"base_branch","type":"string"},{"default":"auto","description":"Model tier for dispatched full-cycle generation phases: cheap | mid | strong | auto. auto = per-issue by risk signals (labels, title, touched areas): docs/chore→cheap, standard→mid, security/payments/migrations/auth/schema→strong.","name":"dispatch_model_tier","type":"string"}],"required":[{"description":"The issue set to process. Explicit list (''1,2,3''), range (''1..9''), or mixed (''1,2,5..8'').","example":"1..9","name":"issues","type":"string"}]}'
  dossier.outputs: '{"files":[{"description":"Gzipped dependency DAG and wave plan, written before dispatch, kept per-project outside the working tree (most recent 20 retained)","format":"markdown+gzip","path":"~/.dossier/logs/fleet-cycle/{project}/FLEET-PLAN-{timestamp}.md.gz"}]}'
  dossier.authors: '[{"name":"Yuval Dimnik"}]'
  dossier.checksum: '{"algorithm":"sha256","hash":"e1278bc2ea456e89d4eb8ef9a5cb970b92b9437bab938fcc99c77a2c95555dca"}'
  dossier.signature: '{"algorithm":"ed25519","covers":"spec-frontmatter+body","key_id":"imboard-ai","public_key":"m97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE=","signature":"jtLkrD09q/vqkdzjoeoz7GMbReuWYbHS7jgFDj0lm7bCWUVAvzor2rtkQm6pnu8jSljN+bZHyQvFz3UtrrMbBw==","signed_at":"2026-12-14T12:22:52.359Z","signed_by":"Yuval Dimnik <yuval.dimnik@gmail.com>"}'
---

# Fleet Cycle — Orchestrate Multiple Issues

## Objective

Take a **set** of GitHub issues to merged PRs. The orchestration layer **above** `full-cycle-issue`: it does not re-implement the cycle. Each issue is still handled end-to-end by `imboard-ai/git/full-cycle-issue` (gate → setup → plan → implement → review → ship → report); fleet-cycle owns only what a single run cannot — **set resolution, dependency analysis, scheduling, dispatch, supervision, and aggregate reporting** — dispatching one run per issue across background agents, parallel where independent and ordered where dependent.

## Guiding Principle

**Plan, then auto-run.** Resolve the set, build the wave plan, write it to a file, present it — then dispatch automatically without waiting for approval, mirroring full-cycle's no-checkpoint philosophy. The user interrupts only if they disagree with the plan.

Pause to ask only when:
- An issue number is invalid, closed, or does not exist
- A genuine dependency cycle is detected (A needs B and B needs A) that cannot be ordered
- The whole set collides on the same files such that no parallelism is safe AND the serial chain is very long (surface it; let the user decide whether to proceed serially or narrow the set)

Do NOT ask about: wave composition, branch order, concurrency level, or any mechanical scheduling decision.

## Prerequisites

- [ ] `full-cycle-issue` and its sub-dossiers, and `imboard-ai/git/watch-task`, are available in the registry
- [ ] GitHub CLI (`gh`) installed and authenticated; push access to the repo
- [ ] A worktree pool is configured (recommended) so parallel runs get instant worktrees rather than cold-starting and contending
- [ ] The environment can spawn background agents (the orchestrator dispatches one per concurrent issue)

## Phase 1: Resolve the Issue Set

1. Parse `issues` into a concrete list of integers — explicit list `1,2,3` → `[1,2,3]`; range `1..9` → `[1..9]`; mixed `1,2,5..8` → `[1,2,5,6,7,8]`. De-duplicate and sort ascending.
2. For each issue, fetch title, body, labels, linked issues, and state (`gh issue view`).
3. Drop any issue that is closed or non-existent — report it as skipped with the reason. Do not silently omit.

## Phase 2: Build the Dependency Graph

For every pair of issues, determine whether one must merge **before** the other, using explicit signals and judgment. **Serialize on real semantic overlap, not on shared registries.** A false parallel on *additive* overlap costs one rebase; a false serial costs a full cycle of wall-clock per issue and lets one stopped issue block every later one. When two issues genuinely change the same symbols and you are unsure whether they conflict, add the edge — but every inferred edge must cite its evidence (below).

**Explicit dependency signals (authoritative):**
- "depends on #X", "blocked by #X", "after #X" in the issue body or comments
- GitHub issue links / tracked-by / parent-child (epic → sub-issue)
- A declared `base_branch` that points at another issue's branch or epic

**Inferred dependency signals (judgment):**
- **Semantic-overlap collision** — two issues that will change the *same symbols*: the same function, type, schema, migration, config value, or a module both restructure. **Colliding issues are serialized**, not stacked: the later one waits for the earlier to merge and branches from the updated base. Order them by issue number unless the content implies a natural order.
- **Additive-only shared files are NOT a collision.** Barrel/index export lists, README or docs sections, changelog or `agent-traps` rows, and other append-only registries resolve with a rebase. Two issues that both *append* to such a file stay in the same wave. Sharing a package, directory or module name alone is not evidence of overlap.
- **Every inferred edge must cite evidence** in the plan file: the concrete file + symbol both issues will change, or the explicit dependency text. An inferred edge with no cited symbol is dropped.
- **Logical/data ordering** — issue B builds on a capability, schema, or API that issue A introduces.
- **Shared migration or config surface** — two issues that both *change* migrations, lockfile dependency versions, or the same global config values will conflict on merge even if "different features"; serialize them.

Output an internal DAG: nodes = issues, edges = "must merge before". Detect cycles; if a true cycle exists, surface it and ask.

**Serial-plan sanity check.** If a set of more than 3 issues produces a fully serial plan (one issue per wave), re-examine every edge before dispatch: drop any edge whose only evidence is an additive shared file or a shared package/directory, and record each surviving edge's cited evidence in the plan file. A fully serial plan is legitimate only when every edge survives this check or the user asked for `mode=serial`.

## Phase 3: Compute the Wave Plan

Topologically partition the DAG into **waves**:
- **Wave N** contains every issue whose dependencies have all completed in waves `< N`.
- Within a wave, issues are mutually independent → safe to run in parallel.
- Across waves, execution is gated: wave `N+1` does not start until wave `N` has resolved.

Apply `mode`: `auto` (default — including when invoked as "fleet x,y,z" or "full cycle issues x,y,z" without the word "serial") = the wave plan as computed; `serial` = one issue per wave, ascending number order; `parallel` = a single wave with all issues (only when the user asserts independence). Respect `max_parallel`: if a wave has more issues than the cap, dispatch in batches within the wave, refilling as runs finish.

**Write the wave plan to `~/.dossier/logs/fleet-cycle/{project}/FLEET-PLAN-{timestamp}.md`** capturing: the resolved set, the dependency edges with their justification (explicit vs inferred), the wave breakdown, the concurrency cap, the chosen `ship_mode` with its evidence (Phase 3.25), and the failure policy.
- `{project}` = repo slug `<owner>-<repo>` from `gh repo view --json owner,name -q '.owner.login + "-" + .name'`; if that fails (no remote / no `gh`), fall back to the basename of `git rev-parse --show-toplevel`.
- `{timestamp}` = UTC `YYYYMMDD-HHMMSS`.
- `mkdir -p` the target directory, write the file, then `gzip -f` it in place so the artifact on disk is `FLEET-PLAN-{timestamp}.md.gz`.
- **Retention**: after writing, list `FLEET-PLAN-*.md.gz` in that project's log directory by mtime and delete all but the 20 most recent.
- Present a concise version of the plan in the conversation — the file is for audit/history, not re-read during this run.

## Phase 3.25: Choose the Ship Mode — can this repo merge a parked PR?

Detached ship parks each PR on the `auto-merge` label and exits; something ELSE must merge it. Assert that something exists before dispatching anything (ai-dossier#860: the 2026-09-25 ai-dossier fleet dispatched every run detached into a repo with no watcher and no native auto-merge — `autoMergeRequest=null` on every PR — so nothing would ever have merged them, and nothing said so):

```bash
BASE=<the fleet's base_branch>
git fetch origin "$BASE" --quiet
WATCHER=$(git grep -l -e 'auto-merge' "origin/$BASE" -- '.github/workflows/*.yml' '.github/workflows/*.yaml' 2>/dev/null | head -1)
NATIVE=$(gh api repos/{owner}/{repo} --jq '.allow_auto_merge')
echo "watcher=${WATCHER:-none} native_auto_merge=${NATIVE:-unknown}"
```

- **A watcher workflow that acts on the `auto-merge` label** (open `$WATCHER` and confirm it merges labeled PRs — a text match is not proof) → `ship_mode=detached`, the fleet default.
- **No watcher, but `NATIVE=true`** → `ship_mode=detached` is viable ONLY because each run's ship step requests native auto-merge (`gh pr merge --auto`) after its review round AND reads `autoMergeRequest` back as non-null (a label is not proof — ai-dossier#874: #869/#871 had the label and `autoMergeRequest=null`); a run that cannot confirm it falls back to attached and merges the PR itself. Say so in the plan.
- **Neither** → `ship_mode=attached` for every dispatch: each agent drives its own PR through CI, review-gated merge, deploy-confirm and teardown, and there are no tail runs. State it in the plan: `ship_mode=attached — <repo> has no auto-merge watcher and native auto-merge is disabled; parked PRs would never merge`.

Record the chosen `ship_mode` and the evidence (watcher path, `allow_auto_merge`) in the FLEET-PLAN file. **Every ship mode merges only after the full review round** (review-issue `phase=review status=done`, then ship's verdict-freshness gate): detached does not skip review, and neither does a native auto-merge request — an agent that ran `gh pr merge --auto` before its review round was permission-blocked as "Merge Without Review" (#795 / PR #837). A run that reaches ship without a completed review round has failed; never merge or park it by hand.

## Phase 3.5: Prewarm the Pool

> Pool CLI invocation: always `npx -y @ai-dossier/worktree-pool@^0.7.2 <cmd>`. The bare `npx worktree-pool` only resolves where the package is installed locally (it 404s elsewhere), and versions before 0.5.1 have a data-loss bug in `gc`, and `claim` before 0.7.2 hands out a warm entry whose directory was deleted outside the pool, failing as `spawnSync git ENOENT`. Never pin an older version — and bump this range deliberately: a caret range on 0.x never leaves its minor (`^0.5.1` stays on 0.5.x).

**Reclaim leaked slots first.** Before computing `N` for the first wave, run `ai-dossier run imboard-ai/git/worktree-hygiene` once from the orchestrator, in the foreground. It returns slots whose issues are closed and merged, and it is cheap: it skips itself when it succeeded within the last hour, and waits for a concurrent run instead of racing. Exit 1 or 3 is a warning; never block the fleet on it. Use the post-hygiene `status` for capacity.

Before dispatching each wave, from the **orchestrator** — not the agents (replenish is serial by construction, so one orchestrator prewarm is strictly cheaper than N agents cold-starting behind the pool lock):

```bash
# N = the smaller of this wave's size and max_parallel
N=$(( wave_size < max_parallel ? wave_size : max_parallel ))
npx -y @ai-dossier/worktree-pool@^0.7.2 replenish --count "$N"
```

Then wait until `npx -y @ai-dossier/worktree-pool@^0.7.2 status` shows Warm >= N — as an **armed watch** (one bounded blocking loop, poll every 10s, max 10 min; see Phase 4 rule 0), never an unarmed "check later". If the pool is not configured, say so once and continue — agents fall back to cold worktrees.

## Phase 4: Dispatch and Supervise

For each wave, in order:

0. **Every wait in this phase is an armed watch — run it per `imboard-ai/git/watch-task`.** This is the fleet's known lost-time failure: the orchestrator dispatches, says "waiting", ends its turn — and nothing ever wakes it, so finished runs sit un-tailed and hung runs are never noticed. Between dispatch and wave resolution the orchestrator must always be inside a blocking poll loop, a harness monitor/wait call, or covered by a verified scheduled wakeup — completion notifications alone don't cover hangs, so pair them with a timer. Per watch-task: check commands are the runstate trail + `gh pr view` (read-only); the progress signal is a new milestone or newly pushed commit; the stall timeout is 30 min feeding rule 4b's escalation ladder (its cap = watch-task's `max_recoveries`); watchdog work runs on the cheap tier (rule 1b).

1. Dispatch one **background agent per issue** in the wave (up to `max_parallel` concurrently). Each agent's task is exactly: run `full cycle issue <N>` — i.e. `ai-dossier run imboard-ai/git/full-cycle-issue --pull` for that issue, passing through `warmup_dossier`, the issue's resolved `base_branch`, **the `ship_mode` chosen in Phase 3.25** (`detached` only where a merge mechanism exists), and `prod_data_access` only if this fleet run received one. The dispatch prompt must also say, in these words or stronger: "Every in-run wait (ship's CI waits, merge confirmation, deploy) runs in the foreground, as bounded calls under the tool timeout that you re-run until done (e.g. `timeout 540 gh pr checks <pr> --watch` with the Bash tool timeout set to 600000; ship-issue **In-run waits**). Never use Monitor or `run_in_background` for a wait, and never end a turn waiting on a background task: its completion notice will not wake you" (watch-task Duty 6, #1291). It must also state the agent's name and say: "Your agent name is `<name>`. Any subagent you spawn (reviewers included) must write its report to a file and `SendMessage` it to you by that name, as well as hand back. Take the first copy that arrives, and never end a turn waiting for a review" (full-cycle-issue Phase 4 item 5, ai-dossier#1296).
1b. Dispatch each issue's full-cycle run at its tier per `dispatch_model_tier` (auto = judge per issue from its labels/title/likely paths, using the same risk signals as review tiering). The fleet's OWN work splits by role: dependency analysis and wave planning are judgment — do them at the strongest tier (i.e. the orchestrator itself); supervision, PR polling and tail dispatches are mechanical — tails and any watchdog run cheap.
2. **Detached ship is the fleet default — where the repo can merge a parked PR.** A dispatched run ends as soon as its PR is ready and parked on auto-merge (full-cycle Phase 5 item 2b): no merge wait, no merge, no teardown, no report. Since imboard-ai/imboard-monorepo#5499 the run opens the PR as a draft and waits in-run for CI before ship Step 3b.5 marks it ready and parks it, so a run lives ~one CI cycle longer than before; its `awaiting-merge` milestone carries `ship_mode=attached ready=pending` during that wait, which keeps it **running**, not parked. The agent exits there and the orchestrator owns everything after the park. After each park, assert the PR has a merge mechanism — a confirmed watcher, or `gh pr view <pr> --json autoMergeRequest` non-null — and if it has neither, fail loudly: mark the issue **failed** with `reason=no-merge-mechanism` (ship posts it too) and redispatch it attached rather than counting it parked. Under `ship_mode=attached` (Phase 3.25 found no mechanism) each agent runs through merge, deploy-confirm and teardown itself: there is no parked state and no tail run, and rule 5's polling reduces to confirming the merge (rule 8) when the agent reports done.
3. A **dependent** issue must branch from the **updated** base — the merged result, not a stale snapshot. Its dependency must be fully merged before it is dispatched; this is why dependents live in a later wave.
4. Supervise the wave: track every issue in exactly one state — **running** (agent working), **parked** (last milestone is `phase=ship status=awaiting-merge` WITHOUT `ship_mode=attached`; PR open with a confirmed merge mechanism, agent exited — a milestone carrying `ship_mode=attached` means the run is still driving the merge itself and is **running**; read `ship_mode=`/`merge_mechanism=`/`ship_evidence=` on it to know whether GitHub or the run merges), **merged** (PR merged AND its tail run finished), **failed**, or **blocked**.
4b. **Escalation ladder.** If a dispatched run stalls (no new milestone AND no new pushed commit for 30+ minutes) or completes a phase without its milestone, redispatch the same issue one tier stronger — the resume protocol carries the work forward. Two escalations per issue, then mark it failed and block dependents.
4c. **Idle-on-green is a stall: nudge before you escalate (#1291).** A run is idle on green when ALL of these hold:
   - its PR is open;
   - either the PR is a draft and the run's last milestone is `phase=ship status=awaiting-merge ready=pending`, or the PR is non-draft and that milestone carries `ship_mode=attached merge_mechanism=none` (the self-merge path) with no merge yet;
   - every check has finished, with at least one `pass` and none `fail`/`cancel` (`gh pr checks <pr> --json bucket`);
   - for more than **10 minutes** there has been no new milestone and no new pushed commit.

   Why 10 minutes: once CI is green, ship needs only two batch reads (well under 5 minutes) to mark the draft ready or merge, so 10 quiet minutes means nobody is acting. An attached run whose merge a watcher or native auto-merge owns (`merge_mechanism=watcher|native`) is NOT idle on green: it is in its merge-confirmation wait for up to about 25 minutes, and rule 4b covers it after that.

   In that state the run owes the next action, and it is almost certainly idle on a background CI wait whose notice never reached it. Ship forbids that wait, but agents still do it. Do not wait for rule 4b's 30 minutes. **Nudge** the agent now (SendMessage, or the harness's equivalent) with the facts and a step that keeps ship's own gate in charge: "PR #<n> is <a draft | ready>, and CI on head <short sha> looks green (<k> pass, 0 pending, 0 failing). Re-run ship <Step 3b.5 item 2 | Step 4>'s poll batch now, and continue from its `RESULT=`. Wait in the foreground from here on." Never tell it to skip to marking ready or merging: one supervisor read is not ship's two confirmed reads, and it never checks `mergeable`. watch-task's reference watcher reports the draft case as exit 7 `GREEN-DRAFT`. A nudge is not an escalation and does not count toward 4b's cap. If the next 10-minute window still shows no new milestone, push or merge, treat it as a rule 4b stall: redispatch one tier stronger, and the resume protocol re-enters at `ship-wait`, whose ready gate runs first. **Never mark the PR ready or merge it yourself to unstick it.** The run still owes Step 3b.5's verdict re-check and policy-file hold, and a policy-file PR is the owner's call. A failing observe-only check (a context ship's batches ignore) suppresses the nudge, which errs toward silence; rule 4b's 30-minute stall still covers that run.
4d. **Idle on review is a stall too: relay, then nudge (ai-dossier#1296).** A dispatched agent's own reviewer can hand its report to YOU instead of the agent. Its first hand-back fails with "spawner no longer running", and the hand-back it resends reaches the top-level session. Meanwhile the agent sits idle "waiting for review". This happened three times on 2026-12-13/14 (imboard-monorepo#5544, #5573, #5582).
   - **A hand-back or report you did not ask for comes from a dispatched agent's reviewer.** Find the owner in the reviewer's `~/.claude/projects/<slug>/<session>/subagents/agent-<agentId>.meta.json`: its `parentAgentId` with the leading `a` and the trailing `-<16 hex>` removed is the agent's name (`afc-5582-f39dafaac907fab7` is `fc-5582`). If `parentAgentId` is a bare hex id, it is a nested, unnamed subagent: follow that agent's own `.meta.json` upward until you reach a named id. If you reach none, the reviewer belongs to you. Relay the full report to the owner at once by `SendMessage`, not a summary: "This is your review result from <agentId>. If you already received and applied it, ignore this. Otherwise apply it and continue; do not wait for the reviewer."
   - **Nudge on an idle review.** A run is idle on review when ALL of these hold:
     - its last milestone is `phase=implement status=done` or `phase=review status=partial`;
     - there has been no new milestone or pushed commit for more than **10 minutes**;
     - every reviewer whose `parentAgentId` maps to the run has `"finished": true` in its `.meta.json`, so a long review (Agent 8 drives a browser) whose fast agents finished first is not flagged mid-batch;
     - the run itself is idle: the last entry of its transcript is an assistant turn with no pending tool call.

     Read each finished reviewer's report from its transcript (review-issue Step 3 `jq` recipe) and send them to the agent with the same relay text. If a reviewer left no report on disk, tell the agent to review that dimension itself and record `review_substituted=handback-lost`.
   - A relay or nudge is not an escalation and does not count toward rule 4b's cap. If the next 10 minutes still bring no new milestone or push, rule 4b applies.
5. **Poll the parked PRs** every 2–3 minutes, as an armed watch (rule 0):
   ```bash
   gh pr view <pr> --json state,mergedAt,mergeable,isDraft
   ```
   - **Merged** (`mergedAt` non-null and `state` `MERGED`) → dispatch a **tail run**: one background agent whose task is exactly `full cycle issue <N>`. gate-issue reads the `awaiting-merge` milestone, sees the PR merged, and resumes at `resume_from=ship-teardown` — so the tail does teardown + report only, and posts the final `ship done` and `report done` milestones. Nothing earlier is re-run. The issue counts as **merged** once its tail run finishes.
   - **Open and `MERGEABLE`** → still parked; keep waiting.
   - **Open, non-draft, and the run's last ship milestone is `blocked`** (`ready=owner reason=policy-owner-owns-merge` — the owner marked a policy PR ready and owns its merge; or `policy-hold-unarmed-failed` — a policy PR that could still merge; or a Step 4 `ci-wait-timeout` / `checks-unreadable`) → NOT parked and NOT running: mark the issue **blocked** (owner-pending) with that reason, block its dependents (rule 6), and stop polling it as a park. `policy-hold-unarmed-failed` is urgent: surface it to the operator at once. Never label, merge, or re-draft such a PR yourself.
   - **Open and `isDraft=true`** → NOT parked: the watcher skips drafts, so it will never merge. The run's last ship milestone is `blocked` with `ready=held` and a `reason=` (`ready-gate-ci-red`, `ready-gate-conflict`, `ready-gate-ci-timeout`, `ci-all-skipped`, `checks-unreadable`, `head-unreadable`, `policy-file-owner-ready`, `policy-read-failed`, `ready-failed`). Mark the issue **blocked** with that reason, never mark the PR ready yourself to unstick it (a policy-file PR is the owner's call), and block its dependents (rule 6).
   - **`mergeable=CONFLICTING`, closed-unmerged, or the watcher left `auto-merge-blocked`** → mark the issue **failed**, record the reason, and block its dependents (rule 6). Do not self-merge around a conflict.
6. **Failure policy — block dependents.** When an issue fails: mark every issue that depends on it (directly or transitively) as **blocked** and do **not** dispatch them; issues with no dependency on the failure continue normally; record the failure and the blocked set for the final report.
7. **Wave gating is on MERGE, not on park.** A wave is resolved — and wave `N+1` may start — only when every issue in it is merged, failed, or blocked. **A parked PR does not resolve a wave**: dependents must branch from a base that already contains the dependency, and a parked PR is not in the base yet.
8. **An agent exiting is NOT proof of merge.** Under detached ship its exit means *parked*, nothing more. Before marking an issue **merged**, advancing to the next wave, or dispatching dependents, the orchestrator MUST independently verify `gh pr view <pr> --json mergedAt,state` shows `mergedAt` non-null **and** `state` `MERGED`, **and** the issue is CLOSED. Never treat an idle/"done" signal as merge confirmation.

**Runstate is per-run, not per-fleet.** Each run mints its own `run_id` at its gate phase; fleet-cycle neither mints nor passes one. A tail run reuses the parked run's `run_id` automatically (gate-issue reuses the id it finds on resume), so the trail stays continuous. The orchestrator reads runstate, it does not write it.

**Concurrency discipline:** `max_parallel` bounds **live agents**, not open PRs — **parked runs do not count against it**, since their agent has already exited, so tail runs and the next batch dispatch sooner. Two bounds still hold: never exceed worktree-pool capacity (a detached run holds its worktree until its tail run tears it down, so parked runs DO still hold pool slots), and never exceed `max_parallel` live agents counting tails. If the pool is exhausted, queue and dispatch as worktrees free up rather than cold-starting many at once.

## Phase 5: Aggregate Report

A single roll-up across the whole fleet:
- **Per issue**: status (merged / parked / failed / blocked / skipped), PR link, one-line summary, `model=` from its gate milestone(s), and any escalations. A still-**parked** issue at report time means its PR never merged within the run — say what it is waiting on.
- **Merged**: count and PR links.
- **Failed**: each with the failure reason and where it stopped.
- **Blocked**: each with which failed dependency blocked it (so the user can re-run after fixing).
- **The wave plan as executed**, including any divergence from the original plan.
- **Runstate**: a direct link to each issue's LAST `<!-- runstate:v1 -->` comment, so the exact phase each run reached is one click away (including failed and blocked issues).

Post it to the conversation, with direct PR URLs for every merged and failed issue.

## Pitfalls and Decision Points

| Situation | Decision / why |
|---|---|
| Uncertain whether two issues collide | Name the symbol both would change. If you can, and it is a semantic change (not an append), add the edge. If the only overlap is an additive shared file (index exports, README/docs sections, changelog/traps rows) or a shared package, do NOT serialize — a rebase resolves it. |
| Plan came out fully serial for > 3 issues | Run the serial-plan sanity check (Phase 2): drop evidence-free and additive-only edges, keep only cited semantic overlaps. |
| Issue declares `merges into <branch>` | That branch is its base; honor epic/sub-issue chains. |
| Dependency cycle detected | Surface it and ask — cannot be auto-ordered. |
| Wave wider than `max_parallel` | Batch within the wave; refill as runs complete. |
| An issue fails or stops for a decision mid-wave | Block only its transitive dependents *by declared or cited edges*; let every other issue continue. A hand-off on one issue never stops the fleet. Partial fleet success is normal — the report must make the blocked set and its cause explicit so the user can re-run the remainder. |
| Parked PRs never merge; `autoMergeRequest=null`, no watcher workflow | The repo has no merge mechanism for detached ship (ai-dossier#860). Phase 3.25 should have chosen `ship_mode=attached`; redispatch the issues attached (ship resumes on the existing `pr=`). Never `gh pr merge --auto` a PR whose review round has not completed. |
| A dispatched agent exits with its PR open | Under detached ship: expected — the run is parked, not done. Poll the PR; dispatch the tail run once it merges (Phase 4 rule 8). An un-tailed merge leaves a worktree behind and no completion report. |
| A "parked" PR is still a draft | Not parked — ship's ready gate (Step 3b.5) held it: read the `blocked` milestone's `reason=` and the PR comment. Mark the issue blocked with that reason; the owner marks review-policy PRs ready (#5499). |
| A parked PR goes `CONFLICTING` or gets `auto-merge-blocked` | Mark the issue failed and block dependents. Do not self-merge around it. |
| Wave has parked PRs but no live agents | The wave is NOT resolved. Keep polling; do not start wave N+1 — a parked PR is not in the base branch, so dependents would branch off a base missing their dependency. Parked runs do free up `max_parallel` slots for tails. |
| A dependent branched before its dependency merged | Stale base — it will miss the code and likely conflict. Wave gating exists to prevent this; re-branch from the updated base. |
| More parallel runs than the pool can serve | Cold-start storms and disk pressure. Bound concurrency by `max_parallel` and pool capacity, whichever is smaller; keep `max_parallel` modest (default 3) — many simultaneous runs also hammer the `gh` API and CI queue. |
| A dispatched run's PR is a green draft (or a green, unmerged self-merge PR) and the agent is idle saying "waiting for CI" | It armed a background CI wait, whose notice is queued until something else wakes it (#1291). Rule 4c: after 10 green, quiet minutes, nudge the agent with the facts and have it re-run ship's poll batch. It resumes at once. Never mark the PR ready yourself. |
| A background run goes quiet | Long-running background runs can fail silently. Supervise actively via the armed watch (Phase 4 rule 0) — probe the runstate trail and pushed commits, escalate per the ladder; surface failures as they happen, not only at the end. (Under detached ship, quiet-after-park is expected — verify the PR, don't assume failure.) |
| The orchestrator "waits" with nothing armed | The classic lost-time bug: turn ends after dispatch, no loop, no monitor, no scheduled wakeup — merged PRs sit un-tailed and hung agents run forever. watch-task's Iron Rule: a wait is legitimate only while armed. |
| User passed `mode=parallel` | Trust the assertion of independence; single wave, all at once. |

## Validation

- [ ] Issue set resolved from list/range; closed/missing issues reported as skipped
- [ ] Dependency graph built from explicit + inferred signals; no undetected dependency cycle
- [ ] Wave plan computed and written to `~/.dossier/logs/fleet-cycle/{project}/FLEET-PLAN-{timestamp}.md.gz` (gzipped; older entries beyond the most recent 20 pruned)
- [ ] Plan presented before dispatch
- [ ] Ship mode chosen at plan time (Phase 3.25): `detached` only with a confirmed auto-merge watcher or native auto-merge that ship will request; otherwise `attached`, stated in the plan with its evidence
- [ ] Each issue dispatched as a background `full-cycle-issue` run with the planned `ship_mode`; every parked PR asserted to have a merge mechanism (watcher or non-null `autoMergeRequest`), else failed loudly as `no-merge-mechanism`
- [ ] No PR merged (or parked, or native-auto-merge-requested) before its full review round completed
- [ ] Every agent PR opened as a draft and was parked only after ship Step 3b.5 marked it ready; a PR still a draft at report time is listed as blocked with its `reason=` (#5499)
- [ ] Each dispatch's generation-phase tier set per `dispatch_model_tier` (auto = risk-based); the fleet's own dependency/wave-planning judgment ran on the strongest tier, supervision/tails/watchdog ran cheap
- [ ] Idle-on-green runs (draft with `ready=pending`, or attached self-merge (`merge_mechanism=none`) and unmerged, all checks green, more than 10 min with no milestone or push) were nudged with the facts within one poll of crossing 10 min, and escalated per 4b only after a second idle window. The orchestrator never marked one ready or merged it itself (rule 4c, #1291)
- [ ] Escalation ladder applied on a stalled or milestone-non-compliant dispatched run (redispatch one tier stronger; cap two escalations per issue, then fail + block dependents)
- [ ] Every wait ran as an armed watch per `watch-task` (blocking loop, monitor call, or verified scheduled wakeup) — at no point did the orchestrator idle on a dispatched wave with nothing armed
- [ ] Parked PRs polled every 2–3 min (`gh pr view --json state,mergedAt,mergeable`)
- [ ] Every merged parked PR got a tail run (`full cycle issue <N>`, resuming at `ship-teardown`) that completed teardown + report
- [ ] Conflicting / closed-unmerged / `auto-merge-blocked` parked PRs marked failed, with dependents blocked
- [ ] Merge independently verified (`mergedAt` non-null, `state` MERGED, issue CLOSED) — never inferred from an agent exiting
- [ ] Every reviewer hand-back that reached the orchestrator instead of its spawning agent was relayed to that agent, and every run idle on review for 10+ minutes was nudged (rule 4d)
- [ ] Concurrency never exceeded `max_parallel` live agents or pool capacity; parked runs were not counted against `max_parallel`
- [ ] Dependents branched from updated base after their dependency merged
- [ ] Failures blocked their transitive dependents; independents continued
- [ ] Wave N+1 gated on wave N being MERGED (not merely parked)
- [ ] worktree-hygiene ran (or skipped as fresh) before the first wave, and its result was reported
- [ ] Pool prewarmed before each wave (or the missing-pool case reported once)
- [ ] Aggregate report posted with per-issue status, PR links, `model=` per issue, any escalations, and last-runstate-comment links

## Fleet Lessons (proven in the 2026-09 fleets)

- **Reviewer hand-backs live on disk.** When a dispatched agent's review sub-agent finishes but its findings never reach the orchestrator (the agent exited, the notification was dropped, or the summary was truncated), do NOT re-run the review — read the full transcript at `~/.claude/projects/<project-slug>/<session-id>/subagents/agent-<agent-id>.jsonl` (the report is the input of its last `SubagentHandback` or `SendMessage` tool call; review-issue Step 3 has the `jq` recipe, and the sibling `.meta.json` names the spawning agent in `parentAgentId`). Re-running doubles cost and can return a different verdict for the same head. When the report reached you rather than the agent that spawned the reviewer, relay it to that agent (rule 4d).
- **`git stash` is shared across worktrees.** `refs/stash` is one ref for the whole repository, so every worktree in the pool sees the same stash stack: a `git stash pop` in one agent's worktree can apply ANOTHER agent's changes, and a `git stash drop` can destroy them. Fleet agents never use `git stash` — commit WIP on their own branch (the WIP Sync Rule) or copy files outside the worktree instead. If a stash already exists, identify its owner by `git stash list` branch name before touching it.
- **Re-check published versions right before merge.** Parallel runs that bump a package version choose it at implement time; a sibling PR can publish that same version first (or the registry may already carry it). Immediately before the merge — the ship step on attached runs, or before a parked PR's watcher merges — re-run `npm view <package> version` (and `versions --json` for the exact candidate) against the PR's `package.json`; on a collision, rebump on the branch, re-run the gates, and only then merge. A version collision fails the publish AFTER merge, when it is hardest to fix.

## Relationship to Other Dossiers

- **Composes**: `imboard-ai/git/full-cycle-issue` (one run per issue); `imboard-ai/git/watch-task` (the armed-watch discipline for all Phase 4 supervision waits).
- **Sits above**: the whole issue-workflow family (`gate`, `setup`, `plan`, `implement`, `review`, `ship`, `report`) — fleet-cycle never calls these directly; it only orchestrates full-cycle runs.
- **See**: `imboard-ai/git/issue-workflows-guide` for the single-issue workflow family.
