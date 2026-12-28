---
name: 'full-cycle-issue'
description: 'Take a GitHub issue from start to merged PR autonomously — composed from shared sub-dossiers: gate, setup, plan, implement, review, ship, and report'
metadata:
  dossier.dossier_schema_version: '1.0.0'
  dossier.title: 'Full Cycle Issue Workflow'
  dossier.version: '3.23.0'
  dossier.protocol_version: '"1.0"'
  dossier.status: 'Draft'
  dossier.last_updated: '2026-12-14'
  dossier.objective: 'Take a GitHub issue from start to merged PR autonomously — composed from shared sub-dossiers: gate, setup, plan, implement, review, ship, and report'
  dossier.category: '["development"]'
  dossier.tags: '["github","issues","workflow","autonomous","full-cycle","pr","merge"]'
  dossier.risk_level: 'high'
  dossier.risk_factors: '["modifies_files","network_access","creates_pull_request","merges_code","database_operations","executes_external_code"]'
  dossier.requires_approval: 'false'
  dossier.destructive_operations: '["Creates new git branch","Creates new git worktree","Pushes branch to remote","Creates the pull request as a draft, marks it ready once CI is green (#5499), and applies the `auto-merge` label (a server-side watcher performs the merge — see Phase 5)","Deletes branch after merge (performed by the auto-merge watcher)","Phase 4 transitively launches the project''s app and drives it in a headless browser (review-issue Agent 8), writing to the data store only when that phase''s scratch-store assertion passed"]'
  dossier.content_scope: 'references-external'
  dossier.external_references: '[{"description":"GitHub CLI documentation","required":false,"trust_level":"trusted","type":"documentation","url":"https://cli.github.com/"}]'
  dossier.inputs: '{"optional":[{"default":"imboard-ai/git/warm-worktree","description":"Which warm-worktree dossier to use for worktree warmup. Passed through to setup-issue-workflow. Override for project-specific warmup (e.g., imboard-ai/imboard/warm-worktree-pnpm-ssm for pnpm+SSM).","name":"warmup_dossier","type":"string"},{"default":"auto","description":"Target branch to branch from and merge into. Overrides issue body parsing. Use for epic sub-issues.","name":"base_branch","type":"string"},{"description":"How to query this project''s production data for plan-issue''s reachability check — a read-only method such as a database MCP server, read replica, or analytics warehouse. No default: passed through to plan-issue only when set; when unset it is omitted and plan-issue applies its own generic default. Use exactly `none` for a project that deliberately grants no production access — plan-issue then skips the production query instead of escalating as unverifiable. Bind it in the project''s own invocation, never in this generic workflow.","name":"prod_data_access","type":"string"},{"default":"attached","description":"attached (default) = Phase 5 drives the PR to a confirmed merge and deploy, then Phase 6 reports. detached = a REQUEST to park: Phase 5 parks the PR on auto-merge, posts the awaiting-merge milestone, and the run STOPS (a later run resumes at ship-teardown) ONLY when ship-issue Step 3c confirms a merge mechanism (watcher workflow, or a non-null autoMergeRequest read back after requesting native auto-merge) — otherwise the run falls back to attached and merges the PR itself. Fleet-cycle and sched pass the detected mechanism and dispatch detached only where it is confirmed.","name":"ship_mode","type":"string"}]}'
  dossier.authors: '[{"name":"Yuval Dimnik"}]'
  dossier.checksum: '{"algorithm":"sha256","hash":"e64f09323c9faa1775877d4cdd6f7c49cb4d6a5f1deb1fcf8c6382aae6527090"}'
  dossier.signature: '{"algorithm":"ed25519","covers":"spec-frontmatter+body","key_id":"imboard-ai","public_key":"m97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE=","signature":"tRAAaGySM8SpT6X4qKreb5Q52+/siYx1h7tznZ6KRE85TDLJa4wtsToy52JP1wrRyYfTbQpKgH1bZ82YdXhbAQ==","signed_at":"2026-12-14T12:22:47.543Z","signed_by":"Yuval Dimnik <yuval.dimnik@gmail.com>"}'
---

# Full Cycle Issue Workflow

## Objective

Take a GitHub issue from start to merged PR autonomously. For small-to-medium issues with clear requirements. Composed from shared, independently versioned sub-dossiers.

## Guiding Principle

**Do not ask the user interactively, at any phase.** This runs unattended — there may be no one present to answer. If the run cannot complete autonomously, STOP and hand the decision back through the issue itself; never wait on a reply in this conversation.

The following are the ONLY authorized hand-off triggers; any other stop is unauthorized: the issue is too vague to implement · a business/product/design decision is genuinely ambiguous, including anything review escalates with `escalation_reason` ∈ {spec-ambiguous, no-progress, loop-cap, budget} (Phase 4) or a CI/merge blocker needing judgment (Phase 5) · tests fail after 2 fix attempts with no clear path · merge conflicts require human judgment.

The orchestrator's metered model budget, provider quotas and rate limits, and wall-clock pressure are never hand-off triggers. When an issue specifies spend ceilings, reaching one is a recorded result, not an escalation. If a run is unsure but has not reached an authorized trigger, drop optional work and state that omission in the report rather than asking. Continue all required work that remains safe and possible.

**How to hand off** (same procedure every time, whichever phase triggers it):

**Step 0 — Classify the question (plan/implement ambiguity only).** Applies only when the trigger is a genuinely ambiguous business/product/design decision surfaced during Phase 2 (Plan) or Phase 3 (Implement) — NOT a reachability escalation (plan-issue's rule stays a hand-off), a Phase 4 review escalation, a Phase 5 CI/merge blocker, or an issue too vague to implement; those skip straight to Step 1.
- **Observable** — a fact some run could produce: runtime behaviour, output, timing, layout, whether a code path is reachable for a given input (a control-flow fact verifiable by a sketch — distinct from plan-issue's production-occurrence reachability check, which is carved out above: its escalations always hand off), whether two approaches actually differ. Answer it with a throwaway sketch: work in a scratch dir OUTSIDE the worktree and the repo (`$TMPDIR/probe-<issue>-<slug>`), one attempt, ≤ 15 minutes wall clock, no network writes, no external side effects (no PRs, comments, deploys, DB writes) — never committed, never pushed, removed when done. Record the result in the planning document's Open Questions as `Q: <question> → observed: <result> (command: <command run>)`, then continue the run — this resolved the ambiguity; it is not a hand-off. If the sketch is inconclusive after its one bounded attempt: hand off — go to Step 1, and paste the sketch's command and output into the Step 3 comment.
- **Preference** — product direction, scope, taste, a business rule, or anything irreversible. Hand off: go to Step 1.

1. Push whatever work exists so nothing is lost; note the branch name in the comment (Step 2).
2. `gh label create decision-pending --color "5319E7" --description "Blocked on a human decision" --force` then `gh issue edit <number> --add-label "decision-pending" --remove-label "in-progress"`.
3. Post ONE comment on the ORIGINAL issue — never a new issue — stating exactly what decision is needed: file/line references, the options, and enough context that a human (or a future run) can act without re-deriving your reasoning.
4. End the run. Do NOT open a PR if one doesn't exist yet, and do NOT proceed to Ship or Report.

**Never open a new GitHub issue as a substitute for this.** One issue in, at most that same issue updated — decision recorded in its comments — never fanned out into follow-up issues.

Do NOT ask about (just proceed): file names, branch names, commit messages, PR descriptions, whether to proceed, or any other mechanical decision.

**Ship attachment.** In fleet context ship runs detached — PR parked on auto-merge, run ends there (Phase 5, `ship_mode`) — but only where a merge mechanism is confirmed; a label is never proof (#874/#887). Solo runs stay attached unless the user passes `--detached`.

### Model routing (by role, not by strength)

| Role | Phases | Tier |
|---|---|---|
| Mechanical | gate, setup, ship tail (teardown/merge-confirm), report, fleet supervision | cheapest available — CLI calls and templates |
| Generation | plan, implement, review agents 1–6, ship (commit/PR/CI-fix) | by issue risk: docs/chore → cheap; standard bug/feature → mid-tier; security, payments/billing, migrations, auth, protocol/schema changes → strong |
| Judgment | conformance and visual-conformance review agents, escalation decisions, fleet dependency/DAG planning | ALWAYS the strongest available — the trust anchor, a small fraction of total tokens |

**Escalation ladder.** Dispatch at the tier above; redispatch the SAME run one tier stronger (resume protocol carries the work forward) on any of: milestone non-compliance (a phase finished without its milestone and the milestone gate had to backfill) · a stall (no new milestone and no new pushed commit for 30+ minutes) · conformance `not-met` on the same AC twice · an implausible review (review-issue's duration floor). Cap: two escalations per run, then `status=blocked reason=escalation-cap` and hand off. (Rationale and tuning cadence: `imboard-ai/git/issue-workflows-guide`.)

## Runstate Milestones

Every phase ends by posting ONE milestone comment to the issue — the only run state surviving the session. Nested and fleet-dispatched runs post them too.

**Post milestones ONLY via `ai-dossier runstate post`.** It validates phase/status/keys and refuses malformed milestones. If unavailable, install the CLI (`npm i -g @ai-dossier/cli`) — do not fall back to hand-written comments.

```bash
ai-dossier runstate post --issue <issue_number> --phase <phase> --status <done|partial|blocked|awaiting-merge> \
  --run <run_id> --kv key=value --kv key=value ...
```

Rules:

- `run_id` is minted ONCE by gate-issue (`ai-dossier runstate mint --issue <issue_number>`) and passed to every later sub-dossier exactly like `base_branch`.
- The CLI stamps `at=` and computes `next=`. Pass `--next` only where a sub-dossier overrides it — ship's first milestone uses `--next ship`.
- Append-only. Readers take the LAST milestone (`ai-dossier runstate last --issue <n> --json`). Never edit or delete a prior milestone.
- Values contain no spaces (use `-` or `,`); paths are local: pass the worktree or repo path as you have it — `ai-dossier` ≥ 0.90.0 rewrites it to `<repo>/…` (or `<local>/<name>` outside the repo) before posting, so no home-directory path is ever published; read it back with `ai-dossier runstate verify --json` → `resolved_paths`, never by using the posted string as a local path. The one exception is plan's `ac<n>=` criteria, quoted and verbatim.
- Posting the milestone is the last step of the phase. If a phase aborts, post `--status blocked --kv reason=<short-slug>` before stopping.

Per-phase `--kv` keys:

| phase | status | keys |
|---|---|---|
| gate | done / blocked | `base_branch=` `warnings=<n>` `model=<model id of the executing agent>` (blocked: `reason=closed\|decomposed\|needs-clarification\|epic\|open-dependency-<N>`) |
| setup | done / blocked | `branch=` `worktree=<worktree path>` `pool_claimed=true\|false` `base_branch=` `remote=pushed` |
| plan | done / blocked | `planning=<planning file path>` `head=<short sha of base at plan time>` `open_questions=<n>` `visual_review=true\|false` |
| implement | done / blocked | `head=<short sha>` `files=<n>` `tests_added=<n>` `tests_run=<n>` `ci_parity=pass\|fail-then-fixed\|cached\|blocked-external\|skipped` `gate_tree=<tree hash\|none>` |
| review | done / partial / blocked | `head=` `fixed=<n>` `escalated=<n>` `tier=micro\|docs\|small\|full` `agents_done=<comma list>` `agents_pending=<comma list or none>` (lists cover only the tier's agents) `live=pass\|fail\|unverifiable\|n/a` `live_flows=<n>` (always present; `n/a`/`0` when Agent 8 did not run) `live_note=<slug>` (only when one applied) |
| ship (1st, BEFORE the CI/merge wait) | awaiting-merge | `pr=<n>` `head=<pushed sha>` `ci_fix_attempts=0` `ci_parity=pass\|fail-then-fixed\|cached\|skipped` `gate_tree=<tree hash\|none>` |
| ship (2nd, after merge + teardown) | done / blocked | `pr=` `merge_commit=` `ci_fix_attempts=<n>` `cleanup=pool_returned\|worktree_removed\|skipped` `procs_killed=<n>` |
| report | done | `pr=` `traps_added=<n>` |

`next=` is the following phase: gate → setup → plan → implement → review → ship → report → done.

**Milestone gate (orchestrator duty).** Before each phase, run `ai-dossier runstate last --issue <issue_number> --json` and inspect `.phase` — sub-dossiers sometimes skip the milestone when run inline. If it is not the phase that just finished, post it yourself from the outputs you have before continuing; a run with missing milestones cannot be resumed.

## WIP Sync Rule

**origin/<branch> is the durable copy of the work; the issue is the durable copy of the state.** A phase is not "done" until both are true.

Every phase that changes the working tree syncs to origin BEFORE posting its milestone: `git add -A && git commit -m "wip(<phase>): <one line> [skip ci]" && git push -u origin <branch>` (commit only if there are changes). `git add -A` respects `.gitignore`; never force-add ignored files (`.env` etc). WIP commits are disposable — ship squash-merges, so they never reach the base branch. The milestone's `head=` is the sha ON ORIGIN (`git rev-parse --short HEAD` after the push), never `-dirty`. Ship's commit lands on top of the WIP commits; the squash-merge collapses them into one.

**The `[skip ci]` marker is correct on every WIP commit and forbidden on the PR head.** It exists so a long run does not fire a full CI suite on each intermediate push — keep it. But GitHub evaluates skip markers **per commit, against the head commit only**: if a `wip(...) [skip ci]` commit is still the branch head when `gh pr create` runs, the `pull_request` event is suppressed entirely and the PR opens with ZERO CI runs — silently, with no failed check for an auto-merge watcher to catch. ship-issue Step 2.5 is the blocking gate that must clear this (empty commit on top — never `--amend`, which would break the `head=` ancestry that gate-issue's remote check relies on), and Step 3a is the post-create proof that a `pull_request` run actually exists. Neither is optional, and neither may be satisfied by removing `[skip ci]` from the WIP commits themselves.

## Resuming

Phase order: gate → setup → plan → implement → review → ship → report. Skip every phase preceding `resume_from`.

**Skipping setup**: take `branch`, `pool_claimed`, `base_branch` from `resume_context`, then `git fetch origin <branch>`. If `resolved_paths.worktree` from `ai-dossier runstate verify --json` exists on THIS machine and its HEAD matches origin, `cd` in. Otherwise create one from the synced branch — `git worktree add <repo>/worktrees/<branch-slug> <branch>` (after `git branch --track <branch> origin/<branch>` if needed) — run the repo's warmup (pool claim does not apply to an existing branch; use the warmup_dossier or `pnpm install`+build equivalent), and `cd` in (hard gate `pwd | grep -q worktree` still applies). Uncommitted work does not exist by protocol; if an inherited worktree has local changes, commit and push them as `wip(recovered): [skip ci]` first. **Skipping plan**: take the planning file from `resolved_paths.planning` (not the posted `planning=` string) (the planning-file check happens here, after the worktree is materialized — gate-issue Step 1.5). **Review with `agents_pending`** → run only those agents. **Resuming at `ship`** → ship Step 1 reads the newest `gate_tree=` from the trusted runstate and skips `scripts/ci-parity.sh` (`ci_parity=cached tree=<hash>`) only when the worktree is clean and `HEAD^{tree}` equals it — a re-materialized worktree of the same pushed head has the same tree, so the pass survives a session change; any other case re-runs the gate (ai-dossier#1259). **`ship-wait`** → ship Step 5 (CI wait) with `pr` from context; **`ship-teardown`** → ship Step 7 post-merge cleanup.

## Prerequisites

- [ ] Git and GitHub CLI (gh) installed, configured, authenticated
- [ ] `ai-dossier` CLI >= 0.10.0 — confirm with `ai-dossier runstate --help`; every phase posts its milestone through it
- [ ] In a git repository with GitHub as a remote, with push access

## Actions to Perform

### Phase 0: Gate

Always runs — it determines `resume_from`.

1. Extract the issue number from user input; run `ai-dossier run imboard-ai/git/gate-issue` with it. If the gate fails, stop — do NOT proceed.
2. Note `base_branch` (a `base_branch` parameter provided in context, and not `"auto"`, wins instead), `run_id` (pass to every subsequent sub-dossier), `resume_from` and `resume_context` — see "## Resuming".

### Phase 1: Setup

**Skip if `resume_from` is later than this phase.**

1. **Pre-flight: clean stale worktrees.** `git worktree list`; a worktree is stale ONLY if ALL hold: its branch is gone from the remote (`git ls-remote --exit-code origin <branch>` fails) AND `git -C <wt> status --porcelain` is empty AND it is not pool-managed (not in `.pool-state.json`) AND its issue has no mid-run runstate trail. In squash-merge repos `merge-base --is-ancestor` is meaningless — never use it as a staleness signal. Remove a stale worktree with `git worktree remove --force <wt>` (it also clears the metadata of one whose folder is already gone). When unsure, leave the worktree.
   **Never run a bare `git worktree prune`.** It deletes the admin dir (`.git/worktrees/<id>/`) of every worktree whose recorded folder is missing — including one that was only moved or renamed without `git worktree repair <new-path>` — and that folder then fails every git command with `fatal: not a git repository` (ai-dossier#443, #1232). To clear leftover metadata, use the **safe prune** — repair every listed entry that still has a folder, prune only what is truly gone:
   ```bash
   # From the main worktree. POOL_DIR: the pool directory `worktree-pool status` prints, if the repo uses one.
   COMMON=$(git rev-parse --path-format=absolute --git-common-dir)
   LC_ALL=C git worktree prune --dry-run -v 2>&1 | sed -n 's|^Removing worktrees/\([^:]*\):.*|\1|p' | while read -r id; do
     ADMIN=$(realpath "$COMMON/worktrees/$id")
     OLD_PARENT=$(dirname "$(dirname "$(cat "$ADMIN/gitdir")")")   # a rename usually stays in the same parent
     MATCHES=$(for d in "$OLD_PARENT"/*/ "$(git rev-parse --show-toplevel)"/worktrees/*/ ${POOL_DIR:+"$POOL_DIR"/*/}; do
       [ -f "$d.git" ] || continue
       t=$(sed -n 's/^gitdir: //p' "$d.git")
       [ "$(cd "$d" && realpath -m "$t")" = "$ADMIN" ] && realpath "$d"
     done | sort -u)
     case $(printf '%s' "$MATCHES" | grep -c .) in
       0) echo "gone: $id (no folder links to it)" ;;
       1) git worktree repair "$MATCHES" >/dev/null 2>&1 && echo "repaired: $id -> $MATCHES" || echo "FAILED to repair $MATCHES — do not prune" ;;
       *) echo "SKIP: $id is claimed by several folders (a copy?) — resolve by hand:"; echo "$MATCHES" ;;
     esac
   done
   LC_ALL=C git worktree prune --dry-run -v   # re-check: prune only if every id still listed printed "gone:"
   ```
   Run `git worktree prune` only if every id the re-check still lists printed `gone:`. `SKIP:` means two folders claim one worktree (one is a copy) — remove the copy, then re-run; never repair both. A moved worktree outside the searched directories needs `git worktree repair <that-folder>` by hand first. If in doubt, skip the prune — leftover metadata is harmless; a pruned admin dir is not.
2. **Claim the issue** — make it visible that work is in progress:
   ```bash
   gh label create "in-progress" --color "FBCA04" --description "Actively being worked on" --force
   gh issue edit <number> --add-label "in-progress" --add-assignee "@me"
   gh issue comment <number> --body "**Agent pickup** — work started (full-cycle-issue v3.0)"
   ```
3. **Record the original working directory** — you return here after merge.
4. Run `ai-dossier run imboard-ai/git/setup-issue-workflow`, passing `warmup_dossier`, `base_branch`, `run_id`. When asked where to work, always choose option 1 (new git worktree).
5. Note the worktree path, branch name, and `pool_claimed`; `cd` into the worktree.
6. **Verify you are in a worktree** — hard gate:
   ```bash
   pwd | grep -q "worktree" && echo "OK: in worktree" || echo "FAIL: not in worktree"
   ```
   If FAIL: abort, comment on issue, remove in-progress label. Do NOT work in current directory.
7. Update the issue comment with the branch name.

### Phase 2: Plan

**Skip if `resume_from` is later than this phase.**

1. Run `ai-dossier run imboard-ai/git/plan-issue`, passing the issue number, base_branch, worktree path, `run_id`, and `prod_data_access` **only if this run received one** — otherwise omit it so plan-issue applies its own generic default. This workflow binds no data source of its own: a project that has read-only production data access names it in its own invocation (its scheduler dispatch prompt or local skill parameters), never here.
2. **In full-cycle mode: proceed immediately.** Do not checkpoint with the user. If the issue is genuinely ambiguous, apply the Guiding Principle hand-off (stop, don't ask) rather than guessing. **Exception path is the same, not different:** a reachability escalation (new state with 0 production occurrences, or reachability unverifiable) is also a hand-off case — stop and record the decision needed; do not build an unreachable state.

### Phase 3: Implement

**Skip if `resume_from` is later than this phase.** Run `ai-dossier run imboard-ai/git/implement-issue`, passing the planning file path, base_branch, and `run_id`.

### Phase 4: Review

**Skip if `resume_from` is later than this phase.**

1. Run `ai-dossier run imboard-ai/git/review-issue`, passing the issue number and `run_id`.
2. **This is a tiered review (1–8 report-only agents + serial apply), not a fixed parallel fan-out.** review-issue applies a risk floor then per-dimension relevance (`micro`/`docs`/`small`/`full`) and applies fixes itself; no agent edits files. Expect `tier=` and agent lists covering only that tier in the milestone. **Agent 8 (Visual Conformance) sits outside the tier**: it runs iff the plan milestone this run posted in Phase 2 carries `visual_review=true`, and it drives the app in a real browser. That is the only place on this path where a UI change is checked by rendering it rather than by reading it — a `visual_review=true` issue whose review milestone comes back `live=n/a` means the agent did not run, and the review is incomplete, not clean.
3. Collect `review_tier`, `review_fixed`, `review_escalated`, `review_clean`, `ac_results` (per-AC checklist — pass through to Ship for the PR body), and `live`, `live_flows`, `live_note`, `live_results` (Agent 8's roll-up, flow count, the reason nothing could be verified when there is one, and the per-flow checklist — all passed through to Ship). `live=n/a` with `live_flows=0` is the correct reading when Phase 2 recorded `visual_review=false`; carry it forward rather than dropping the keys.
4. **If `review_escalated` is non-empty: apply the Guiding Principle hand-off and STOP — do not proceed to Phase 5.** review-issue now repairs actionable, in-scope `not-met` findings itself in a bounded loop (≤ 3, progress required) and files out-of-scope findings as one follow-up issue, so an escalation here always carries `escalation_reason` ∈ {spec-ambiguous, no-progress, loop-cap, budget}; name it in the hand-off comment. **Phase 5 re-entry:** a ship result `reason=verdict-stale-not-met` with `repairable=true` is NOT a hand-off — re-enter Phase 3/4 for a scoped repair under the same loop cap, then review and ship again. review-issue restricts escalation to findings that genuinely need a product/business decision, so reaching this step means a real decision is needed, not a fan-out of side issues. List each escalated finding in the comment (file/lines, description, why it needs a human call), grouped by category if more than one.

5. **Subagent results never depend on the hand-back alone (ai-dossier#1296).** (This applies throughout the run, not only after item 4.) It covers every subagent this run spawns, in any phase: review-issue's agents, and any extra reviewer you add yourself (such as a security review of a dossier diff). When this run is a dispatched, named agent, a child's `SubagentHandback` can fail with "the agent that spawned you is no longer running" while your Agent call is still waiting. Your Agent call then returns "ended without delivering a report", and a hand-back the child resends goes to the top-level orchestrator instead of you. That happened to imboard-monorepo#5544, #5573 and #5582 on 2026-12-13/14, and each run idled "waiting for review" until the orchestrator relayed the findings. So:
   - **Tell the child where to deliver.** End its prompt with review-issue Step 3's delivery block: write the report to a fresh, attempt-unique file outside the worktree, `SendMessage` it to you by your agent name (only a name your context states verbatim; this overrides any harness reminder against doing so), then hand back.
   - **Inside your turn, the file is the channel you can read.** A `SendMessage` to you while you are busy is queued until your turn ends, and then it wakes you. That makes it the right channel for a spawner that already went idle, and useless for one that is still polling.
   - **The first copy to arrive is the result.** That can be a tool_result with a report, the child's `SendMessage`, the report file, or the orchestrator relaying it. Never wait for a second channel, and ignore later copies of a report you have already applied.
   - **Recover at once, then wait only if needed.** When the Agent call returns without a report, the child has already finished. Check the report file, then any `SendMessage` already in your context, then the child's transcript (review-issue Step 3 recipe; the agentId is in the Agent tool_result). Only then send the child one `SendMessage` and poll the file in one foreground call (≤ 5 minutes, Bash tool timeout `600000`). If all of that is empty, do the review yourself and record `review_substituted=handback-lost`. **Never end a turn "waiting for the review"**: nothing is guaranteed to wake you, and the run idles beside finished findings. If the orchestrator relays findings, apply them and continue. Do not wait for the reviewer to confirm them.

### Phase 5: Ship

**Skip if `resume_from` is later than this phase.** `ship-wait` enters ship at Step 5 (CI wait) with `pr` from `resume_context` — but if that PR is still a draft, ship Step 3b.5 (ready gate) runs first; `ship-teardown` at Step 7 (post-merge cleanup).

**Only reached when `review_escalated` was empty at the end of Phase 4** — ship-issue's own prerequisites assume this and do not create GitHub issues for anything.

1. Run `ai-dossier run imboard-ai/git/ship-issue`.
2. Pass through: issue number, base_branch, worktree_path, original_dir, pool_claimed, `run_id`, `ship_mode`, `ac_results` (from Phase 4 — builds the PR body's Acceptance Criteria section), and `live_results` with `live`/`live_flows`/`live_note`.
2a. **The PR body carries a `Visual verification` line built from `live_results`**, immediately after the Acceptance Criteria section: the verdict per touched UI flow with its evidence path for `met`, or the reason for `not-met`/`unverifiable`, plus `live_note=` when one was recorded. Omit the line entirely only when `live=n/a`, mirroring how ship-issue omits the Acceptance Criteria section on an empty `ac_results`. This is what puts browser evidence in front of the human reading the PR; a `pass` with no paths, or an `unverifiable` with no reason, is not the line.
1b. **The PR opens as a draft and only ship-issue Step 3b.5 marks it ready (imboard-ai/imboard-monorepo#5499).** That CI wait runs in the foreground of the run's own turn (ship-issue **In-run waits**, #1291). Ship opens it with `gh pr create --draft`, keeps it a draft through the enable-CI commit, any verdict body rewrite and the CI-fix loop, and runs `gh pr ready` only once CI is green on two consecutive reads and every review and CI fix is pushed. On every path (detached, attached with a watcher, attached self-merge) the run therefore waits for CI in-run before it parks or labels: paid reviewers that skip drafts then judge the final diff once instead of re-running on every push. A PR that changes a review-policy file (`.claude/approvals.yml`, `.claude/classifiers/**`, or a path the repo's agent instructions name) is never marked ready by the run: ship leaves it a draft for the owner and hands off. The run ends with the PR ready or with a `blocked` milestone carrying `ready=held` and a `reason=`; a silent draft is a failed run. After ready, do not push again unless a ready-only check fails or a human reviewer asks.
2b. **`ship_mode=detached` ends the run here — only once ship-issue Step 3c has CONFIRMED a merge mechanism** (a watcher workflow, or `gh pr view --json autoMergeRequest` non-null after requesting native auto-merge; the label alone is not proof — ai-dossier#874/#887: sched's PR watch only waits, so an unconfirmed park never merges). If it cannot be confirmed, ship falls back to attached (wait for required checks, self-merge with an allowed method) and Items 3–7's attached path runs; the chosen `ship_mode`/`merge_mechanism`/`ship_evidence` are on the ship runstate. When confirmed: PR opened as a draft, CI green, marked ready (item 1b), parked, `awaiting-merge` milestone posted, run STOPS — no merge wait, no merge, no teardown, **no Phase 6**. The worktree is left in place (work already pushed). gate-issue maps a merged PR on that milestone to `resume_from=ship-teardown`, so a later `full cycle issue <n>` re-enters at teardown and runs Phase 6. Items 3–7 are the **attached** path (and what that tail run executes).
3. **Opening a PR is NOT completion, and neither is merging it. You are done when the merge has REACHED PRODUCTION** (or you have a hard blocker you escalated). A PR left green-but-unmerged is a FAILED run; a PR merged but never deployed is code live to nobody — see ship-issue Step 6c.
**Merge authority**: items 4–5 apply ONLY when the repo has an auto-merge watcher (`.github/workflows/auto-merge-watcher.yml` exists). Without one, attached mode self-merges per ship-issue Step 6 (with a merge method the repo allows) and these items are moot.
4. **Both ship milestones still get posted** on the watcher path: `awaiting-merge` when the PR opens (ship Step 3b, `ship_mode=attached ready=pending` while the draft waits on CI), plus ship Step 3c item 3b's record right after the label (`ship_mode=attached merge_mechanism=watcher`, with the post-ready-gate `head=`, `ci_fix_attempts=`, `verdict_*`, `ready=`, `ci=` that Step 8 restates), `done` once merge and teardown are confirmed (Step 8) — or `blocked` with a `reason=` if the watcher blocks or the PR is unmerged at hand-off.
5. **Hand off the merge to the auto-merge watcher — do NOT babysit CI and do NOT merge the PR yourself.** An `auto-merge-watcher` Action (every 5 min) squash-merges green, clean PRs server-side and deletes the branch. Your terminal action, once ship Step 3b.5 has marked the PR ready: apply and **confirm** the `auto-merge` label (ship Step 3c items 1–2 — retry once on failure, then escalate as a hard blocker; do NOT fall back to self-merging / CI polling), then exit the polling loop. Do NOT re-run `gh pr checks` / `statusCheckRollup` in a loop, do NOT `gh pr merge` yourself, do NOT background a CI monitor.
6. **Confirm the merge before reporting done** (passive, not CI babysitting): poll `gh pr view <pr_number> --json mergedAt` until non-null, up to ~25 min, as repeated bounded calls — run this as a **foreground armed watch per `imboard-ai/git/watch-task`** (rung 3): a bounded blocking poll call that stays under the Bash tool timeout and is re-run on `pending` (ship-issue **In-run waits** rule 6). **A harness monitor or background task does NOT arm this wait for a dispatched run.** Its completion notice is queued until something else wakes the agent, so the run idles beside a green PR (ai-dossier#1291). Never end the turn "waiting for the watcher" or "waiting for CI": an idle turn strands a green-but-unmerged PR (or a merged one) indefinitely, the run's known lost-time failure. The same rule covers ship's ready-gate CI wait (Step 3b.5), the attached CI wait (Step 4) and the deploy watch in attached mode. Then ship Step 6b must pass, then Step 6c ALSO — a successful deploy must carry `MERGE_COMMIT`, dispatched by you if nothing else does. Where a bot token merges, GitHub does not fire `on: push`, so the deploy NEVER runs by itself. Do not confuse "merged" with "shipped".
7. **If the watcher blocks the merge** (`auto-merge-blocked` label + reason comment, `auto-merge` removed) **or the PR is still unmerged after ~25 min**: apply the Guiding Principle hand-off — the PR exists, so skip the "push work" step, just label and comment. Do NOT silently exit on an unmerged PR. Capture the blocker in the report with `MERGE_COMMIT` empty.

### Phase 6: Report

**Skip if `resume_from` is later than this phase** (`resume_from=done`).

**Only reached on a real completion** — if Phase 4 or 5 stopped via the Guiding Principle hand-off, the run already ended there; do not run this phase. A `ship_mode=detached` run also ends before this phase: the tail run resuming at `ship-teardown` reports instead.

1. Run `ai-dossier run imboard-ai/git/report-issue`, passing: issue number, pr_number, base_branch, review_fixed, review_clean, cleanup_method, `run_id`.
2. **The structured report MUST include a `MERGE_COMMIT` field** — the squash-merge SHA (`gh pr view <pr_number> --json mergeCommit --jq '.mergeCommit.oid'`). Empty / `N/A` / missing is a **FAILURE**, not a success: it means the PR was not merged. Reporting it empty requires that you are also reporting a hard blocker you escalated (Phase 5.7); a clean exit with an unmerged PR is a failed run.
3. **The report MUST also carry `DEPLOYED`** (report-issue's `Shipped` line): the deployed SHA + run URL, `N/A — <reason>` when the project genuinely has no deploy step, or an explicit `NOT DEPLOYED` warning naming what a human must run. `MERGE_COMMIT` present + `DEPLOYED` absent is the failure this field exists to catch — it reads as a clean run while the change is live to nobody.

## Validation

Orchestration-level only — each sub-dossier validates its own phase.

- [ ] Phase 0 gate passed (no hard blocks); issue claimed with in-progress label
- [ ] Branch and worktree created (pool claim or cold), and verified in worktree before proceeding
- [ ] Review tier selected and stated; only that tier's agents ran, all report-only; findings deduped, then applied serially by the review phase (no agent edited files)
- [ ] Agent 8 (Visual Conformance) ran iff Phase 2's plan milestone carried `visual_review=true`; the review milestone carries `live=` and `live_flows=` either way, and `live_results` reached Ship so the PR body's **Visual verification** line shows the evidence paths (or the `unverifiable` reason)
- [ ] PR created targeting correct base_branch, as a draft; marked ready by ship Step 3b.5 only after CI was green and every fix was pushed, or left a draft with a PR comment and a `blocked` milestone (`ready=held`, `reason=`) — never left a draft silently; a review-policy PR was never marked ready by the run (#5499)
- [ ] Zero escalated findings reached Ship — any escalation stopped the run at Phase 4 with a decision-pending hand-off on the issue (Guiding Principle), not a new GH issue
- [ ] A Phase 2/3 ambiguity was classified observable-vs-preference first (Guiding Principle Step 0); an observable question got one bounded ≤ 15-minute throwaway sketch outside the worktree and repo, recorded in the planning doc's Open Questions, before the run proceeded or (if inconclusive) handed off — reachability, review, and CI/merge-blocker escalations skip this step and hand off directly
- [ ] `auto-merge` label applied to PR and confirmed present
- [ ] Every subagent this run spawned got the delivery block (report file, plus `SendMessage` to this run by name when the run has one), its result was taken from the first channel that delivered it, and no turn ended "waiting for the review" (Phase 4 item 5, ai-dossier#1296)
- [ ] Every in-run wait (ready-gate CI, attached CI, merge confirm, deploy) ran as a foreground armed watch: bounded blocking calls under the tool timeout, re-run on `pending`. None used a Monitor or a background task, and no turn ended while the PR was open and this run owned the next action (ship-issue **In-run waits**, #1291)
- [ ] PR merged by the watcher — `MERGE_COMMIT` captured (`mergedAt` non-null, ship Step 6b). Empty `MERGE_COMMIT` = FAILED run unless a hard blocker was escalated
- [ ] Merge REACHED PRODUCTION — a successful deploy carries `MERGE_COMMIT`, and `DEPLOYED` is in the report (ship Step 6c). Merged ≠ shipped; `N/A` only when the project has no deploy step
- [ ] Worktree returned to pool or removed; returned to original working directory; rich report posted to conversation and PR comment
- [ ] A runstate milestone was posted via `ai-dossier runstate post` after every phase (ship posted two — one only, on a detached run)
- [ ] Every phase that touched the working tree synced to origin (WIP Sync Rule) before posting its milestone — `head=` values are pushed shas, never `-dirty`
- [ ] The PR head commit carried NO CI skip marker at `gh pr create` time (ship Step 2.5 printed `CI-TRIGGER-OK`), and >= 1 `pull_request`-triggered run exists for that sha (ship Step 3a). A PR with zero `pull_request` runs is a FAILED run even if it merged green
- [ ] `ship_mode` honored: `detached` ended the run at the `awaiting-merge` milestone with the PR parked on a CONFIRMED merge mechanism (Phase 5 item 2b) and left Phase 6 to the tail run; `attached` (requested, or the fallback when auto-merge could not be confirmed) drove the merge, deploy, and report — the ship runstate records `ship_mode`, `merge_mechanism` and `ship_evidence`
- [ ] On resume, no phase before `resume_from` was re-run; a skipped setup materialized the worktree from origin (cloned fresh if absent on this machine) rather than assuming local state

## Troubleshooting

| Symptom | Fix |
|---|---|
| `gh` not found | Install GitHub CLI: https://cli.github.com/ |
| Vague issue · merge conflicts · CI fails after fixes | Apply the Guiding Principle hand-off — do not guess at intent or at a conflict resolution; for CI, say in the comment whether it looks like infrastructure rather than code |
| No test framework detected | Default to vitest (Node.js) or pytest (Python) |
| Pre-existing test failures | Run tests on the base branch to confirm |
| Review fix breaks tests | Revert the fix and reclassify as Escalate (feeds the Phase 4 hand-off, not a new issue) |
| Pool return fails | Fall back to manual `git worktree remove` |
| The run says "waiting for the review" and goes idle; a reviewer's tool_result says it "ended without delivering a report"; or the orchestrator relays findings the run never received | The reviewer's hand-back failed ("spawner no longer running") or went to the top-level orchestrator (ai-dossier#1296). Take the report from the reviewer's `SendMessage`, its report file, its transcript, or the relay, and continue (Phase 4 item 5). Do not re-run the review. A fleet orchestrator nudges this state per fleet-cycle rule 4d. |
| PR is a green draft and the run's agent is idle ("waiting for CI") | The agent backgrounded its CI wait, and the completion notice never woke it (#1291). Nudge it per fleet-cycle Phase 4 rule 4c (re-run ship Step 3b.5 item 2's batch, then continue on `RESULT=green`), and it resumes at once. The fix is ship-issue **In-run waits**: foreground, bounded, re-entered. |
| Labeled PR sits unmerged and is still a draft | The watcher skips drafts. Ship Step 3b.5 never finished: read the PR comment / `blocked` milestone for its `reason=` (CI red, conflict, policy-file hold, ready failed). Fix the cause and resume; the owner marks policy-file PRs ready. |
| `auto-merge-blocked` label appeared | The watcher did not merge — read its comment for the reason (failing check, conflict, branch-update failure). Fix the root cause, then re-apply `gh pr edit <pr_number> --add-label "auto-merge"` to re-queue. Do NOT self-merge as a workaround. |
| PR still unmerged after ~25 min | Apply the Guiding Principle hand-off (Phase 5 item 6) — the watcher may be down or the PR may be stuck BEHIND. Do NOT silently exit. |
