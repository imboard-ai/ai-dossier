/**
 * Batch dispatch (#523, RFC-0001 §C.4/D.2/D.3): the missing driver that
 * executes `batch:<id>` units. #498 landed the batch failure-recovery library
 * (attribution/bisect/eviction/dissolve, `recovery.ts`) and the batch state
 * machine (`state.ts`); readiness/placement already treat a `ready` batch as
 * a runnable unit (`readiness.ts`, `scheduler.ts`). Nothing dispatched one
 * until now.
 *
 * Shape, mirroring `engine.ts`'s per-issue dispatch: claim a slot → spawn an
 * agent → poll ground truth → verify → transition. Generalized to `BatchEntry`
 * at batch-phase granularity instead of per-issue-phase granularity:
 *
 * ```
 * ready → executing(serial: member i/N ⟲ | parallel: members ∥ + ordered landing)
 *   → validating → reviewing → shipping
 *   → awaiting-merge → merged → deployed → reported → done
 * failure rails (RFC F.2/F.8/F.9):
 *   executing → dissolving  (a member self-reports blocked, RFC F.1)
 *   validating → attributing → (fixing | evicting) → validating
 *              → dissolving
 * ```
 *
 * NO batch claim — not the first (`ready → executing`) nor any continuation
 * (a later member, the tail agent, the report agent, the fix agent) — ever
 * goes through `computeAssignments`/`runnableUnits`. Every one is a bespoke
 * free-capacity-gated assignment, the same shape `engine.ts`'s
 * `dispatchReportAgents` already uses (`runnableUnits` only ever offers a
 * `status === 'ready'` batch, i.e. the moment BEFORE any claim). Between
 * steps — a suite run, a PR merge wait — the slot is released to `idle` and
 * holds no capacity (AC5): only a live member/tail/report/fix agent holds a
 * slot.
 *
 * The aggregate suite itself is deterministic engine work, not an LLM step —
 * it runs with no slot claimed at all, matching AC5's "member or batch-LLM-step"
 * wording precisely.
 *
 * Two distinct failure rails, deliberately different:
 * - A member's OWN agent reports itself blocked (its own gate never went
 *   green) — evicted directly, no attribution needed: the offender is already
 *   known, and either it has no commits yet (blocked before implementing) or
 *   its commits are exactly what gets reverted.
 * - The AGGREGATE suite (run by the engine after every member individually
 *   went green) comes back red — an integration-level conflict no member's own
 *   gate caught. THIS is what `recovery.ts`'s attribution/fix/evict pipeline
 *   exists for (RFC F.2).
 *
 * Scope decisions recorded here, not silently cut: no `git bisect` stage for
 * an ambiguous aggregate failure (bisect needs a per-project "run only these
 * tests" command this module has no generic way to construct) — an
 * unattributable red aggregate suite dissolves the batch rather than
 * bisecting, which `attributing → dissolving` already models. No per-phase
 * stall/escalation ladder for batch sub-agents — a dead-without-verification
 * agent is treated as blocked and evicted/reported rather than redispatched
 * stronger. Both are documented follow-ups, not gaps discovered later.
 *
 * `runBatchSetup` (#561) tries a pool claim first (already warm, mirroring
 * `teardown.ts`'s `poolReturn` — same `npx`-through-`deps.exec` pattern, never
 * a direct in-process `claim()` import, which resolves its git root from
 * `process.cwd()` and would break this module's `deps.repoDir` testability
 * contract); on the cold `git worktree add` path it warms the worktree itself
 * before returning, so a member's first command is never the one that
 * discovers `node_modules` is missing (`env-cold`, `docs/agent-traps.md`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type DispatchApiError, parseDispatchApiError, parseLastToolUse } from '@ai-dossier/core';
import {
  poolOwnsPath,
  readPoolFileConfig,
  resolveProjectDir,
  resolveWarmCommands,
} from '@ai-dossier/worktree-pool';
import {
  ANCHOR_CLOSE_BATCH_STATUSES,
  type AnchorCloseOutcome,
  anchorLedgerBlockers,
  type CommitInBase,
  classifyAnchor,
  closeAnchor,
  type IssueCloseReader,
  membersShippedVerdict,
  openAnchorBatches,
} from './anchor-close';
import {
  type BoundaryCommit,
  commitsStillInEffect,
  hasEarnedFailureEvidence,
  type MemberFootprint,
  type MemberRange,
  memberRanges,
  parseBoundaryCommits,
  parseReverts,
  REVERT_LOG_FORMAT,
  SAFE_REF_RE,
  SHA_RE,
} from './attribution';
import {
  batchFixLogPath,
  batchGateLogPath,
  batchMemberLogPath,
  batchReportLogPath,
  batchTailLogPath,
  buildBatchReportPrompt,
  buildBatchTailPrompt,
  buildMemberPrompt,
  DispatchProfileError,
  fileSizeOrZero,
  journalCmdModelFields,
  KILL_ESCALATION_MS,
  killSlotAgent,
  memberDispatchTier,
  type ResolvedDispatch,
  resolveProfiledDispatch,
  resolveTierSpawn,
  type SpawnDeps,
  wrongProcedureDirective,
} from './dispatch';
import { recordDispatchApiError, resetDispatchApiErrorStreak } from './dispatch-health';
import { projectRootFor, worktreesDirFor } from './dossier-root';
import {
  batchPhaseBlockedReason,
  GIT_OID_RE,
  type GroundTruth,
  type GroundTruthMilestone,
  type IssueCloseTruth,
  isBatchPhaseDone,
  isBatchTailParked,
  isMemberBlocked,
  isMemberComplete,
  issueCloseReader,
  isWrongProcedureMilestone,
  type MergedPrLookup,
  memberBlockedReason,
  type PrTruth,
  prOfMilestone,
  wrongProcedureShippedPr,
} from './groundtruth';
import { type Journal, journalSummary, unitEvent } from './journal';
import {
  advanceNoMergeMechanism,
  NO_MERGE_MECHANISM_REASON,
  parkedWithoutMerger,
} from './merge-mechanism';
import type { SchedStore } from './persist';
import {
  findGatedWorkEvidence,
  firstOccurrence,
  liveIssueClaimRefusal,
  type PreservedWork,
  type PreserveOutcome,
  preservedWorkInstruction,
  preserveWork,
  pushedHeadDate,
  skippedSummary,
} from './preserve';
import type { ExecFn } from './project';
import { batchRank, compareByPriority } from './readiness';
import {
  type BatchSuiteContext,
  type BlockOptions,
  beginAttribution,
  beginFixAttempt,
  blockBatch,
  checkDissolveTrigger,
  createExecMilestonePoster,
  type DissolveOutcome,
  dissolveBatch,
  evictMembers,
  expandEvictionGroups,
  handlePrConflict,
  pruneMemberBranches,
  type RecoveryDeps,
  resolveFixAttempt,
  SUITE_UNREADABLE_REASON,
  type SuiteResult,
} from './recovery';
import { buildSchedRunLogEntry, finalizeRunLogEntry, readDispatchLog } from './run-log';
import { assignToIdleSlot, freeCapacity } from './scheduler';
import {
  advanceStreak,
  allowedBatchTransitions,
  appendEvictions,
  batchMemberUnit,
  CLEARED_ANCHOR_CLOSE_FAILED_FIELDS,
  CLEARED_PR_DETECT_AMBIGUOUS_FIELDS,
  CLEARED_PR_WATCH_FIELDS,
  duplicateEvictionDetail,
  findBatch,
  findEntry,
  isLeftoverMemberRun,
  isPreservedMember,
  memberExitEvidence,
  PARKED_MEMBER_STATUSES,
  PR_DETECT_AMBIGUOUS_REASON,
  parkMember,
  patchBatch,
  patchEntry,
  patchSlot,
  recordedMemberBranch,
  releaseAllBatchSlots,
  releaseBatchMemberSlot,
  releaseBatchSlot,
  slotForBatch,
  slotForBatchMember,
  slotsForBatch,
  tailMembersRefusal,
  transitionBatch,
  transitionIssue,
  transitionSlot,
  UNREVERTED_COMMITS_PREFIX,
  unrevertedRanges,
  validatedMembersOf,
} from './state';
import {
  type FsExists,
  isSafeWorktree,
  listedAsWorktree,
  POOL_ARGS_PREFIX,
  POOL_BIN,
  poolConfirmsReleased,
  poolEntryFor,
  runTeardown,
} from './teardown';
import type {
  AttributionMethod,
  BatchAgentPhase,
  BatchEntry,
  BatchStatus,
  CapabilityGateContext,
  CapabilityGateResult,
  CapOutcome,
  EvictionRecord,
  FixAttemptRecord,
  IssueStatus,
  JournalEventName,
  MemberDispatchMode,
  MemberExitKind,
  MemberRun,
  ModelTier,
  ReviewLevel,
  SchedConfig,
  SchedState,
  SlotEntry,
} from './types';
import {
  IllegalTransitionError,
  LIVE_SLOT_STATUSES,
  resolveDissolvePolicy,
  SchedNotFoundError,
  TERMINAL_BATCH_STATUSES,
  TERMINAL_ISSUE_STATUSES,
} from './types';

// `CapOutcome` moved to `types.ts` (#583, so `BatchEntry.member_gates` can use
// it without an import cycle) — re-exported here so `index.ts`'s existing
// `import { type CapOutcome } from './batch-dispatch'` keeps working.
export type { CapOutcome } from './types';
// #822: `tailMembersRefusal` moved to `state.ts` so `resumeLandedBatch`
// (scheduler.ts) can refuse a resume the tail would refuse again — re-exported
// for the callers that import it from here.
export { tailMembersRefusal };

/** Everything batch dispatch needs from the outside world. */
export interface BatchDispatchDeps {
  /**
   * #1301: the engine was asked to stop. The pass then claims no further
   * batch and starts no further batch arm (each arm can claim, warm, verify or
   * spawn); what it already started finishes or parks at its gate.
   */
  stopRequested?: () => boolean;
  store: SchedStore;
  journal: Journal;
  groundTruth: GroundTruth;
  spawnDeps: SpawnDeps;
  now: () => Date;
  /** Repo root — cwd for `git`/`ai-dossier` calls that are not batch-worktree-scoped. */
  repoDir: string;
  /** Exec for batch git/milestone-CLI operations (never throws — the `ExecFn` contract). */
  exec: ExecFn;
  /**
   * Exec for the cold-path warm-up install/build (#561), on its own budget —
   * a real `npm ci` + build routinely exceeds the git-op timeout `exec` is
   * tuned for. Falls back to `exec` when not supplied (existing callers/tests
   * are unaffected; production wiring should still give this its own longer
   * timeout, e.g. `@ai-dossier/worktree-pool`'s `WARM_COMMAND_TIMEOUT_MS`).
   */
  warmExec?: ExecFn;
  /**
   * Runs the aggregate suite inside a batch worktree; batches never leave
   * `validating` without one. `ctx` (#777) names the batch and its base ref so
   * the runner can hand them to the repo's `gate.batch` capability; optional
   * so runners written before it keep working unchanged.
   */
  runSuite: (worktree: string, ctx?: BatchSuiteContext) => SuiteResult;
  /**
   * Runs one `ai-dossier cap run <capabilityId>` in a batch worktree. Two call
   * sites, different degrade contracts:
   * - the per-member incremental gate (#523 AC2, revised #583): without this
   *   hook, the gate is skipped entirely (the member's own member-cycle run
   *   already attempted this fast path before ever posting `review done`, so
   *   a repo with no manifest loses nothing but the engine's independent
   *   re-check). With the hook: `ok` advances, `task-failed` evicts,
   *   `automation-broken`/`capability-unavailable` BLOCK the batch
   *   (`gate-inconclusive`) rather than silently proceeding — #583 found the
   *   old "proceed on anything but task-failed" policy let a script's own
   *   "I could not run this" signal (a non-zero exit reporting it never
   *   really tested anything) masquerade as either a pass or a real failure.
   * - batch-setup's `worktree.prepare` warm step (#561, `warmColdBatchWorktree`):
   *   unaffected by #583's gate policy change — `undefined`/
   *   `capability-unavailable`/`automation-broken` still fall through to
   *   package-manager detection, and a declared-and-`task-failed` capability
   *   still hard-fails the whole batch setup (a repo that owns its warm-up
   *   should never be silently second-guessed by a fallback underneath it).
   *
   * `ctx` (#1281) names the batch and its integration branch on the member
   * gate (live and recheck); batch-setup's warm step passes none. When
   * `ctx.resumable` (#1303, live member gate only) the runner may return a
   * recorded pass of the same step on the same state instead of running it.
   */
  runCapability?: (
    worktree: string,
    capabilityId: string,
    ctx?: CapabilityGateContext
  ) => CapabilityGateResult;
  fsExists?: FsExists;
  /**
   * Home directory for `~/.dossier/runs.jsonl` (#564) — mirrors `EngineDeps.homeDir`.
   * Undefined defers to `appendSchedRunLog`'s own `os.homedir()` default.
   */
  homeDir?: string;
  /**
   * #768: the `owner/name` repository whose issues are this project's batch
   * anchors and members, verified against the project by the caller
   * (`resolveProjectRepo`). Without it the anchor close and the members-closed
   * reconcile evidence never fire — they never act on whatever repository the
   * cwd resolves to.
   */
  anchorRepo?: string;
}

/** What one `runBatchTick` call did, merged into `engine.ts`'s `TickResult` by the caller. */
export interface BatchTickResult {
  spawned: string[];
  completed: string[];
  parked: string[];
  mergeAccepted: string[];
  failed: string[];
  /** Per-batch exceptions contained so unrelated units can continue this tick (#635). */
  reconciliation_errors: string[];
  /** Issue numbers requeued full-cycle by a dissolve — matches `TickResult.blocked`'s shape. */
  blocked: number[];
}

/**
 * Why a member is being evicted: the `reason` recorded in `evictions[]` and the operator-
 * facing `detail`/`extraKv` journaled alongside it. One object rather than three adjacent
 * positional arguments — `reason` and `detail` are both strings, and transposing them
 * compiles cleanly while writing a prose sentence into the eviction record's `reason`,
 * corrupting exactly the field #613 exists to keep trustworthy.
 */
export interface MemberFailure {
  reason: string;
  detail: string;
  extraKv?: Record<string, string>;
  /**
   * #810: `handed-back` when the member itself posted the terminal hand-back
   * (`blocked` / `review partial` milestone) — parked, never counted toward
   * the dissolve threshold. Absent = an engine-decided eviction.
   */
  kind?: MemberExitKind;
}

function emptyResult(): BatchTickResult {
  return {
    spawned: [],
    completed: [],
    parked: [],
    mergeAccepted: [],
    failed: [],
    reconciliation_errors: [],
    blocked: [],
  };
}

function unit(batchId: string): string {
  return `batch:${batchId}`;
}

/**
 * Sanitize one untrusted string before it lands in persisted state, the
 * journal, or a `sched status` terminal render (CWE-117/150): a milestone
 * `reason=` value originates from a GitHub issue comment (anyone who can
 * comment on a member issue can set it) and `parseMilestoneJson` copies it
 * verbatim with no charset or length bound. Strips control characters
 * (including the ANSI escape prefix) and bounds the length.
 */
function sanitizeUntrustedText(value: string): string {
  return (
    value
      // C0 + DEL + C1 (incl. the single-byte CSI \u009B) and the bidi
      // overrides/isolates (#810: the reason now also renders in `sched status`'s
      // Parked members rows).
      // biome-ignore lint/suspicious/noControlCharactersInRegex: flattening control characters is the point
      .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ')
      .slice(0, 200)
  );
}

/**
 * Journal one event. Loosely-typed `extra`, matching `engine.ts`'s own local
 * `journal()` wrapper — `unitEvent`'s stricter `Omit<JournalEvent, ...>` typing
 * excess-property-checks an inline object literal (e.g. rejecting `pr`, a key
 * `JournalEvent` doesn't declare), where a pre-typed `Record<string, unknown>`
 * value passed through a variable does not.
 */
function journalEvent(
  deps: BatchDispatchDeps,
  event: JournalEventName,
  unitId: string,
  extra: Record<string, unknown> = {}
): void {
  deps.journal.append(unitEvent(event, unitId, extra), deps.now());
}

/**
 * #945: preserve whatever a dead agent left in `worktree` before a respawn
 * reuses it (see `preserve.ts`). Journals the outcome; returns the preserved
 * work for the respawned agent's prompt, or undefined when there was nothing to
 * preserve (clean) or preservation was not possible (failure is journaled, the
 * worktree is untouched either way — the respawn is not made worse by it).
 */
function preserveForRespawn(
  deps: BatchDispatchDeps,
  unitId: string,
  worktree: string,
  now: Date
): PreservedWork | undefined {
  const outcome = preserveWork(deps.exec, { worktree, unit: unitId, now });
  return journalPreserveOutcome(deps, unitId, worktree, outcome);
}

function journalPreserveOutcome(
  deps: BatchDispatchDeps,
  unitId: string,
  worktree: string,
  outcome: PreserveOutcome
): PreservedWork | undefined {
  if (outcome.kind === 'preserved') {
    const w = outcome.work;
    // A REUSED rescue was journaled when it was minted; a respawn loop must not
    // add a line per tick.
    if (!w.reused) {
      const skipped = skippedSummary(w.skipped);
      journalEvent(deps, 'work-preserved', unitId, {
        branch: w.ref,
        worktree,
        detail: `${w.dirty_files} uncommitted file(s) + ${w.unpushed_commits} unpushed commit(s) on head ${w.head} preserved as ${w.sha} at ${w.ref} (${w.pushed ? 'pushed' : w.local_only ? 'local only — includes untracked files, never pushed' : 'NOT pushed — local ref only'})${skipped ? `; ${skipped}` : ''}; the respawned agent is told to resume from it`,
      });
    }
    return w;
  }
  if (outcome.kind === 'failed' && firstOccurrence(deps.journal, `${unitId}|${outcome.reason}`)) {
    journalEvent(deps, 'work-preserve-failed', unitId, {
      worktree,
      detail: `${outcome.reason} — ${outcome.probe.dirty_files} uncommitted file(s), ${outcome.probe.unpushed_commits} unpushed commit(s) left in place in the worktree`,
    });
  }
  return undefined;
}

/**
 * #940 ask 1 + #945: before RESPAWNING a batch tail onto its batch worktree,
 * preserve what the dead tail left there, and refuse the respawn when that
 * includes uncommitted files or a passing DIRTY `gate.batch` run past the last
 * pushed head (`findGatedWorkEvidence`) — the operator decides commit vs
 * discard (`tail-dirty-worktree`, resumable via `sched resume --batch`, which
 * deliberately does not re-run this guard: the operator has looked). Clean or
 * only-unpushed: respawn, told to resume from the rescue ref.
 */
function guardTailRespawn(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  now: Date
): { block: string | null; instruction: string | null } {
  const worktree = batch.worktree;
  if (worktree === null) return { block: null, instruction: null };
  const unitId = unit(batch.id);
  const outcome = preserveWork(deps.exec, { worktree, unit: unitId, now });
  const work = journalPreserveOutcome(deps, unitId, worktree, outcome);
  if (outcome.kind === 'skipped') return { block: null, instruction: null };
  const probe =
    outcome.kind === 'preserved' || outcome.kind === 'failed' || outcome.kind === 'clean'
      ? outcome.probe
      : null;
  if (probe === null) return { block: null, instruction: null };
  const since = pushedHeadDate(deps.exec, worktree);
  const gate =
    since === null
      ? null
      : findGatedWorkEvidence({
          capsFile: path.join(deps.homeDir ?? os.homedir(), '.dossier', 'caps.jsonl'),
          worktree,
          sinceIso: since,
          headTree: headTreeOf(deps, worktree),
          hasLocalWork: probe.dirty_files > 0 || probe.unpushed_commits > 0,
          now,
        });
  // Stray untracked files (logs, scratch) that the rescue deliberately left out must not wedge a
  // respawn: block on tracked changes, on untracked work the rescue captured, or when the
  // state is unknowable (a failed rescue counts everything as dirty).
  const rescuedUntracked = work?.untracked_included ?? 0;
  const dirty =
    outcome.kind === 'failed'
      ? probe.dirty_files > 0
      : probe.tracked_dirty_files > 0 || rescuedUntracked > 0;
  if (dirty || gate !== null) {
    // Its own event: `work-preserved` above already said (once) what was saved, or
    // `work-preserve-failed` said it was not — this line must not claim otherwise.
    journalEvent(deps, 'tail-respawn-refused', unitId, {
      worktree,
      reason: 'tail-dirty-worktree',
      detail: `tail respawn refused: ${probe.dirty_files} uncommitted file(s) at head ${probe.head}${gate ? `; a gate.batch ok row at ${gate.timestamp} ran on a dirty tree newer than the last pushed head` : ''}${work ? `; a rescue exists at ${work.ref} (${work.sha})` : outcome.kind === 'failed' ? '; NO rescue could be made' : ''}. Commit or discard in ${worktree}, then \`sched resume --batch ${batch.id}\``,
    });
    return { block: 'tail-dirty-worktree', instruction: null };
  }
  return { block: null, instruction: work ? preservedWorkInstruction(work) : null };
}

/** HEAD's tree id (for gate-evidence comparison), null when unreadable. */
function headTreeOf(deps: BatchDispatchDeps, worktree: string): string | null {
  const tree = deps.exec('git', ['rev-parse', 'HEAD^{tree}'], worktree);
  return tree === null || tree.trim() === '' ? null : tree.trim();
}

/** Whether the slot's agent is still alive (pid-start-safe: a reused pid reads dead). */
function agentAlive(deps: BatchDispatchDeps, slot: SlotEntry): boolean {
  return slot.pid !== null && deps.spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined);
}

/** #1244: this block originates only in executing's member stop ladder.
 * Keep slots and member runs so normal reconciliation finishes that exact
 * decision, rather than redispatching members or discarding landed work.
 * Liveness and transition share the state lock with dispatch/stop.
 */
export function resumeUnkillableBatch(
  store: SchedStore,
  spawnDeps: Pick<SpawnDeps, 'isAlive'>,
  batchId: string,
  now: Date = new Date()
): { batch: string; outcome: 'resumed'; from: 'agent-unkillable' } {
  return store.withLock((state) => {
    const batch = findBatch(state, batchId);
    if (batch?.status !== 'blocked' || batch.blocked_reason !== 'agent-unkillable') {
      throw new SchedNotFoundError(`Batch ${batchId} is not blocked on agent-unkillable`);
    }
    const live = slotsForBatch(state, batchId).filter(
      (slot) => slot.pid !== null && spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined)
    );
    if (live.length > 0) {
      throw new SchedNotFoundError(
        `Batch ${batchId} still has live agent(s) in slot(s) ${live.map((s) => s.id).join(',')} — wait for them to exit before resuming`
      );
    }
    return {
      state: transitionBatch(state, batchId, 'executing', { blocked_reason: null }, now),
      result: { batch: batchId, outcome: 'resumed' as const, from: 'agent-unkillable' as const },
    };
  });
}

/**
 * Stop the slot's agent if it is still alive (pid-start-safe: a reused pid is
 * never signalled). SIGTERM only — no wait, no escalation. A decision that
 * must not run alongside the agent uses `stopAgentBeforeDeciding` instead,
 * which escalates to SIGKILL (#844).
 */
function killLiveAgent(deps: BatchDispatchDeps, slot: SlotEntry): void {
  killSlotAgent(deps.spawnDeps, slot);
}

/**
 * Read a dead batch dispatch's own log and classify it (#629 AC3) — tail,
 * member, fix and report all reach a `dead` agent the same way (`pid` no
 * longer alive), and every one of them previously treated that exit as a
 * real failure (`tail-agent-exited-unverified`, member eviction,
 * `report-failed`, a red fix-attempt resolution) with no way to tell a
 * confirmed provider API error apart from an agent that actually ran.
 *
 * `offset` fences this read to THIS dispatch's slice, mirroring the
 * per-issue path's `dispatchLogSlice`/`log_offset_at_spawn` (#524): these
 * batch log paths are per-ROLE, not per-dispatch, and opened in append mode
 * (`dispatch.ts`'s `openLogForAppend`), so a byte-0 read would keep
 * classifying a LATER dead exit — one that itself wrote no `result` event at
 * all (killed, OOM, an operator killing the tick — the #629 incident itself)
 * — against a STALE `result` line from an earlier dispatch, permanently
 * suppressing genuine failures and re-arming the pause on every reconcile
 * (#629 review). Each batch spawn function stamps `log_offset_at_spawn` on
 * its slot patch, exactly like the per-issue spawn path already does.
 */
function readDispatchApiError(logFile: string, offset: number): DispatchApiError | null {
  return parseDispatchApiError(readDispatchLog(logFile, offset));
}

/**
 * Classify a dead batch dispatch and, if it is a confirmed provider API
 * error, record it against the shared #505/#629 pause (the same mechanism
 * `engine.ts`'s `completeUnitOrRecover` uses — see `dispatch-health.ts`) and
 * release the slot, all inside ONE lock (a crash between recording and
 * releasing would otherwise leave the counter incremented with the slot
 * still held by a dead pid — #629 review). Returns whether it classified as
 * an API error — the caller's cue to skip its normal failure handling
 * (eviction, `tail-agent-exited-unverified`, `report-failed`, a red
 * fix-attempt resolution) entirely.
 *
 * `release: false` (the fix-agent caller) records without releasing — that
 * caller has its own release a few lines later, after also deciding whether
 * to resolve the fix attempt.
 */
function handleDeadDispatchApiError(
  deps: BatchDispatchDeps,
  batchId: string,
  logFile: string,
  offset: number,
  now: Date,
  options: {
    release?: boolean;
    /** #809: release a slot other than the batch's own (a parallel member's). */
    releaseWith?: (state: SchedState) => SchedState;
  } = {}
): boolean {
  const apiError = readDispatchApiError(logFile, offset);
  if (!apiError) return false;
  deps.store.withLock((s) => {
    let n = recordDispatchApiError(
      (event, unitId, extra) => journalEvent(deps, event, unitId, extra),
      s,
      unit(batchId),
      apiError
    );
    if (options.releaseWith) n = options.releaseWith(n);
    else if (options.release ?? true) n = releaseSlot(n, batchId, now);
    return { state: n, result: undefined };
  });
  return true;
}

/**
 * Last ~500 bytes of a gate's output tail, falling back to the envelope's
 * `reason` when no subprocess ran (#583 AC1/AC3 review: `capability-unavailable`
 * and a failed assumption probe carry no output_tail — `reason` is the only
 * explanation available for those) — journal details stay compact; the full
 * tail lives in the per-gate log file. UTF-8-safe (never splits a multi-byte
 * character) — chars would risk exactly that, hence `Buffer`, matching
 * `cli/src/capability.ts`'s `truncateTailBytes`.
 */
function gateDetailExcerpt(
  outputTail: string | null | undefined,
  reason?: string | null
): string | undefined {
  const text = outputTail || reason;
  if (!text) return undefined;
  const buf = Buffer.from(text, 'utf-8');
  return buf.length > 500 ? buf.subarray(buf.length - 500).toString('utf-8') : text;
}

/** A journal detail with the gate's output excerpt appended when there is one. */
function withExcerpt(message: string, excerpt: string | undefined): string {
  return excerpt ? `${message}: ${excerpt}` : message;
}

/**
 * Which block-the-batch branch a gate result took (#594 AC3). Both an
 * `automation-broken`/`capability-unavailable` result and a `task-failed` the
 * gate could not evidence land on `gate-inconclusive:<cap>`; only the detail
 * distinguishes "the capability is broken" from "the capability claimed a
 * failure it did not prove", and those need different operator responses.
 */
function describeInconclusive(gate: {
  id: string;
  outcome: string;
  outputTail?: string | null;
}): string {
  if (gate.outcome !== 'task-failed') return `reported ${gate.outcome}`;
  const captured = gate.outputTail?.trim();
  return captured
    ? `reported task-failed with no failing-test evidence in its ${Buffer.byteLength(captured, 'utf-8')}-byte capture`
    : 'reported task-failed with an empty capture — no evidence at all';
}

/**
 * The `command timed out after <N>ms` reason shape (#681) — produced ONLY by
 * this repo's own machinery, at exactly two sites: `cli/src/capability.ts`'s
 * `classifySpawnResult` (the capability entry's own `timeout_ms`) and
 * `cli/src/commands/sched.ts`'s `createBatchCapabilityRunner` (the runner's
 * own timeout, `BATCH_SUITE_TIMEOUT_MS` — `spawnSync`'s or, for engine gates
 * since #1233, the tracked launcher's synthetic ETIMEDOUT). The gate classifies on
 * it to tell "the harness needed more time than it was given" (#681 — a
 * statement about DURATION, not about the harness's reliability) apart from a
 * genuine machinery failure (missing tool, broken manifest, evidence-free
 * spawn error), which must keep blocking (#583/#585/#625 rails intact).
 */
const GATE_TIMEOUT_REASON = /^command timed out after \d+ms$/;

function isGateTimeout(gate: { outcome: string; reason?: string | null }): boolean {
  return gate.outcome === 'automation-broken' && GATE_TIMEOUT_REASON.test(gate.reason ?? '');
}

/**
 * A capability that RAN and explicitly declined (#1281): `cap run` reports
 * `capability-unavailable` with the command's own exit code (3), whereas an
 * undeclared / shadow id is `capability-unavailable` with no exit code —
 * nothing ran. A decline is the repo saying "this member needs the full
 * verification, not the focused one", so the member gate skips it and the
 * batch gate (which verifies the union of members) covers it — the same
 * route a timeout takes (#681), never a block.
 */
function isGateDecline(gate: { outcome: string; exitCode?: number | null }): boolean {
  return gate.outcome === 'capability-unavailable' && typeof gate.exitCode === 'number';
}

/**
 * Best-effort per-gate diagnostic log (#583 AC1) — mirrors `appendCapLog`'s
 * never-crash contract: a log-write failure must not interrupt the gate
 * decision itself.
 */
function writeGateLog(
  deps: BatchDispatchDeps,
  batchId: string,
  capabilityId: string,
  issue: number,
  outputTail: string | null | undefined
): void {
  if (!outputTail) return;
  try {
    const logPath = batchGateLogPath(deps.store.runsDir, batchId, capabilityId, issue);
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(logPath, outputTail, { mode: 0o600 });
  } catch {
    // diagnostic only — never fail the gate decision over a log write
  }
}

/**
 * Persist the incremental gate's most recent verdict for a member on
 * `BatchEntry.member_gates` (#583 AC4) — shared by the live gate
 * (`reconcileMemberSlot`) and `sched resume --batch`'s recheck
 * (`resumeBlockedGate`), so a resumed batch's status never shows a stale
 * outcome from before the recheck ran.
 */
function recordMemberGate(
  deps: BatchDispatchDeps,
  batchId: string,
  memberIssue: number,
  gate: { id: string; outcome: CapOutcome; outputTail?: string | null; durationMs?: number | null },
  now: Date
): void {
  deps.store.withLock((s) => {
    const b = findBatch(s, batchId);
    return {
      state: patchBatch(
        s,
        batchId,
        {
          member_gates: {
            ...(b?.member_gates ?? {}),
            [String(memberIssue)]: {
              capability: gate.id,
              outcome: gate.outcome,
              output_tail: gate.outputTail ?? null,
              duration_ms: gate.durationMs ?? null,
              at: now.toISOString(),
            },
          },
        },
        now
      ),
      result: undefined,
    };
  });
}

/**
 * #609: the lookup and the release walk both moved to `state.ts`
 * (`slotForBatch` / `releaseBatchSlot`). They have a second caller that must
 * not disagree with this one — `scheduler.ts`'s `abandonBatch`, which
 * dissolved a batch without releasing its slot and leaked it permanently.
 * These thin aliases keep this module's call sites reading as they did.
 */
function slotFor(state: SchedState, batchId: string): SlotEntry | undefined {
  return slotForBatch(state, batchId);
}

/**
 * Re-apply a state computed OUTSIDE the lock (by `recovery.ts`'s functions,
 * which necessarily shell out — `git revert`, `ai-dossier runstate post` —
 * and so cannot themselves run inside `store.withLock`) onto a FRESHLY
 * loaded state, touching only `batchId`'s own batch record (plus any new
 * half-batches a dissolve split created) and the named issues' queue
 * entries. Anything a concurrent process wrote to `fresh` in the meantime —
 * `sched enqueue`, `sched abandon`, `sched pause` all take the same
 * cross-process lock — survives, where blindly returning `computed` wholesale
 * would have silently clobbered it.
 */
function applyBatchAndIssues(
  fresh: SchedState,
  computed: SchedState,
  batchId: string,
  issues: readonly number[],
  membersBeforeRecovery?: readonly number[]
): SchedState {
  const updatedBatch = computed.batches.find((b) => b.id === batchId);
  const batches = fresh.batches.map((b) => {
    if (b.id !== batchId || !updatedBatch) return b;
    if (!membersBeforeRecovery) return updatedBatch;
    // Recovery runs outside the lock. Retain members admitted while its suite
    // or remediation work was running rather than overwriting them with the
    // recovery snapshot captured before admission.
    const admitted = b.members.filter((member) => !membersBeforeRecovery.includes(member));
    return admitted.length === 0
      ? updatedBatch
      : { ...updatedBatch, members: [...updatedBatch.members, ...admitted] };
  });
  // A `halved` dissolve creates new batch ids (`<id>-a`/`<id>-b`) that exist
  // in `computed` but not yet in `fresh`.
  for (const cb of computed.batches) {
    if (!batches.some((b) => b.id === cb.id)) batches.push(cb);
  }
  const issueSet = new Set(issues);
  const entries = fresh.entries.map((e) => {
    if (!issueSet.has(e.issue)) return e;
    return computed.entries.find((ce) => ce.issue === e.issue) ?? e;
  });
  return { ...fresh, batches, entries };
}

/**
 * #810: land a `dissolveBatch` outcome — the one tail every dissolve caller
 * shares. Re-applies the batch plus every entry the dissolve touched
 * (requeued AND parked — a parked entry left out here would silently revert
 * to its pre-dissolve status). A dissolved batch is torn down; a dissolve
 * REFUSED over validated members (`outcome.blocked`) keeps its worktree for
 * the operator, but its member agents are stopped and its slots released —
 * nothing reconciles a blocked batch's member slots.
 */
function applyDissolveOutcome(
  deps: BatchDispatchDeps,
  batchId: string,
  outcome: DissolveOutcome,
  now: Date,
  membersBeforeRecovery?: readonly number[]
): void {
  deps.store.withLock((s) => ({
    state: applyBatchAndIssues(
      s,
      outcome.state,
      batchId,
      [...outcome.requeued, ...outcome.parked],
      membersBeforeRecovery
    ),
    result: undefined,
  }));
  if (outcome.blocked) {
    stopAndReleaseBlocked(deps, batchId, now);
    return;
  }
  teardownBatch(deps, batchId, now);
}

/** Stop every live agent of a batch that just blocked, and release all its slots (#810). */
function stopAndReleaseBlocked(deps: BatchDispatchDeps, batchId: string, now: Date): void {
  stopRunningMembers(deps, batchId, now);
  deps.store.withLock((s) => ({ state: releaseAllBatchSlots(s, batchId, now), result: undefined }));
}

/**
 * Run the aggregate suite, treating a THROWING runner as a red suite with no
 * failing tests — `recovery.ts`'s own internal `runSuite` wrapper already
 * does this for calls that go through `beginAttribution`/`evictMembers`/etc,
 * but `runValidate`/`reconcileFixSlot` call `deps.runSuite` directly (they
 * need the result before deciding whether to call into `recovery.ts` at
 * all), so an unguarded throw there would propagate out of `runBatchTick`
 * into `tick()`'s own catch — a bare `tick-failed` with no unit id, repeating
 * every reconcile interval forever since nothing about the batch changed.
 */
function safeSuite(deps: BatchDispatchDeps, batch: BatchEntry, worktree: string): SuiteResult {
  const batchId = batch.id;
  try {
    return deps.runSuite(worktree, batchSuiteContext(batch));
  } catch (err) {
    const detail = `suite runner threw: ${(err as Error).message}`;
    journalEvent(deps, 'suite-failed', unit(batchId), { detail });
    // A throw is exactly "no trustworthy report" (#562) — must not default to
    // `readable: true` and look like a parseable report naming zero failures.
    return { ok: false, failing: [], readable: false, detail };
  }
}

/** What the aggregate-suite runner is told about the batch it gates (#777). */
function batchSuiteContext(batch: BatchEntry): BatchSuiteContext {
  return { batchId: batch.id, baseRef: `origin/${batch.base_branch}` };
}

function recoveryDeps(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batch: BatchEntry,
  now: Date
): RecoveryDeps {
  return {
    exec: deps.exec,
    repoDir: batch.worktree ?? deps.repoDir,
    journal: deps.journal,
    postMilestone: createExecMilestonePoster(deps.exec, { repoDir: deps.repoDir }),
    runSuite:
      batch.worktree !== null
        ? () => deps.runSuite(batch.worktree as string, batchSuiteContext(batch))
        : undefined,
    dissolvePolicy: resolveDissolvePolicy(config.dissolve_policy),
    now: () => now,
  };
}

function releaseSlot(state: SchedState, batchId: string, now: Date): SchedState {
  return releaseBatchSlot(state, batchId, now);
}

// --- Batch setup (ready → executing, member 1) ---

/**
 * A pool claim already returns a warm worktree (deps installed, built), so
 * only the cold `git worktree add` path needs its own warm step (#561).
 *
 * Tries `worktree.prepare` via the optional `runCapability` hook first (a
 * repo that declares it in its manifest knows its own warm-up best) — a
 * declared-and-`task-failed` capability hard-fails the whole batch setup
 * (deliberately NOT degrade-not-crash, unlike every other `runCapability`
 * call site in this file: a repo that owns `worktree.prepare` should never
 * be silently second-guessed by falling back underneath it). `undefined`,
 * `capability-unavailable` (no such id declared) AND `automation-broken`
 * (broken manifest, missing tool, timeout — "do not trust the machinery",
 * not "the task failed") all fall through to the generic path below.
 *
 * The generic path reuses `@ai-dossier/worktree-pool`'s package-manager
 * detection, guarded on `package.json` actually being present — `npm
 * install` (and the pnpm/yarn/bun equivalents) hard-fail with no
 * `package.json` at all, so an unguarded call would turn "nothing to warm"
 * into a false failure for every non-Node repo. The guard is bypassed when
 * `.worktree-pool.json` declares explicit `warm_commands` — the escape hatch
 * for a repo whose warm-up isn't `npm install`-shaped at all.
 *
 * Warm commands run on `deps.warmExec ?? deps.exec` — a separate, longer
 * budget than the git/milestone calls `deps.exec` is tuned for (a cold
 * install+build routinely exceeds a git-op timeout; see `BatchDispatchDeps`).
 *
 * Journals `batch-warmup-done`/`batch-warmup-failed` with the elapsed time
 * appended to `detail` either way (satisfying AC1 even on the no-op branch —
 * `JournalEvent` has no dedicated `duration_ms` field).
 */
function warmColdBatchWorktree(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  worktree: string,
  now: Date,
  /** Prefixed onto the journaled detail — e.g. `pool-claim-invalid:` when the cold path was taken because a pool claim returned unusable output, rather than the ordinary "no warm spares" case. */
  poolNote = ''
): { ok: true } | { ok: false; reason: string } {
  const warmStart = deps.now();
  const elapsedMs = () => deps.now().getTime() - warmStart.getTime();
  const fail = (tag: string): { ok: false; reason: string } => {
    deps.journal.append(
      unitEvent('batch-warmup-failed', unit(batch.id), {
        detail: `${poolNote}${tag} ${elapsedMs()}ms`,
      }),
      now
    );
    return { ok: false, reason: `warmup-failed:${tag}` };
  };
  const done = (tag: string): { ok: true } => {
    deps.journal.append(
      unitEvent('batch-warmup-done', unit(batch.id), {
        detail: `${poolNote}${tag} ${elapsedMs()}ms`,
      }),
      now
    );
    return { ok: true };
  };

  const capOutcome = deps.runCapability?.(worktree, 'worktree.prepare')?.outcome;
  if (capOutcome === 'ok') return done('cap:worktree.prepare');
  if (capOutcome === 'task-failed') return fail('cap:worktree.prepare:task-failed');
  // `undefined` (no hook injected) / `capability-unavailable` (not declared)
  // / `automation-broken` (declared but the machinery itself is untrustworthy)
  // all fall through to the generic package-manager path below.

  const fsExists = deps.fsExists ?? ((p: string) => fs.existsSync(p));
  const cfg = readPoolFileConfig(deps.repoDir);
  const projectDir = resolveProjectDir(worktree, cfg.project_subdir);
  // `.worktree-pool.json`'s `project_subdir` is repo config, not attacker
  // input, but a `../`-shaped value would otherwise run install/build
  // OUTSIDE the batch worktree entirely — skip rather than warm the wrong
  // directory (or fail the whole batch over a misconfigured pool file).
  if (projectDir !== worktree && !projectDir.startsWith(worktree + path.sep)) {
    return done('skipped:project-dir-outside-worktree');
  }
  const hasExplicitWarmCommands = (cfg.warm_commands?.length ?? 0) > 0;
  if (!hasExplicitWarmCommands && !fsExists(path.join(projectDir, 'package.json'))) {
    return done('skipped:no-package-json');
  }

  const commands = resolveWarmCommands(projectDir, cfg);
  for (const [i, cmd] of commands.entries()) {
    const [bin, ...args] = cmd;
    if (bin === undefined) return fail(`pm:${i + 1}/${commands.length}:empty-command`);
    if ((deps.warmExec ?? deps.exec)(bin, args, projectDir) === null) {
      return fail(`pm:${i + 1}/${commands.length}:${bin}`);
    }
  }
  const pm = commands[0]?.[0] ?? 'none';
  return done(`pm:${pm}:${commands.length}cmds`);
}

/**
 * `batch/<id>-<YYYYMMDD>` off `base_branch`, and a fresh runstate run id
 * minted against the anchor. The worktree is either a pool claim (already
 * warm) or a cold `git worktree add` that this function then warms itself
 * (#561, see the module doc) — either way, the worktree is warm before this
 * returns `ok: true`. All-or-nothing: any failed step reports the step name
 * and nothing is partially recorded on the batch.
 */
function runBatchSetup(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  now: Date
):
  | { ok: true; branch: string; worktree: string; runId: string; poolClaimed: boolean }
  // `runId`, when the mint step succeeded before a LATER step failed — so the
  // caller can still post the `batch-setup blocked` milestone to a real run
  // id rather than silently skipping the post (a batch without ANY posted
  // milestone is invisible to `sched status`'s operator-facing story).
  | { ok: false; reason: string; runId?: string } {
  if (batch.anchor === null) return { ok: false, reason: 'no-anchor' };
  const date = now.toISOString().slice(0, 10).replaceAll('-', '');
  const branch = `batch/${batch.id}-${date}`;
  const worktree = path.join(worktreesDirFor(deps.repoDir), `batch-${batch.id}-${date}`);
  if (!SAFE_REF_RE.test(branch) || !SAFE_REF_RE.test(batch.base_branch)) {
    return { ok: false, reason: 'invalid-branch-name' };
  }
  // Defense in depth alongside enqueue.ts's `BATCH_ID_RE` (CWE-22): the batch
  // id is enqueue-time-validated against path-hostile characters already, but
  // this is the actual point where it becomes a filesystem path — the same
  // containment check teardown applies on the way OUT must hold on the way IN.
  const root = deps.exec('git', ['rev-parse', '--show-toplevel'], deps.repoDir) ?? deps.repoDir;
  if (!isSafeBatchWorktree(deps, root, worktree)) {
    return { ok: false, reason: 'invalid-worktree-path' };
  }

  const runId = deps.exec(
    'ai-dossier',
    ['runstate', 'mint', '--issue', String(batch.anchor)],
    deps.repoDir
  );
  if (runId === null || runId.trim() === '') return { ok: false, reason: 'runstate-mint-failed' };
  const mintedRunId = runId.trim();

  // Pool claim first — a claimed worktree is already warm by construction, so
  // no separate warm step runs for it (AC2). `claim()` itself never pushes
  // the branch (mirrors setup-issue-workflow's per-issue pool-claim step),
  // so that still happens here on success.
  const claimed = deps.exec(
    POOL_BIN,
    [...POOL_ARGS_PREFIX, 'claim', '--issue', String(batch.anchor), '--branch', branch],
    deps.repoDir
  );
  const claimedWorktree = claimed?.trim();
  // Same hardening `teardown.ts`'s destructive sinks apply to a worktree path
  // (no NUL/newline, no unresolved `..`) — this one is our own CLI's stdout,
  // not attacker input, but garbage here would otherwise be trusted verbatim
  // as `BatchEntry.worktree` and used as a spawn/exec cwd for every member.
  const claimIsUsable =
    !!claimedWorktree &&
    !claimedWorktree.includes('\0') &&
    !claimedWorktree.includes('\n') &&
    path.isAbsolute(claimedWorktree) &&
    path.resolve(claimedWorktree) === claimedWorktree &&
    (deps.fsExists ?? ((p: string) => fs.existsSync(p)))(claimedWorktree);
  if (claimedWorktree && claimIsUsable) {
    if (deps.exec('git', ['push', '-u', 'origin', '--', branch], claimedWorktree) === null) {
      // Return the claim rather than leaking a permanently `assigned` pool
      // entry nothing else will ever reference — `BatchEntry` only records
      // `worktree`/`pool_claimed` on the `ok: true` path below.
      deps.exec(
        POOL_BIN,
        [...POOL_ARGS_PREFIX, 'return', '--path', claimedWorktree, '--json'],
        deps.repoDir
      );
      return { ok: false, reason: 'branch-push-failed', runId: mintedRunId };
    }
    return { ok: true, branch, worktree: claimedWorktree, runId: mintedRunId, poolClaimed: true };
  }
  // A non-null, non-empty, unusable claim response (rather than a plain "no
  // warm spares" null/empty) is unusual enough to note on the batch that
  // otherwise cold-builds silently.
  const poolNote = claimedWorktree ? 'pool-claim-invalid:' : '';

  if (deps.exec('git', ['fetch', 'origin', '--', batch.base_branch], deps.repoDir) === null) {
    return { ok: false, reason: 'fetch-failed', runId: mintedRunId };
  }
  if (deps.exec('git', ['branch', branch, `origin/${batch.base_branch}`], deps.repoDir) === null) {
    return { ok: false, reason: 'branch-create-failed', runId: mintedRunId };
  }
  if (deps.exec('git', ['push', '-u', 'origin', '--', branch], deps.repoDir) === null) {
    return { ok: false, reason: 'branch-push-failed', runId: mintedRunId };
  }
  if (deps.exec('git', ['worktree', 'add', '--', worktree, branch], deps.repoDir) === null) {
    return { ok: false, reason: 'worktree-add-failed', runId: mintedRunId };
  }
  const warmed = warmColdBatchWorktree(deps, batch, worktree, now, poolNote);
  if (!warmed.ok) {
    // Restore the "all-or-nothing" contract this function documents: a warm
    // failure otherwise leaves the branch pushed and the worktree on disk,
    // so the NEXT tick's retry dies at `branch-create-failed` forever
    // instead of ever reaching warm-up again. Best-effort — a failed cleanup
    // here just means the next retry's `worktree-add-failed`/`branch-create-failed`
    // surfaces the leftover instead, no worse than before this cleanup existed.
    deps.exec('git', ['worktree', 'remove', '--force', '--', worktree], deps.repoDir);
    deps.exec('git', ['branch', '-D', branch], deps.repoDir);
    deps.exec('git', ['push', 'origin', '--delete', branch], deps.repoDir);
    return { ok: false, reason: warmed.reason, runId: mintedRunId };
  }
  return { ok: true, branch, worktree, runId: mintedRunId, poolClaimed: false };
}

// --- Member worktrees (#677, RFC-0001 §J.3) ---

/**
 * The current member's own branch: `batch/<id>-m<n>-<issue>` (#677) — member
 * index and issue both in the name, and deterministic from persisted state,
 * so a takeover redispatch, a `sched resume --batch` recheck, and teardown
 * all re-derive the same string without a lookup table. Distinct from the
 * integration branch (`batch/<id>-<date>`): the member commits here, the
 * scheduler lands it there.
 */
export function memberBranchFor(batchId: string, memberIndex: number, issue: number): string {
  return `batch/${batchId}-m${memberIndex}-${issue}`;
}

/**
 * Containment for a batch/member worktree: under the git toplevel's worktree
 * roots (`isSafeWorktree`) OR under the `.dossier/` project root's — the root
 * `worktreesDirFor` builds paths from (#759), which in a nested layout
 * (`.dossier/` above the checkout) is not the git toplevel.
 */
function isSafeBatchWorktree(deps: BatchDispatchDeps, gitRoot: string, worktree: string): boolean {
  return (
    isSafeWorktree(path.resolve(gitRoot), worktree) ||
    isSafeWorktree(projectRootFor(deps.repoDir), worktree)
  );
}

/** The worktree path a cold member-worktree prep creates for one member. */
function memberWorktreePathFor(
  deps: BatchDispatchDeps,
  batchId: string,
  memberIndex: number,
  issue: number
): string {
  return path.join(worktreesDirFor(deps.repoDir), `batch-${batchId}-m${memberIndex}-${issue}`);
}

/** What {@link prepareMemberWorktree} hands the spawn site. */
interface MemberWorktree {
  branch: string;
  worktree: string;
  poolClaimed: boolean;
  /** #945: work the previous agent left in this (reused) worktree, preserved before the respawn. */
  preserved?: PreservedWork;
}

/**
 * Prepare the CURRENT member's own worktree and branch (#677, AC5): a
 * worktree whose checked-out branch is `memberBranchFor(...)` created OFF the
 * integration branch, warm before the member's first command, and pushed so
 * the member agent can commit and push to it — `member-cycle`'s Step 0
 * preconditions (inside a worktree, on YOUR member branch, clean, env warm).
 * The agent never creates either; a prompt change without this preparation
 * fails every member on precondition 2 (the reason #677 exists).
 *
 * Pool claim first — warm by construction, mirroring `runBatchSetup`. A pool
 * spare sits on the default branch, so the claimed tree is re-pointed at the
 * member branch off the INTEGRATION branch (`git checkout -B` against the
 * `origin/<integration>` ref `runBatchSetup`'s push already created
 * repo-wide); checkout preserves the installed `node_modules`. Cold fallback:
 * `git worktree add` at the integration branch tip + `warmColdBatchWorktree`
 * (#561 — a cold member is an evicted member).
 *
 * An on-disk worktree for the SAME member is reused as-is (takeover
 * redispatch, api-error hold retry): the branch is already checked out, the
 * tree already warm, and a takeover agent resumes in place — possibly dirty,
 * which is the parent's state to reason about, not something to reset.
 *
 * All-or-nothing like `runBatchSetup`; the exec calls run OUTSIDE any store
 * lock (the caller's contract), with results landed as pure data.
 */
/**
 * The pool CLI's stdout hardening shared by `runBatchSetup` and the member
 * prep (no NUL/newline, absolute, resolved, on disk) — our own CLI's
 * output, but garbage would otherwise be trusted as a `BatchEntry`
 * worktree path and used as a spawn/exec cwd.
 */
function usablePoolClaim(deps: BatchDispatchDeps, w: string | undefined): w is string {
  return (
    !!w &&
    !w.includes('\0') &&
    !w.includes('\n') &&
    path.isAbsolute(w) &&
    path.resolve(w) === w &&
    (deps.fsExists ?? ((p: string) => fs.existsSync(p)))(w)
  );
}

/**
 * The path of a worktree, other than the repo's own or the batch's, that has
 * `branch` checked out — an earlier prep's pool claim orphaned by an engine
 * exit before its run was recorded (#815). `null` when there is none. Member
 * branch names are unique per batch/index/issue, so a match can only be this
 * member's own leftover.
 */
function orphanedMemberClaim(
  deps: BatchDispatchDeps,
  root: string,
  batch: BatchEntry,
  branch: string
): string | null {
  const listing = deps.exec('git', ['worktree', 'list', '--porcelain'], deps.repoDir);
  if (listing === null) return null;
  let current: string | null = null;
  for (const line of listing.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length).trim();
    else if (line.trim() === `branch refs/heads/${branch}` && current !== null) {
      const candidate = current;
      if (candidate === root || candidate === batch.worktree) return null;
      return usablePoolClaim(deps, candidate) ? candidate : null;
    }
  }
  return null;
}

function prepareMemberWorktree(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  memberIndex: number,
  issue: number,
  now: Date
): ({ ok: true } & MemberWorktree) | { ok: false; reason: string } {
  if (batch.branch === null) return { ok: false, reason: 'no-integration-branch' };
  const branch = memberBranchFor(batch.id, memberIndex, issue);
  const worktree = memberWorktreePathFor(deps, batch.id, memberIndex, issue);
  if (!SAFE_REF_RE.test(branch)) return { ok: false, reason: 'invalid-member-branch-name' };
  const fsExists = deps.fsExists ?? ((p: string) => fs.existsSync(p));
  const root = deps.exec('git', ['rev-parse', '--show-toplevel'], deps.repoDir) ?? deps.repoDir;
  if (!isSafeBatchWorktree(deps, root, worktree)) {
    return { ok: false, reason: 'invalid-member-worktree-path' };
  }

  // All-or-nothing rollback for the cold path (same contract as
  // `runBatchSetup`): a warm or push failure otherwise leaves a cold
  // worktree the NEXT retry's exists-check reuses forever cold — exactly
  // the env-cold eviction #561 removed.
  const rollbackColdPrep = () => {
    deps.exec('git', ['worktree', 'remove', '--force', '--', worktree], deps.repoDir);
    deps.exec('git', ['branch', '-D', branch], deps.repoDir);
  };

  const exists = fsExists(worktree);
  if (exists) {
    // Crash-window reuse: the derived-path tree exists on disk but the
    // spawn never landed (fields null) — OR a pool-claimed tree whose
    // directory name equals the derived slug (the pool renames claims to
    // the branch slug, so a pool tree CAN sit at the derived path; the
    // persisted `member_pool_claimed` is the only record of which). In
    // either case the on-disk tree wins: reuse it rather than re-branching.
    // #632: fires once per crash window, not per tick — the call sites run
    // at spawn time (a transition point), and `claimMemberResolution`
    // gates the member advance; the capacity pre-check in
    // `spawnMemberContinuation` keeps the wedge path from re-entering
    // while no slot is free.
    deps.journal.append(
      unitEvent('member-worktree-reused', unit(batch.id), {
        issue,
        detail: worktree,
      }),
      now
    );
    return {
      ok: true,
      branch: batch.member_branch ?? branch,
      worktree: batch.member_worktree ?? worktree,
      poolClaimed: batch.member_pool_claimed,
    };
  }

  // #815: a prior prep that died between its pool claim and the run record
  // left the claim checked out on THIS member's branch at a pool path that is
  // not re-derivable (the pool renames the claim to the branch slug). Claiming
  // again would take a SECOND tree, and `checkout -B` would then fail because
  // the branch is checked out in the orphan — an eviction over a blip. No run
  // was recorded, so no agent ever started in it: take the orphan over and
  // re-point it exactly like a fresh claim.
  const orphan = orphanedMemberClaim(deps, root, batch, branch);
  const claimed =
    orphan ??
    deps.exec(
      POOL_BIN,
      [...POOL_ARGS_PREFIX, 'claim', '--issue', String(issue), '--branch', branch],
      deps.repoDir
    );
  if (orphan !== null) {
    deps.journal.append(
      unitEvent('member-claim-reused', unit(batch.id), {
        issue,
        detail: `${orphan} — a pool claim on ${branch} that no run recorded (engine exit mid-prep)`,
      }),
      now
    );
  }
  const claimedWorktree = claimed?.trim();
  if (claimedWorktree && usablePoolClaim(deps, claimedWorktree)) {
    // Re-point the warm spare at the member branch off the integration
    // branch — `origin/<integration>` exists repo-wide (runBatchSetup pushed
    // it), and `checkout -B` preserves the installed node_modules.
    if (
      deps.exec('git', ['checkout', '-B', branch, `origin/${batch.branch}`], claimedWorktree) ===
      null
    ) {
      deps.exec(
        POOL_BIN,
        [...POOL_ARGS_PREFIX, 'return', '--path', claimedWorktree, '--json'],
        deps.repoDir
      );
      return { ok: false, reason: 'member-branch-checkout-failed' };
    }
    if (deps.exec('git', ['push', '-u', 'origin', '--', branch], claimedWorktree) === null) {
      deps.exec(
        POOL_BIN,
        [...POOL_ARGS_PREFIX, 'return', '--path', claimedWorktree, '--json'],
        deps.repoDir
      );
      return { ok: false, reason: 'member-branch-push-failed' };
    }
    return { ok: true, branch, worktree: claimedWorktree, poolClaimed: true };
  }
  const poolNote = claimedWorktree ? 'pool-claim-invalid:' : '';

  const added =
    deps.exec(
      'git',
      ['worktree', 'add', '-b', branch, worktree, batch.branch as string],
      deps.repoDir
    ) !== null;
  if (!added) {
    // Self-heal the crash window a teardown died in (branch kept, tree
    // gone): `worktree add -b` fails while the stale branch exists. The
    // member branch is disposable by construction — a member whose branch
    // still matters is CURRENT, and a current member's tree is reused by
    // the exists-check above, never re-added. Force-delete the stale ref
    // and retry the add once.
    if (deps.exec('git', ['branch', '-D', branch], deps.repoDir) === null) {
      return { ok: false, reason: 'member-worktree-add-failed' };
    }
    if (
      deps.exec(
        'git',
        ['worktree', 'add', '-b', branch, worktree, batch.branch as string],
        deps.repoDir
      ) === null
    ) {
      return { ok: false, reason: 'member-worktree-add-failed' };
    }
  }
  const warmed = warmColdBatchWorktree(deps, batch, worktree, now, poolNote);
  if (!warmed.ok) {
    rollbackColdPrep();
    return { ok: false, reason: warmed.reason };
  }
  if (deps.exec('git', ['push', '-u', 'origin', '--', branch], worktree) === null) {
    rollbackColdPrep();
    return { ok: false, reason: 'member-branch-push-failed' };
  }
  return { ok: true, branch, worktree, poolClaimed: false };
}

/**
 * Land the CURRENT member's work on the integration branch (#677, §J.3: "a
 * member lands its commit onto the integration branch when its own
 * verification passes"): `git merge --ff-only <member_branch>` in the shared
 * batch worktree (which holds the integration branch), then push.
 *
 * Fast-forward is always available under the SERIAL dispatch model — only
 * the member moved its branch since it was cut, and nothing else moves the
 * integration branch mid-`executing` (fix agents only run from the
 * post-last-member aggregate validation). A failed merge therefore means the
 * serial invariant broke, not a conflict to resolve: the batch BLOCKS for an
 * operator instead of silently merging or reverting. Linear history is also
 * what `boundaryCommits`/`memberRanges` attribution expects — the member's
 * `(#<issue>)`-trailed subjects stay first-parent-readable after the landing.
 */
function landMemberBranch(
  deps: BatchDispatchDeps,
  batchId: string,
  now: Date
): { ok: true } | { ok: false; reason: string } {
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.worktree === null || batch.branch === null || batch.member_branch === null) {
    return { ok: true };
  }
  const memberIssue = batch.members[batch.executing_member - 1];
  // #677 review (defense in depth, matching `branchMergedIntoBase`'s bar):
  // the persisted ref reaches git argv below — re-validate its shape.
  if (!SAFE_REF_RE.test(batch.member_branch) || !SAFE_REF_RE.test(batch.branch)) {
    journalEvent(deps, 'landing-failed', unit(batchId), {
      issue: memberIssue,
      reason: 'invalid-branch-name',
      detail: `persisted member/integration branch failed SAFE_REF_RE: ${batch.member_branch} → ${batch.branch}`,
    });
    return { ok: false, reason: 'invalid-branch-name' };
  }
  return fastForwardOntoIntegration(deps, {
    batchId,
    issue: memberIssue,
    memberBranch: batch.member_branch,
    integrationBranch: batch.branch,
    worktree: batch.worktree,
    now,
    mergeFailedDetail: 'serial-landing invariant broken; blocking for an operator',
    landedDetail: `${batch.member_branch} fast-forwarded onto ${batch.branch}`,
  });
}

/**
 * The tail every landing shares (#815 — serial `landMemberBranch` and
 * parallel `landParallelRun` once each carried a copy): `git merge --ff-only
 * <member branch>` in the shared batch worktree (which holds the integration
 * branch), push the integration branch, journal `member-landed`. Both steps
 * are idempotent, so re-running it after a partial failure (merged locally,
 * push failed) is safe. A failure journals `landing-failed` with its reason
 * and returns it; the caller decides whether that blocks or retries.
 */
function fastForwardOntoIntegration(
  deps: BatchDispatchDeps,
  land: {
    batchId: string;
    issue: number;
    memberBranch: string;
    integrationBranch: string;
    /** The batch worktree, holding the integration branch. */
    worktree: string;
    now: Date;
    /** Tail of the `landing-merge-failed` detail — what the failure means for this rail. */
    mergeFailedDetail: string;
    landedDetail: string;
  }
): { ok: true } | { ok: false; reason: string } {
  const failed = (reason: string, detail: string): { ok: false; reason: string } => {
    journalEvent(deps, 'landing-failed', unit(land.batchId), {
      issue: land.issue,
      reason,
      detail,
    });
    return { ok: false, reason };
  };
  if (deps.exec('git', ['merge', '--ff-only', land.memberBranch], land.worktree) === null) {
    return failed(
      'landing-merge-failed',
      `git merge --ff-only ${land.memberBranch} into ${land.integrationBranch} failed — ${land.mergeFailedDetail}`
    );
  }
  if (deps.exec('git', ['push', 'origin', '--', land.integrationBranch], land.worktree) === null) {
    return failed(
      'landing-push-failed',
      `landed ${land.memberBranch} on ${land.integrationBranch} locally but the push failed — blocking so origin stays the durable copy`
    );
  }
  deps.journal.append(
    unitEvent('member-landed', unit(land.batchId), {
      issue: land.issue,
      detail: land.landedDetail,
    }),
    land.now
  );
  return { ok: true };
}

/**
 * Tear the CURRENT member's worktree down and clear the member fields
 * (#677): pool-claimed trees are RETURNED to the pool (a raw remove leaves a
 * dangling pool entry — the corrupted-entry state `worktree-pool status`
 * reports), cold trees are removed. The member branch is deleted locally —
 * `-d` after a landing (fully merged into the integration branch), `-D` on
 * the eviction path (its commits never landed; since #810 the parked entry
 * records the branch and an operator requeue continues from the REMOTE copy).
 * The REMOTE member branch is never deleted here (#840): on eviction the
 * pushed sha is the evicted work's only recoverable copy, and after a landing
 * it is what a later aggregate-suite eviction parks the member on. Batch
 * teardown deletes it once the batch ships or dissolves
 * (`deleteMemberBranches`).
 *
 * Best-effort and idempotent: null fields are a no-op, and a failed cleanup
 * journals `teardown-failed` rather than throwing into the caller's
 * advance/dissolve path.
 */
function teardownMemberWorktree(
  deps: BatchDispatchDeps,
  batchId: string,
  now: Date,
  /** Whether the member's branch was ff-landed onto the integration branch. Passed explicitly by the callers that KNOW — deriving it from `batch.ranges` would silently force-delete a merged branch if a caller ever reached teardown after the member pointer advanced. */
  landed: boolean
): SerialTreeTeardown | null {
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.member_worktree === null) return null;
  const worktree = batch.member_worktree;
  const branch = batch.member_branch;
  // #677 review (defense in depth, matching `branchMergedIntoBase`'s bar):
  // persisted state reaches git argv here — re-validate the ref shape before
  // interpolating it.
  if (branch !== null && !SAFE_REF_RE.test(branch)) {
    journalEvent(deps, 'teardown-failed', unit(batchId), {
      cleanup: 'failed-invalid-branch-name',
      detail: branch,
    });
    return { path: worktree, cleared: false };
  }
  // Nulls first — clear the fields BEFORE the exec so a crash mid-teardown
  // doesn't retry into a half-cleaned tree (the re-derived path is
  // deterministic if a leftover does survive).
  deps.store.withLock((s) => {
    const b = findBatch(s, batchId);
    if (!b) return { state: s, result: undefined };
    return {
      state: patchBatch(
        s,
        batchId,
        { member_branch: null, member_worktree: null, member_pool_claimed: false },
        now
      ),
      result: undefined,
    };
  });
  const cleared = teardownMemberTree(
    deps,
    batchId,
    { worktree, branch, poolClaimed: batch.member_pool_claimed === true },
    landed,
    batch.members[batch.executing_member - 1],
    batch.executing_member
  );
  return { path: worktree, cleared };
}

/** #855: the `teardown-failed` tail for a member tree that stays on disk. */
const TREE_LEFT_FOR_OPERATOR =
  'tree left on disk for the operator and NOT retried (it may hold work); verify current ownership before removal or guarded pool return (`return-assigned`) — `sched status` names it';

/**
 * What `teardownMemberWorktree` did with the serial-field tree (#855): its
 * path, and whether the teardown verifiably landed — so a parallel batch's
 * run for the same tree records the real outcome instead of assuming one.
 */
interface SerialTreeTeardown {
  path: string;
  cleared: boolean;
}

/**
 * The exec half of a member teardown, shared by the serial rail
 * (`teardownMemberWorktree`, which first clears the batch's member fields) and
 * the parallel rail (#809: `evictParallelMember`, `advanceParallelBatch`,
 * `teardownParallelRuns`). See
 * `teardownMemberWorktree` for the landed/evicted branch policy.
 *
 * Returns whether the TREE is verifiably gone (#855) — `runTeardown` reports
 * `done` only after the path is gone and unlisted, or the pool's self-check
 * reports the entry returned. A failed branch delete after that does not
 * un-clear the tree. Journals exactly one line per call; a failed tree is
 * never re-attempted by any caller, so the line says what the operator does.
 */
function teardownMemberTree(
  deps: BatchDispatchDeps,
  batchId: string,
  tree: { worktree: string; branch: string | null; poolClaimed: boolean },
  landed: boolean,
  /** The member whose tree this is — named in the journal line. */
  issue: number | undefined,
  index: number
): boolean {
  const { worktree, branch } = tree;
  const context = {
    ...(issue !== undefined ? { issue } : {}),
    worktree,
  };
  if (issue === undefined || branch === null || branch !== memberBranchFor(batchId, index, issue)) {
    journalEvent(deps, 'teardown-failed', unit(batchId), {
      ...context,
      cleanup: 'failed-invalid-worktree',
      detail: `member identity mismatch — ${TREE_LEFT_FOR_OPERATOR}`,
    });
    return false;
  }
  if (branch !== null && !SAFE_REF_RE.test(branch)) {
    journalEvent(deps, 'teardown-failed', unit(batchId), {
      ...context,
      cleanup: 'failed-invalid-branch-name',
      detail: `${branch} — ${TREE_LEFT_FOR_OPERATOR}`,
    });
    return false;
  }
  // Route through `runTeardown` for the same guarantees `teardownBatch`
  // gets: pool returns are verify-first idempotent and refuse to claim
  // success unless the pool's own self-check reports the entry `warm`;
  // cold removes post-verify the path is gone and unlisted.
  const t = runTeardown(
    deps.exec,
    deps.repoDir,
    { worktree, poolClaimed: tree.poolClaimed, branch },
    deps.fsExists,
    {
      issue,
      branch,
      refusal: () =>
        memberOwnershipRefusal(deps, batchId, { worktree, branch, issue }, tree.poolClaimed),
    }
  );
  const treeCleared = !t.cleanup.startsWith('failed');
  let branchCleanup = 'skipped';
  if (!tree.poolClaimed && treeCleared && !t.alreadyCleared) {
    // `-d` refuses an unmerged branch; the eviction path forces it
    // deliberately (see doc). Run from repoDir — the worktree is gone.
    const flag = landed ? '-d' : '-D';
    branchCleanup =
      deps.exec('git', ['branch', flag, branch], deps.repoDir) === null
        ? `failed-branch-delete-${flag}`
        : `branch-deleted-${flag}`;
  }
  const failed = !treeCleared || branchCleanup.startsWith('failed');
  journalEvent(deps, failed ? 'teardown-failed' : 'member-worktree-torn-down', unit(batchId), {
    ...context,
    cleanup: t.cleanup,
    branch_cleanup: branchCleanup,
    detail: treeCleared ? t.detail : `${t.detail} — ${TREE_LEFT_FOR_OPERATOR}`,
  });
  return treeCleared;
}

/**
 * The shared "block the batch for an operator" tail (#677 review — the same
 * load → `recoveryDeps` → `blockBatch` → re-apply sequence
 * `runValidate`'s suite-unreadable path and `runIncrementalGate`'s
 * inconclusive path each grew): releases nothing itself — callers release
 * their own slot first — and always reports the unit under `failed`.
 */
function blockBatchForOperator(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  opts: BlockOptions,
  now: Date,
  result: BatchTickResult
): void {
  const stateNow = deps.store.load();
  const fresh = findBatch(stateNow, batchId);
  if (!fresh) return;
  const blocked = blockBatch(stateNow, batchId, opts, recoveryDeps(deps, config, fresh, now));
  deps.store.withLock((s) => ({
    state: applyBatchAndIssues(s, blocked.state, batchId, []),
    result: undefined,
  }));
  result.failed.push(unit(batchId));
}

/**
 * Block the batch on a mechanical landing failure (#677): release the slot,
 * persist `blocked_reason`, and journal — the same operator-inspection path
 * `suite-unreadable` uses. The member's work is safe (its branch is pushed);
 * only the integration step failed.
 */
function blockLandingFailure(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batch: BatchEntry,
  reason: string,
  now: Date,
  result: BatchTickResult
): void {
  deps.store.withLock((s) => ({ state: releaseSlot(s, batch.id, now), result: undefined }));
  blockBatchForOperator(deps, config, batch.id, { reason }, now, result);
}

/**
 * Spawn one SERIAL batch member's member-cycle agent (#677) into the slot a
 * prior member (or batch-setup) just released — each member in its OWN
 * worktree off the integration branch. Parallel batches (#809) spawn through
 * `spawnParallelMembers` instead, one slot per member. Prepared by
 * {@link prepareMemberWorktree} at the spawn site (outside the lock); this
 * function only patches state and spawns.
 */
/**
 * Drive a member's `QueueEntry` through the D.1 slot-line states it must pass
 * through before `shipped-in-batch` becomes a legal edge (`validated` is the
 * only state that transitions there) — `classified → batched → waiting →
 * in-work`, each a no-op waypoint from the batch's perspective (the real
 * waiting/working happens at BATCH granularity), applied idempotently so a
 * member already past a given waypoint is left alone.
 */
function advanceMemberToInWork(state: SchedState, memberIssue: number, now: Date): SchedState {
  let next = state;
  const chain: Array<[from: string, to: 'classified' | 'batched' | 'waiting' | 'in-work']> = [
    ['queued', 'classified'],
    ['classified', 'batched'],
    ['batched', 'waiting'],
    ['waiting', 'in-work'],
  ];
  for (const [from, to] of chain) {
    if (findEntry(next, memberIssue)?.status === from) {
      next = transitionIssue(next, memberIssue, to, {}, now);
    }
  }
  return next;
}

/** The completion half of the same chain: `in-work → committed → validated` (see `advanceMemberToInWork`). */
function advanceMemberToValidated(state: SchedState, memberIssue: number, now: Date): SchedState {
  let next = state;
  const chain: Array<[from: string, to: 'committed' | 'validated']> = [
    ['in-work', 'committed'],
    ['committed', 'validated'],
  ];
  for (const [from, to] of chain) {
    if (findEntry(next, memberIssue)?.status === from) {
      next = transitionIssue(next, memberIssue, to, {}, now);
    }
  }
  return next;
}

function spawnMember(
  deps: BatchDispatchDeps,
  dispatch: ResolvedDispatch,
  state: SchedState,
  slot: SlotEntry,
  batchId: string,
  now: Date,
  result: BatchTickResult,
  member: MemberWorktree
): SchedState {
  const batch = findBatch(state, batchId);
  const memberIssue = batch?.members[(batch?.executing_member ?? 0) - 1];
  if (batch && memberIssue === undefined) {
    journalEvent(deps, 'unit-failed', unit(batchId), {
      reason: 'no-member',
      detail: `spawnMember: executing_member ${batch.executing_member} has no member issue`,
    });
    return releaseSlot(state, batchId, now);
  }
  const spawned = spawnMemberAgent(deps, dispatch, state, slot, batchId, now, result, {
    index: batch?.executing_member ?? 0,
    issue: memberIssue ?? 0,
    member,
    unitId: unit(batchId),
    release: (s) => releaseSlot(s, batchId, now),
  });
  if (!spawned.ok) return spawned.state;
  // #677: persist the member's worktree context — a takeover redispatch or a
  // `sched resume --batch` recheck after an engine restart must land in the
  // SAME worktree/branch this prompt names, not re-derive (or worse,
  // re-create) it.
  return patchBatch(
    spawned.state,
    batchId,
    {
      member_branch: member.branch,
      member_worktree: member.worktree,
      member_pool_claimed: member.poolClaimed,
    },
    now
  );
}

/**
 * Spawn ONE member's member-cycle agent into `slot` — the shared core of the
 * serial rail (`spawnMember`, the batch's own slot) and the parallel rail
 * (`spawnParallelMembers`, #809: the member's own `batch:<id>#<issue>` slot).
 * Patches the slot and the member's queue entry; the caller persists its own
 * member context. On failure the slot is released through `target.release`.
 */
function spawnMemberAgent(
  deps: BatchDispatchDeps,
  dispatch: ResolvedDispatch,
  state: SchedState,
  slot: SlotEntry,
  batchId: string,
  now: Date,
  result: BatchTickResult,
  target: {
    index: number;
    issue: number;
    member: MemberWorktree;
    /** What `result.spawned`/`failed` report — the batch unit (serial) or the member unit (parallel). */
    unitId: string;
    release: (s: SchedState) => SchedState;
  }
): { ok: boolean; state: SchedState } {
  const batch = findBatch(state, batchId);
  if (!batch || batch.worktree === null || batch.branch === null) {
    // A leaked `assigned` slot with `pid: null` is invisible to `dead`
    // detection (nothing ever kills/reclaims it) — release it here rather
    // than leaving the batch permanently down one slot of capacity.
    journalEvent(deps, 'unit-failed', unit(batchId), {
      reason: 'no-worktree',
      detail: 'spawnMember: batch has no worktree/branch — batch-setup has not landed',
    });
    return { ok: false, state: target.release(state) };
  }
  const memberIssue = target.issue;
  // #778: the batch rail's spawn choke point (fresh, `recovering` respawn and
  // continuation all land here). A member's issue stays OPEN until its batch PR
  // merges, so a CLOSED one was shipped or abandoned elsewhere — re-running it
  // burns a slot on finished work. Decision: FLAG (same `stale_closed_at` /
  // `stale-closed` model as the cycle rail, #776) rather than evict. Evicting
  // would requeue the member as a full cycle, which is exactly the re-run this
  // guards against, and dissolves batch structure on what may be a wrong
  // reading; a flag holds the member for `sched stop --issue N` and `sched
  // status`. gh unreachable reads "not closed" (nothing is killed on a blip),
  // and an already-flagged member skips the read and stays held.
  const memberFlag = findEntry(state, memberIssue)?.stale_closed_at ?? null;
  if (memberFlag !== null || deps.groundTruth.issueClosed(memberIssue)) {
    let held = state;
    const release = `sched stop --issue ${memberIssue}`;
    if (memberFlag === null) {
      journalEvent(deps, 'stale-closed', unit(batchId), {
        issue: memberIssue,
        detail: `member issue #${memberIssue} is closed — will not spawn it; release it with \`${release}\``,
      });
      held = patchEntry(
        state,
        memberIssue,
        { stale_closed_at: now.toISOString(), stale_closed_ticks: 1 },
        now,
        false
      );
    } else {
      // #900: the hold is a stall, not a one-off — count it and re-announce on
      // the shared streak cadence (#638) so journal alerting keeps seeing it.
      // The streak starts at the flag time, so it is never "changed".
      const entry = findEntry(state, memberIssue);
      const streak = advanceStreak(
        { since: memberFlag, ticks: entry?.stale_closed_ticks ?? 0 },
        false,
        now
      );
      if (streak.announce) {
        journalEvent(deps, 'stale-closed', unit(batchId), {
          issue: memberIssue,
          ticks: streak.ticks,
          since: streak.since,
          detail: `batch ${batchId} still held by closed member #${memberIssue} (${streak.ticks} ticks since ${streak.since}) — release it with \`${release}\``,
        });
      }
      held = patchEntry(state, memberIssue, { stale_closed_ticks: streak.ticks }, now, false);
    }
    return { ok: false, state: target.release(held) };
  }
  const withStatus = advanceMemberToInWork(state, memberIssue, now);
  const memberEntry = findEntry(withStatus, memberIssue);
  // #771: a `review=full` member dispatches at `strong` minimum (within this
  // batch's profile — `dispatch` is already the batch-profiled resolution).
  const tier: ModelTier = memberEntry ? memberDispatchTier(memberEntry) : 'mid';
  const review: ReviewLevel = memberEntry?.review ?? 'light';
  const spawnSpec = resolveTierSpawn(dispatch, tier, memberIssue);
  const cmd = spawnSpec.cmd;
  // #677: the prompt carries THIS member's own worktree and the integration
  // branch it was cut from — `member-cycle`'s `worktree`/`integration_branch`
  // inputs. The shared batch worktree is no longer a member surface at all.
  const prompt =
    buildMemberPrompt(
      dispatch.memberPrompt,
      memberIssue,
      batchId,
      target.member.worktree,
      batch.branch,
      review
    ) +
    // #822: a member respawned after running the wrong procedure.
    (batch.reprompted_members.some((r) => r.issue === memberIssue)
      ? wrongProcedureDirective(memberIssue, batchId)
      : '') +
    // #945: a respawn onto a reused worktree resumes from what was preserved there.
    (target.member.preserved ? `\n\n${preservedWorkInstruction(target.member.preserved)}` : '');
  const logFile = batchMemberLogPath(deps.store.runsDir, batchId, target.index, memberIssue);
  // #629: captured BEFORE spawning, mirroring `engine.ts`'s own
  // `spawnAndRecord` — the log is per-role and append-mode, so the size at
  // this instant is exactly where THIS dispatch's own output starts. Fences
  // `handleDeadDispatchApiError`'s classification to this dispatch's slice.
  const logOffset = fileSizeOrZero(logFile);

  let pid: number;
  try {
    pid = deps.spawnDeps.spawn(cmd, prompt, logFile);
  } catch (err) {
    journalEvent(deps, 'unit-failed', unit(batchId), {
      issue: memberIssue,
      reason: 'spawn-error',
      detail: `member #${memberIssue} spawn failed: ${(err as Error).message}`,
    });
    result.failed.push(target.unitId);
    return { ok: false, state: target.release(withStatus) };
  }

  const patch = {
    pid,
    pid_start: deps.spawnDeps.processStart(pid),
    phase: 'member',
    last_progress_at: now.toISOString(),
    // #564: `engine.ts`'s own `spawnUnit` stamps this at spawn time
    // (line ~745) — `spawnMember` never did, so `recordMemberRunLog`'s
    // `slot.spawned_at === null` guard silently skipped every member.
    spawned_at: now.toISOString(),
    log_offset_at_spawn: logOffset,
  };
  const next =
    slot.status === 'assigned' || slot.status === 'recovering'
      ? transitionSlot(withStatus, slot.id, 'running', patch, now)
      : withStatus;
  deps.journal.append(
    unitEvent('spawned', unit(batchId), {
      pid,
      tier,
      ...(review === 'full' ? { review } : {}),
      slot: slot.id,
      issue: memberIssue,
      ...journalCmdModelFields(spawnSpec),
      log: logFile,
      worktree: target.member.worktree,
      detail: `member ${target.index}/${batch.members.length}${batch.member_dispatch === 'parallel' ? ' (parallel)' : ''}`,
    }),
    now
  );
  result.spawned.push(target.unitId);
  return { ok: true, state: next };
}

/**
 * First claim of a `ready` batch: assign it a slot, run batch-setup (real
 * network round trips — `ai-dossier runstate mint`, `git fetch`/`push`), land
 * the results, then spawn member 1 in the SAME slot rather than releasing and
 * re-claiming: setup already holds the slot for its own duration, and
 * splitting it into two capacity-gated claims would only add a second gate
 * for no benefit — the slot is going to member 1 immediately either way.
 */
function claimAndSetup(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  const claimedSlot = deps.store.withLock((state) => {
    const batch = findBatch(state, batchId);
    if (!batch || batch.status !== 'ready' || batch.anchor === null || slotFor(state, batchId)) {
      return { state, result: null as number | null };
    }
    if (freeCapacity(state, config) === 0) return { state, result: null };
    const assigned = assignToIdleSlot(state, unit(batchId), 'batch-setup', now);
    return { state: assigned.state, result: assigned.slotId };
  });
  if (claimedSlot === null) return;

  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch) return;
  // #565 AC2: "journaled on each assignment" — the issue-dispatch path
  // (`engine.ts`'s `dispatchAssignments`) already does this on its own
  // 'assigned' event; mirrored here so a batch's claim carries the same
  // audit trail.
  journalEvent(deps, 'assigned', unit(batchId), { slot: claimedSlot, priority: batch.priority });
  const setup = runBatchSetup(deps, batch, now);
  const poster = createExecMilestonePoster(deps.exec, { repoDir: deps.repoDir });

  if (!setup.ok) {
    // `ai-dossier runstate post` REQUIRES a run id (types.ts's `BatchEntry.run_id`
    // doc) — posting with an empty string silently fails the CLI call. Only post
    // when the mint step actually landed one (`setup.runId`, when a LATER step
    // failed) or the batch already carries one from an earlier attempt.
    const runId = setup.runId ?? batch.run_id;
    if (batch.anchor !== null && runId !== null) {
      poster(batch.anchor, runId, {
        phase: 'batch-setup',
        status: 'blocked',
        kv: { reason: setup.reason },
      });
    } else {
      journalEvent(deps, 'milestone-post-failed', unit(batchId), {
        detail: `batch-setup blocked (${setup.reason}) — no run id to post to yet`,
      });
    }
    deps.journal.append(
      unitEvent('batch-setup-failed', unit(batchId), { detail: setup.reason }),
      now
    );
    result.failed.push(unit(batchId));
    deps.store.withLock((s) => ({ state: releaseSlot(s, batchId, now), result: undefined }));
    return;
  }

  poster(batch.anchor as number, setup.runId, {
    phase: 'batch-setup',
    status: 'done',
    kv: {
      branch: setup.branch,
      worktree: setup.worktree,
      base_branch: batch.base_branch,
      pool_claimed: setup.poolClaimed ? 'true' : 'false',
    },
  });
  // #809: decided ONCE, here, and persisted — a batch never changes mode mid-run.
  const mode = memberDispatchModeFor(deps.store.load(), batch, config);
  deps.journal.append(
    unitEvent('batch-setup-done', unit(batchId), {
      detail: `${setup.worktree} (members: ${mode})`,
    }),
    now
  );

  if (mode === 'parallel') {
    // Parallel members each claim their OWN slot (`batch:<id>#<issue>`), so
    // the setup slot is released here and the members' worktrees are prepared
    // by `spawnParallelMembers` (outside the lock, per member).
    deps.store.withLock((s) => ({
      state: landSetup(
        deps,
        s,
        batchId,
        setup,
        now,
        { member_dispatch: 'parallel', member_runs: [] },
        0,
        (next) => releaseSlot(next, batchId, now)
      ),
      result: undefined,
    }));
    spawnParallelMembers(deps, config, dispatch, batchId, now, result);
    return;
  }

  // #677: prepare member 1's OWN worktree before claiming the spawn — real
  // git/network work, so OUTSIDE the store lock (the same contract
  // `runBatchSetup` just followed). All-or-nothing: a failed prep posts the
  // blocked milestone and releases the slot rather than spawning into a
  // worktree that does not exist (every member would fail Step 0).
  const firstIssue = batch.members[0];
  // Shared abort tail of every setup-stage failure (#677 review): post the
  // blocked milestone when a run id exists, journal, report, release.
  const abortSetup = (kvReason: string, detail: string): void => {
    if (batch.anchor !== null && setup.runId !== null) {
      poster(batch.anchor, setup.runId, {
        phase: 'batch-setup',
        status: 'blocked',
        kv: { reason: kvReason },
      });
    } else {
      journalEvent(deps, 'milestone-post-failed', unit(batchId), {
        detail: `batch-setup blocked (${kvReason}) — no run id to post to yet`,
      });
    }
    deps.journal.append(unitEvent('batch-setup-failed', unit(batchId), { detail }), now);
    result.failed.push(unit(batchId));
    deps.store.withLock((s) => ({ state: releaseSlot(s, batchId, now), result: undefined }));
  };
  if (firstIssue === undefined) {
    abortSetup('no-member', 'claimAndSetup: batch has no members');
    return;
  }
  const freshForPrep = findBatch(deps.store.load(), batchId);
  const memberPrep = prepareMemberWorktree(
    deps,
    // The setup patch (branch/worktree/run_id) lands under the lock BELOW —
    // prep needs the integration branch, so overlay `setup.branch` on the
    // fresh state rather than waiting for the patch.
    { ...(freshForPrep ?? batch), branch: setup.branch },
    1,
    firstIssue,
    now
  );
  if (!memberPrep.ok) {
    abortSetup(
      `member-worktree-prep-failed:${memberPrep.reason}`,
      `member worktree prep failed: ${memberPrep.reason} (member 1 #${firstIssue}, branch ${memberBranchFor(batchId, 1, firstIssue)})`
    );
    return;
  }

  // Persist the completed setup and the batch's executing/member-1 assignment
  // BEFORE spawning. If SIGKILL lands between this write and the provider
  // process creation, the next engine sees `executing` + an assigned slot and
  // `reconcileMemberSlot` resumes from the deterministic member worktree. The
  // previous single lock pass spawned first and only saved afterward, leaving
  // a kill window with batch=status ready + an assigned slot that no tick arm
  // could claim again.
  deps.store.withLock((s) => ({
    state: landSetup(
      deps,
      s,
      batchId,
      setup,
      now,
      { member_dispatch: 'serial' },
      1,
      (next) => next
    ),
    result: undefined,
  }));
  deps.store.withLock((s) => {
    const freshBatch = findBatch(s, batchId);
    const slot = slotFor(s, batchId);
    if (!freshBatch || freshBatch.status !== 'executing' || !slot) {
      return { state: s, result: undefined };
    }
    return {
      state: spawnMember(deps, dispatch, s, slot, batchId, now, result, memberPrep),
      result: undefined,
    };
  });
}

/**
 * Land a completed `runBatchSetup` on the batch entry (inside the caller's
 * lock): patch branch/worktree/run id, move `ready → executing`, then hand the
 * result to `after` (serial: spawn member 1; parallel: release the setup slot).
 * A batch that left `ready` between the claim and here (dissolved/abandoned)
 * leaves a real worktree nothing else knows about and a slot still `assigned`
 * with no agent in it — release the slot rather than leak capacity; the
 * worktree is orphaned (named in the journal for manual cleanup — it is not
 * this rare-race path's job to guess whether reusing or removing it is safe).
 * Shared by both dispatch modes so the two landings cannot drift (#815).
 */
function landSetup(
  deps: BatchDispatchDeps,
  s: SchedState,
  batchId: string,
  setup: { branch: string; worktree: string; runId: string; poolClaimed: boolean },
  now: Date,
  modePatch: Pick<Partial<BatchEntry>, 'member_dispatch' | 'member_runs'>,
  executingMember: number,
  after: (next: SchedState) => SchedState
): SchedState {
  const b = findBatch(s, batchId);
  if (!b || b.status !== 'ready') {
    journalEvent(deps, 'unit-failed', unit(batchId), {
      reason: 'batch-left-ready-during-setup',
      detail: `worktree ${setup.worktree} created but batch is now '${b?.status ?? 'gone'}' — orphaned, manual cleanup required`,
    });
    return releaseSlot(s, batchId, now);
  }
  const next = transitionBatch(
    patchBatch(
      s,
      batchId,
      {
        branch: setup.branch,
        worktree: setup.worktree,
        run_id: setup.runId,
        pool_claimed: setup.poolClaimed,
        ...modePatch,
      },
      now
    ),
    batchId,
    'executing',
    { executing_member: executingMember },
    now
  );
  return after(next);
}

// --- Continuation: claim a fresh slot for the next live step ---

/**
 * Claim a fresh idle slot for the batch's next live step (a later member, the
 * tail agent, the report agent), gated on free capacity exactly like
 * `dispatchReportAgents` — never through `computeAssignments`/`runnableUnits`
 * again (those only ever offer a `status === 'ready'` batch).
 */
function claimAndSpawn(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  phase: string,
  now: Date,
  spawn: (state: SchedState, slot: SlotEntry) => SchedState
): boolean {
  return deps.store.withLock((state) => {
    const batch = findBatch(state, batchId);
    if (!batch || slotFor(state, batchId)) return { state, result: false };
    if (freeCapacity(state, config) === 0) return { state, result: false };
    const assigned = assignToIdleSlot(state, unit(batchId), phase, now, 'cycle');
    const slot = assigned.state.slots.find((s) => s.id === assigned.slotId);
    if (!slot) return { state, result: false };
    return { state: spawn(assigned.state, slot), result: true };
  });
}

function spawnMemberContinuation(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  // #677: make sure the current member's worktree exists before claiming a
  // slot for the redispatch — git exec work, so OUTSIDE the store lock (the
  // contract `prepareMemberWorktree` documents). The wedge arm of
  // `runBatchTick` calls this EVERY tick while the batch is `executing`
  // with no slot, so the cheap gates run first:
  // - recovery (#844): a current member already in `evictions[]` is advanced
  //   past, never respawned — checked before capacity, since the advance
  //   needs no slot.
  // - capacity: prep before the free-capacity check would do pool/git/npm
  //   work (and journal) per tick against a full scheduler — the #610/#630/
  //   #632 per-tick emission trap. `claimAndSpawn` re-checks under the lock;
  //   this pre-check only avoids wasted prep, it is not the gate.
  // - identity: persisted member fields are reused only when they belong to
  //   the CURRENT member (they can be stale after a failed teardown that
  //   kept them, or a crash between an eviction and its teardown) and the
  //   tree still EXISTS on disk (state-first, because a pool-claimed path
  //   is not re-derivable from batchId+index+issue).
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.status !== 'executing' || batch.worktree === null) return;
  const memberIssue = batch.members[batch.executing_member - 1];
  if (memberIssue === undefined) return;
  const evicted = batch.evictions.find((e) => e.issue === memberIssue);
  if (evicted !== undefined) {
    // #844: the member's eviction (and its slot release, in the same write)
    // landed, but the engine died before advancing past it — possibly before
    // journaling its cause, too, so the record's cause goes on this line.
    // Respawning it would dispatch an evicted member again — finish what the
    // eviction would have done instead: the dissolve its threshold tripped,
    // or the advance.
    const kind = evicted.kind ?? 'evicted';
    journalEvent(deps, 'member-advance-recovered', unit(batchId), {
      issue: memberIssue,
      reason: evicted.reason,
      kind,
      evicted_at: evicted.at,
      detail: `member ${batch.executing_member} is already parked ${kind} (${evicted.reason}) but the batch never advanced past it (engine exit mid-eviction) — continuing instead of respawning it`,
    });
    if (
      checkDissolveTrigger(batch, resolveDissolvePolicy(config.dissolve_policy)) &&
      settleEvictionThreshold(
        deps,
        config,
        batchId,
        memberIssue,
        validatedMembersOf(state, batch),
        now
      )
    ) {
      result.failed.push(unit(batchId));
      return;
    }
    continuePastEvictedMember(deps, config, dispatch, batchId, batch, memberIssue, now, result);
    return;
  }
  if (freeCapacity(state, config) === 0) return;
  const expectedBranch = memberBranchFor(batchId, batch.executing_member, memberIssue);
  const fsExists = deps.fsExists ?? ((p: string) => fs.existsSync(p));
  const reusable =
    batch.member_worktree !== null &&
    batch.member_branch === expectedBranch &&
    fsExists(batch.member_worktree);
  let member: MemberWorktree;
  if (reusable) {
    member = {
      branch: batch.member_branch as string,
      worktree: batch.member_worktree as string,
      poolClaimed: batch.member_pool_claimed,
    };
    // #945: preserve whatever the previous agent left BEFORE the respawn, outside the lock.
    const preserved = preserveForRespawn(
      deps,
      `batch:${batchId}#${memberIssue}`,
      member.worktree,
      now
    );
    if (preserved) member.preserved = preserved;
  } else {
    if (batch.member_worktree !== null) {
      // Stale context for a DIFFERENT member (or a vanished tree): journal
      // it before overwriting — the disposition of that tree is the
      // operator's to inspect if it was real.
      journalEvent(deps, 'stale-member-worktree', unit(batchId), {
        issue: memberIssue,
        detail: `persisted ${batch.member_branch ?? '?'} @ ${batch.member_worktree} does not match expected ${expectedBranch} (or tree gone) — preparing fresh`,
      });
    }
    const prep = prepareMemberWorktree(deps, batch, batch.executing_member, memberIssue, now);
    if (!prep.ok) {
      journalEvent(deps, 'unit-failed', unit(batchId), {
        issue: memberIssue,
        reason: 'member-worktree-prep-failed',
        detail: `member worktree prep failed on continuation: ${prep.reason} (branch ${expectedBranch})`,
      });
      result.failed.push(unit(batchId));
      return;
    }
    member = prep;
  }
  claimAndSpawn(deps, config, batchId, 'member', now, (nextState, slot) =>
    spawnMember(deps, dispatch, nextState, slot, batchId, now, result, member)
  );
}

/**
 * #832: the one pre-dispatch verdict for a tail — checked before a slot is
 * claimed and again under the claim's lock. A tail whose respawns are spent
 * (a crash landed between counting the exit that spent them and blocking the
 * batch) is refused, as is a members mismatch. Only a batch in a tail phase
 * is judged; anything else is not the tail's to refuse.
 */
function tailDispatchRefusal(state: SchedState, batch: BatchEntry): string | null {
  if (batch.status !== 'reviewing' && batch.status !== 'shipping') return null;
  if (agentRespawnsSpent(batch, 'tail')) return 'respawn-cap:tail';
  return tailMembersRefusal(batch, validatedMembersOf(state, batch));
}

/**
 * Tail/report/fix dispatches (this function, `spawnReportAgent`,
 * `reconcileFixSlot`) are NOT recorded live to `runs.jsonl` — only member
 * dispatches got that treatment in #564 (`spawnMember`'s call into
 * `recordMemberRunLog`). `sched stats --batch <id>` (`batch-stats.ts`) is
 * the only way to see their cost today, reconstructed from the raw log
 * after the fact. Wiring in live recording for these later means repeating
 * `spawnMember`'s own #564 fix first: none of these three spawn functions'
 * patches stamped `SlotEntry.spawned_at` either, so a `recordXRunLog` guarded
 * on `spawned_at !== null` (mirroring `recordMemberRunLog`) would silently
 * no-op forever, exactly like the original bug. #832 made the tail and report
 * spawns stamp it (their hand-back fence needs it); the fix agent still does
 * not.
 */
function spawnTailAgent(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  // #832: the tail runs over the LANDED members only — never `batch.members`,
  // which still lists a member that was stopped, handed back, evicted or
  // parked. A refusal blocks the batch before any agent is spawned (and
  // before a slot is claimed — `blockBatchForOperator` posts a milestone, an
  // exec that must not run under the store lock).
  const before = deps.store.load();
  // #887: read outside the store lock (a cache miss runs `gh api`).
  const mechanism = deps.groundTruth.mergeMechanism?.();
  const pending = findBatch(before, batchId);
  if (!pending || !['reviewing', 'shipping', 'validating'].includes(pending.status)) return;
  // #945/#940: a RESPAWN (the previous tail exited unverified) never lands on
  // work it cannot see — preserve first, outside the store lock.
  let resumeNote: string | null = null;
  let membersNote: string | null = null;
  if (pending) {
    const refusal = tailDispatchRefusal(before, pending);
    if (refusal !== null) {
      blockBatchForOperator(
        deps,
        config,
        batchId,
        { reason: refusal, milestonePhase: 'batch-review' },
        now,
        result
      );
      return;
    }
    if (pending.agent_exits?.phase === 'tail' && pending.agent_exits.count >= 1) {
      const guard = guardTailRespawn(deps, pending, now);
      if (guard.block !== null) {
        blockBatchForOperator(
          deps,
          config,
          batchId,
          { reason: guard.block, milestonePhase: 'batch-review' },
          now,
          result
        );
        return;
      }
      resumeNote = guard.instruction;
    }
    const branchCheck = checkBranchMembers(deps, pending, now);
    if (findBatch(deps.store.load(), batchId)?.status !== pending.status) return;
    if (branchCheck.refusal !== null) {
      blockBatchForOperator(
        deps,
        config,
        batchId,
        { reason: branchCheck.refusal, milestonePhase: 'batch-review' },
        now,
        result
      );
      return;
    }
    membersNote = branchCheck.note;
  }
  claimAndSpawn(deps, config, batchId, 'reviewing', now, (state, slot) => {
    const batch = findBatch(state, batchId);
    if (!batch || batch.worktree === null || batch.anchor === null) {
      journalEvent(deps, 'unit-failed', unit(batchId), {
        reason: 'no-worktree-or-anchor',
        detail: 'spawnTailAgent: batch has no worktree/anchor',
      });
      return releaseSlot(state, batchId, now);
    }
    if (!pending || batch.status !== pending.status) return releaseSlot(state, batchId, now);
    const landed = validatedMembersOf(state, batch);
    const lateRefusal = tailDispatchRefusal(state, batch);
    if (lateRefusal !== null) {
      // The state changed between the pre-check and the lock (a concurrent
      // stop/park) — release, and the next tick's pre-check (reading the same
      // persisted state) blocks the batch with this reason.
      journalEvent(deps, 'slot-released', unit(batchId), {
        detail: `tail not dispatched: ${lateRefusal} (state changed before the claim; the next tick blocks the batch)`,
      });
      return releaseSlot(state, batchId, now);
    }
    const spawnSpec = resolveTierSpawn(dispatch, 'strong', batch.anchor);
    const cmd = spawnSpec.cmd;
    const prompt = [
      buildBatchTailPrompt(
        dispatch.batchTailPrompt,
        batchId,
        batch.anchor,
        landed,
        batch.worktree,
        // #887: the repo's detected merge mechanism decides detached vs attached ship.
        mechanism
      ),
      membersNote,
      resumeNote,
    ]
      .filter((part) => part !== null)
      .join('\n\n');
    const logFile = batchTailLogPath(deps.store.runsDir, batchId);
    // #629: fences `handleDeadDispatchApiError`'s classification to this
    // dispatch's slice — see `spawnMember`'s identical comment.
    const logOffset = fileSizeOrZero(logFile);
    let pid: number;
    try {
      pid = deps.spawnDeps.spawn(cmd, prompt, logFile);
    } catch (err) {
      journalEvent(deps, 'unit-failed', unit(batchId), {
        reason: 'spawn-error',
        detail: `tail agent spawn failed: ${(err as Error).message}`,
      });
      result.failed.push(unit(batchId));
      return releaseSlot(state, batchId, now);
    }
    const patch = {
      pid,
      pid_start: deps.spawnDeps.processStart(pid),
      phase: 'reviewing',
      last_progress_at: now.toISOString(),
      log_offset_at_spawn: logOffset,
      // #832: the fence `reconcileTailSlot` reads — without it a
      // `batch-review blocked` left on the anchor by an EARLIER dispatch
      // (or a previous batch on the same anchor, #605) would block this one.
      // The fence tolerates `DISPATCH_FENCE_TOLERANCE_MS` (60s) of clock skew,
      // so a blocked milestone posted less than a minute before this spawn
      // still counts — only a resume that re-dispatches the tail that fast
      // could trip it.
      spawned_at: now.toISOString(),
    };
    const next =
      slot.status === 'assigned' ? transitionSlot(state, slot.id, 'running', patch, now) : state;
    deps.journal.append(
      unitEvent('spawned', unit(batchId), {
        pid,
        tier: 'strong',
        slot: slot.id,
        ...journalCmdModelFields(spawnSpec),
        log: logFile,
      }),
      now
    );
    result.spawned.push(unit(batchId));
    return next;
  });
}

function spawnReportAgent(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  // #832: respawns already spent (a crash landed between counting the exit
  // that spent them and closing the batch) — close it now, never spawn.
  const pending = findBatch(deps.store.load(), batchId);
  if (pending && pending.status === 'deployed' && agentRespawnsSpent(pending, 'report')) {
    closeWithoutReport(deps, batchId, 'respawn-cap:report', now, result);
    return;
  }
  claimAndSpawn(deps, config, batchId, 'report', now, (state, slot) => {
    const batch = findBatch(state, batchId);
    if (!batch || batch.anchor === null) {
      journalEvent(deps, 'report-failed', unit(batchId), {
        detail: 'spawnReportAgent: batch has no anchor',
      });
      return releaseSlot(state, batchId, now);
    }
    const prNumber = batch.pr;
    if (prNumber === null) {
      journalEvent(deps, 'report-failed', unit(batchId), {
        detail: 'spawnReportAgent: batch has no parked pr recorded',
      });
      return releaseSlot(state, batchId, now);
    }
    const spawnSpec = resolveTierSpawn(dispatch, 'mechanical', batch.anchor);
    const cmd = spawnSpec.cmd;
    const prompt = buildBatchReportPrompt(
      dispatch.batchReportPrompt,
      batchId,
      batch.anchor,
      prNumber
    );
    const logFile = batchReportLogPath(deps.store.runsDir, batchId);
    // #629: fences `handleDeadDispatchApiError`'s classification to this
    // dispatch's slice — see `spawnMember`'s identical comment.
    const logOffset = fileSizeOrZero(logFile);
    let pid: number;
    try {
      pid = deps.spawnDeps.spawn(cmd, prompt, logFile);
    } catch (err) {
      deps.journal.append(
        unitEvent('report-failed', unit(batchId), { detail: (err as Error).message }),
        now
      );
      return releaseSlot(state, batchId, now);
    }
    const patchState = {
      pid,
      pid_start: deps.spawnDeps.processStart(pid),
      phase: 'report',
      last_progress_at: now.toISOString(),
      log_offset_at_spawn: logOffset,
      // #832: the fence `reconcileReportSlot`'s hand-back check reads.
      spawned_at: now.toISOString(),
    };
    const next =
      slot.status === 'assigned'
        ? transitionSlot(state, slot.id, 'running', patchState, now)
        : state;
    journalEvent(deps, 'report-dispatched', unit(batchId), {
      pid,
      slot: slot.id,
      pr: prNumber,
      ...journalCmdModelFields(spawnSpec),
      log: logFile,
    });
    result.spawned.push(unit(batchId));
    return next;
  });
}

// --- Aggregate validate + attribution/fix/evict (RFC F.2) ---

function memberFootprints(deps: BatchDispatchDeps, batch: BatchEntry): MemberFootprint[] {
  if (batch.worktree === null) return [];
  return unrevertedRanges(batch).map((range) => {
    // `range.commits` is persisted state — validate as shas before they
    // become git argv (CWE-88), the same discipline `recovery.ts`'s revert
    // path applies to the identical values (attribution.ts's `SHA_RE` doc).
    const commits = range.commits.filter((c) => SHA_RE.test(c));
    if (commits.length === 0) return { issue: range.issue, changedPaths: [], focusedTests: [] };
    const out = deps.exec(
      'git',
      ['show', '--name-only', '--format=', ...commits],
      batch.worktree as string
    );
    const changedPaths = (out ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return { issue: range.issue, changedPaths, focusedTests: [] };
  });
}

/**
 * Each member's commits on the integration branch. Commits whose `(#N)` trailer
 * names no member of this batch are left out (#1308): a fix commit that names
 * another issue (the anchor, say) is not a member, and recording it as one
 * makes `tailMembersRefusal` refuse the whole batch. Members that left the
 * batch are left out too (#1310): whether their code is gone is for
 * `checkBranchMembers` to read from the branch, since a range kept here would
 * go on refusing after an operator reverted the commit.
 */
function batchMemberRanges(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  boundary: readonly BoundaryCommit[] = boundaryCommits(deps, batch) ?? []
): MemberRange[] {
  const current = findBatch(deps.store.load(), batch.id) ?? batch;
  const exited = new Set(current.evictions.map((e) => e.issue));
  return memberRanges(boundary).filter(
    (r) => current.members.includes(r.issue) && !exited.has(r.issue)
  );
}

/**
 * The commits the fix agent added on top of `attempt.head` (#1310), oldest
 * first. Undefined when that cannot be told: the head was never recorded, git
 * failed, or the agent rewrote history, where the list would name other
 * members' commits.
 */
function fixAttemptCommits(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  attempt: FixAttemptRecord
): string[] | undefined {
  const { head } = attempt;
  if (batch.worktree === null || head === undefined || !SHA_RE.test(head)) return undefined;
  const ancestor = ['merge-base', '--is-ancestor', head, 'HEAD'];
  if (deps.exec('git', ancestor, batch.worktree) === null) return undefined;
  const out = deps.exec('git', ['rev-list', '--reverse', `${head}..HEAD`], batch.worktree);
  return out === null ? undefined : out.split('\n').filter((sha) => SHA_RE.test(sha));
}

/**
 * The ranges an eviction must revert, re-read from git (#1310): the recorded
 * ones predate the fix attempts. What an attempt committed counts as its
 * member's whatever the subjects say. `incomplete` = the evicted members
 * (`offender` and its eviction group) that may have commits missing here: an
 * unreadable log, an attempt with unknown commits, or commits a rebase
 * replaced.
 */
function evictionRanges(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  offender: number
): { ranges: MemberRange[]; incomplete: number[] } {
  const evicted = expandEvictionGroups(batch, [offender]);
  const boundary = boundaryCommits(deps, batch);
  if (boundary === null) return { ranges: batch.ranges, incomplete: evicted };
  const onBranch = new Set(boundary.map((c) => c.sha));
  const fixes = new Map<string, number>();
  const incomplete = new Set<number>();
  for (const attempt of batch.fix_attempts) {
    for (const sha of attempt.commits ?? []) fixes.set(sha, attempt.issue);
    const known = attempt.commits?.every((sha) => onBranch.has(sha)) === true;
    if (!known && evicted.includes(attempt.issue)) incomplete.add(attempt.issue);
  }
  const ranges = batchMemberRanges(
    deps,
    batch,
    boundary.map((c) => ({ ...c, issue: fixes.get(c.sha) ?? c.issue }))
  );
  return { ranges: ranges.length > 0 ? ranges : batch.ranges, incomplete: [...incomplete] };
}

/** A member that left the batch but has commits on its branch (#1310). */
interface EvictedOnBranch {
  issue: number;
  /** The member's own commits, oldest first. */
  commits: BoundaryCommit[];
  /** The commits that may still be its code (`commitsStillInEffect`). Empty = fully reverted. */
  inEffect: BoundaryCommit[];
}

/**
 * What the branch itself says about the members that left the batch (#1310);
 * null when the log cannot be read. Read from git, not from the eviction
 * record: a commit can be added after the record was written, and an operator
 * can revert one by hand.
 */
function evictedOnBranch(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  boundary: readonly BoundaryCommit[]
): EvictedOnBranch[] | null {
  const exited = [...new Set(batch.evictions.map((e) => e.issue))].filter((issue) =>
    boundary.some((c) => c.issue === issue)
  );
  if (exited.length === 0) return [];
  const log = branchLog(deps, batch, REVERT_LOG_FORMAT);
  if (log === null) return null;
  const reverts = followRebasedReverts(deps, batch, boundary, parseReverts(log));
  return exited.map((issue) => ({
    issue,
    commits: boundary.filter((c) => c.issue === issue),
    inEffect: commitsStillInEffect(boundary, issue, reverts),
  }));
}

/** The subjects git gives the revert of a commit with this subject. */
function revertSubjects(subject: string): string[] {
  const reapplied = /^Revert "(.*)"$/.exec(subject);
  return [`Revert "${subject}"`, ...(reapplied ? [`Reapply "${reapplied[1]}"`] : [])];
}

/**
 * Re-link reverts after a rebase (#1310). A rebase (`handlePrConflict`'s, or
 * the tail's own) gives a commit and its revert new shas, while the revert's
 * message still names the old one. Such a revert is linked to the newest
 * earlier commit that its subject names and whose changed lines it exactly
 * undoes. One without a match stays unlinked, so its target counts as still in
 * effect. If that one brings code BACK (a revert of a revert), leaving it out
 * would hide the code, so nothing is re-linked and the tail refuses.
 */
function followRebasedReverts(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  boundary: readonly BoundaryCommit[],
  reverts: ReadonlyMap<string, readonly string[]>
): ReadonlyMap<string, readonly string[]> {
  const onBranch = new Set(boundary.map((c) => c.sha));
  /** The changed lines (or their inverse) without positions and blob ids; '' = none or unreadable. */
  const patch = (sha: string, inverse: boolean): string => {
    const trees = inverse ? [sha, `${sha}^`] : [`${sha}^`, sha];
    const flags = ['-p', '--unified=0', '--binary', '--full-index', '--no-renames'];
    const args = ['diff-tree', ...flags, '--no-ext-diff', '--no-color', ...trees];
    const out = deps.exec('git', args, batch.worktree ?? undefined) ?? '';
    return out.replace(/^index .*$/gm, '').replace(/^@@ .*$/gm, '@@');
  };
  const linked = new Map(reverts);
  for (const [i, commit] of boundary.entries()) {
    const named = reverts.get(commit.sha) ?? [];
    if (named.every((sha) => onBranch.has(sha))) continue;
    const undone = named.length === 1 ? patch(commit.sha, true) : '';
    const target = boundary
      .slice(0, i)
      .reverse()
      .find(
        (c) =>
          undone !== '' &&
          revertSubjects(c.subject).includes(commit.subject) &&
          patch(c.sha, false) === undone
      );
    if (target !== undefined) linked.set(commit.sha, [target.sha]);
    else if (!/^Revert "(?!Revert "|Reapply ")/.test(commit.subject)) return reverts;
  }
  return linked;
}

/**
 * A rebase merge can skip an independently landed commit but still replay its
 * revert (#1322). Strip the pair before handing the branch to anyone who can
 * rebase it. Never change the validated tree or replay in the live checkout.
 */
function stripEvictions(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  boundary: readonly BoundaryCommit[]
): boolean {
  const { worktree, branch } = batch;
  if (
    !worktree ||
    !branch ||
    !SAFE_REF_RE.test(branch) ||
    !branch.startsWith(`batch/${batch.id}-`) ||
    branch === batch.base_branch
  )
    return false;
  const log = branchLog(deps, batch, REVERT_LOG_FORMAT);
  if (log === null) return false;
  const raw = parseReverts(log);
  const reverts = followRebasedReverts(deps, batch, boundary, raw);
  const drop = new Set<string>();
  const removed = new Set(batch.evictions.map((e) => e.issue));
  const recorded = new Set(batch.evictions.flatMap((e) => e.reverted_commits ?? []));
  // Rebase may have rewritten a trailerless fix and kept the old object
  // name in its revert. Refuse an orphan rather than ship a deletion.
  const shas = new Set(boundary.map((c) => c.sha));
  for (const [sha, targets] of raw) {
    const linked = reverts.get(sha);
    if (!linked || linked.length !== 1 || !shas.has(linked[0])) return false;
    if (targets.some((target) => recorded.has(target))) drop.add(linked[0]);
  }
  for (const c of boundary) {
    if ((c.issue !== null && removed.has(c.issue)) || recorded.has(c.sha)) drop.add(c.sha);
    if (reverts.get(c.sha)?.some((target) => drop.has(target))) drop.add(c.sha);
  }
  if (!drop.size) return true;
  const git = (...args: string[]) => deps.exec('git', args, worktree)?.trim();
  const ref = `refs/heads/${branch}`;
  const tip = boundary.at(-1)?.sha;
  if (
    !tip ||
    git('symbolic-ref', 'HEAD') !== ref ||
    git('rev-parse', 'HEAD') !== tip ||
    git('status', '--porcelain') !== ''
  )
    return false;
  const remote = git('ls-remote', 'origin', ref)?.split(/\s+/)[0];
  const intent = `refs/sched-survivors/${branch}/${tip}`;
  const tree = git('rev-parse', `${tip}^{tree}`);
  if (!tree) return false;
  const eligible = () => {
    const state = deps.store.load();
    const current = findBatch(state, batch.id);
    return (
      current?.status === batch.status &&
      current.branch === branch &&
      current.worktree === worktree &&
      !slotFor(state, batch.id) &&
      tailDispatchRefusal(state, current) === null &&
      git('symbolic-ref', 'HEAD') === ref &&
      git('rev-parse', 'HEAD') === tip
    );
  };
  const finish = (head: string) => {
    if (git('update-ref', ref, head, tip) === undefined) return false;
    git('update-ref', '-d', intent, head);
    return true;
  };
  // A crash between publishing and moving the local branch leaves our exact
  // intended head on origin. Finish just that CAS; never adopt a foreign tip.
  if (remote && GIT_OID_RE.test(remote) && git('rev-parse', '--verify', intent) === remote) {
    return eligible() && git('rev-parse', `${remote}^{tree}`) === tree && finish(remote);
  }
  if (
    remote === undefined ||
    (remote !== '' &&
      (!GIT_OID_RE.test(remote) || git('merge-base', '--is-ancestor', remote, tip) === undefined))
  )
    return false;
  const base = git('merge-base', tip, `origin/${batch.base_branch}`);
  if (
    !base ||
    !GIT_OID_RE.test(base) ||
    git('rev-list', '--reverse', `${base}..${tip}`) !== boundary.map((c) => c.sha).join('\n') ||
    git('rev-list', '--merges', `${base}..${tip}`) !== ''
  )
    return false;
  const keep = boundary.filter((c) => !drop.has(c.sha));
  if (!keep.length) return false;
  let scratch: string | undefined;
  try {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-survivors-'));
    if (git('worktree', 'add', '--detach', scratch, base) === undefined) return false;
    // A surviving member may have a later repair. Fold it into that
    // member's original commit, keeping the author and (#N) subject.
    // Leave unrelated operator commits independent. A dependency on the
    // old order either conflicts or fails the exact tree check below.
    const groups = new Map<number | string, string[]>();
    for (const c of keep) {
      const key = c.issue !== null && batch.members.includes(c.issue) ? c.issue : c.sha;
      const group = groups.get(key) ?? [];
      group.push(c.sha);
      groups.set(key, group);
    }
    for (const commits of groups.values()) {
      if (
        deps.exec('git', ['cherry-pick', '--no-commit', ...commits], scratch) === null ||
        deps.exec('git', ['commit', '--allow-empty', '-C', commits[0]], scratch) === null
      )
        return false;
    }
    const head = deps.exec('git', ['rev-parse', 'HEAD'], scratch)?.trim();
    if (!head || !GIT_OID_RE.test(head) || !tree || git('rev-parse', `${head}^{tree}`) !== tree)
      return false;
    if (!eligible() || git('update-ref', intent, head) === undefined) return false;
    // Publish first. A failed push must not leave a clean local branch that
    // would bypass this check on resume. The local ref update is a CAS too.
    return (
      git('push', `--force-with-lease=${ref}:${remote}`, 'origin', `${head}:${ref}`) !==
        undefined && finish(head)
    );
  } catch {
    return false;
  } finally {
    if (scratch && git('worktree', 'remove', '--force', scratch) === undefined) {
      // If add failed before registering the directory, remove only an empty directory.
      try {
        fs.rmdirSync(scratch);
      } catch {
        /* Leave unexpected content intact. */
      }
    }
  }
}

/** How many commits one list (tail prompt or journal) names by sha. */
const MAX_LISTED_COMMITS = 20;

function listCommits(commits: readonly BoundaryCommit[]): string {
  const list = commits
    .slice(0, MAX_LISTED_COMMITS)
    .map((c) => `${c.sha.slice(0, 12)} (${c.issue === null ? 'no trailer' : `#${c.issue}`})`)
    .join(', ');
  const more = commits.length - MAX_LISTED_COMMITS;
  return more > 0 ? `${list} and ${more} more` : list;
}

/**
 * The tail's last members check, against the branch itself: refuses when a
 * member that left the batch may still have code on it (#1310). Otherwise
 * returns the note for the tail prompt, or null when there is nothing to say.
 *
 * The tail derives its own members list from the `(#N)` trailers and refuses a
 * disagreement, so the note names the commits it must leave out: those whose
 * trailer is no member's (#1308, an operator's or a review's fix), and those of
 * evicted members that were fully reverted (#1310). Built from shas and numbers
 * only — no commit text reaches the prompt.
 */
function checkBranchMembers(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  now: Date
): { refusal: string } | { refusal: null; note: string | null } {
  const boundary = boundaryCommits(deps, batch);
  const evicted = boundary === null ? null : evictedOnBranch(deps, batch, boundary);
  if (boundary === null || evicted === null) {
    // Nothing left the batch: the tail's own check is enough, as before #1310.
    if (batch.evictions.length === 0) return { refusal: null, note: null };
    return { refusal: 'members-mismatch:branch-log-unreadable' };
  }
  const remaining = evicted.filter((m) => m.inEffect.length > 0);
  if (remaining.length > 0) {
    journalEvent(deps, 'unit-failed', unit(batch.id), {
      reason: 'evicted-commits-in-effect',
      detail: remaining
        .map(
          (m) =>
            `#${m.issue} left the batch, but these commits have no revert in effect: ${listCommits(m.inEffect)}`
        )
        .join('; '),
    });
    return {
      refusal: `${UNREVERTED_COMMITS_PREFIX}${remaining.map((m) => m.issue).join(',')}`,
    };
  }
  let currentBoundary = boundary;
  if (batch.evictions.length) {
    if (!stripEvictions(deps, batch, boundary))
      return { refusal: 'members-mismatch:unsafe-eviction-replay' };
    const refreshed = boundaryCommits(deps, batch);
    if (!refreshed) return { refusal: 'members-mismatch:branch-log-unreadable' };
    currentBoundary = refreshed;
    const ranges = batchMemberRanges(deps, batch, refreshed);
    deps.store.withLock((s) => ({
      state: patchBatch(s, batch.id, { ranges }, now),
      result: undefined,
    }));
  }
  const members = new Set([...batch.members, ...batch.evictions.map((e) => e.issue)]);
  const unattributed = currentBoundary.filter((c) => c.issue !== null && !members.has(c.issue));
  const notes: string[] = [];
  if (unattributed.length > 0) {
    notes.push(
      `The subjects of these commits on the batch branch end in the number of an issue that was ` +
        `never a member of this batch: ${listCommits(unattributed)}. They are not member boundary ` +
        'commits (usually a fix committed on top). Leave them out when you derive the members ' +
        'list, where they are not a members-mismatch, and review their changes as part of the ' +
        'combined diff.'
    );
  }
  if (evicted.length > 0) {
    notes.push(
      `These commits belong to members evicted from this batch ` +
        `(${evicted.map((m) => `#${m.issue}`).join(', ')}): ` +
        `${listCommits(evicted.flatMap((m) => m.commits))}. The scheduler removed the commits and their reverts from this branch. It verified ` +
        'the resulting tree was unchanged. Leave them out when you derive the ' +
        'members list, where they are not a members-mismatch.'
    );
  }
  return { refusal: null, note: notes.length > 0 ? notes.join('\n\n') : null };
}

/** The batch's own commits, oldest first; null when the log cannot be read. */
function boundaryCommits(deps: BatchDispatchDeps, batch: BatchEntry): BoundaryCommit[] | null {
  const log = branchLog(deps, batch, '%H%x09%s');
  return log === null ? null : parseBoundaryCommits(log);
}

/** `git log` over the batch's own commits, oldest first; null when it cannot be read. */
function branchLog(deps: BatchDispatchDeps, batch: BatchEntry, format: string): string | null {
  if (batch.worktree === null || batch.branch === null) return null;
  return deps.exec(
    'git',
    ['log', '--reverse', `--format=${format}`, `origin/${batch.base_branch}..${batch.branch}`],
    batch.worktree
  );
}

/**
 * `validating`, no live slot: run the aggregate suite (deterministic — no
 * agent, no slot claimed, matching AC5's "member or batch-LLM-step" wording).
 * Green proceeds to the tail; an unreadable report (never got a parseable
 * report at all, distinct from a parseable one naming zero failures) blocks
 * the batch instead of attributing (#562); a genuinely red, parseable report
 * attributes and either fixes one offender or dissolves when nothing could be
 * attributed (RFC F.2/F.8).
 */
function runValidate(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.worktree === null) return;

  const suite = safeSuite(deps, batch, batch.worktree);
  const rDeps = recoveryDeps(deps, config, batch, now);
  const poster = createExecMilestonePoster(deps.exec, { repoDir: deps.repoDir });

  if (suite.ok) {
    if (batch.anchor !== null && batch.run_id !== null) {
      poster(batch.anchor, batch.run_id, { phase: 'batch-validate', status: 'done', kv: {} });
    }
    deps.journal.append(
      unitEvent('verify-complete', unit(batchId), { detail: suite.detail ?? 'suite green' }),
      now
    );
    const admitted = deps.store.withLock((s) => {
      const out = readmitAfterValidation(s, batchId, now);
      return { state: out.state, result: out.admitted };
    });
    if (admitted) {
      const b = findBatch(deps.store.load(), batchId);
      if (b && isParallelBatch(b))
        spawnParallelMembers(deps, config, dispatch, batchId, now, result);
      else spawnMemberContinuation(deps, config, dispatch, batchId, now, result);
      return;
    }
    spawnTailAgent(deps, config, dispatch, batchId, now, result);
    return;
  }

  // #562: the suite report itself was unreadable (empty, unparseable, a
  // spawn/timeout error) even after the runner's own fallback retry — NOT the
  // same as a parseable report naming zero failures. Attribution would read
  // `suite.failing` as "nothing to attribute" and dissolve a batch that may
  // be fully green; block instead, preserving every member commit and the
  // worktree, for an operator to inspect. `sched resume --batch` re-runs this
  // gate once the cause is fixed (#1308).
  if (suite.readable === false) {
    deps.journal.append(
      unitEvent('suite-failed', unit(batchId), {
        detail: suite.detail ?? 'suite report unreadable',
      }),
      now
    );
    const blocked = blockBatch(state, batchId, { reason: SUITE_UNREADABLE_REASON }, rDeps);
    deps.store.withLock((s) => ({
      state: applyBatchAndIssues(s, blocked.state, batchId, [], batch.members),
      result: undefined,
    }));
    // `result.blocked` is "issue numbers requeued full-cycle by a dissolve"
    // (see `BatchTickResult`'s field doc) — a blocked batch requeues nothing,
    // so it is reported only under `failed`, not under `blocked`.
    result.failed.push(unit(batchId));
    return;
  }

  const { state: attributed, outcome } = beginAttribution(
    state,
    batchId,
    { failing: suite.failing, footprints: memberFootprints(deps, batch) },
    rDeps
  );

  if (outcome.offenders.length === 0) {
    const dissolve = dissolveBatch(
      attributed,
      batchId,
      { strategy: 'full', reason: 'unattributable-suite-failure' },
      rDeps
    );
    applyDissolveOutcome(deps, batchId, dissolve, now, batch.members);
    result.blocked.push(...dissolve.requeued);
    result.failed.push(unit(batchId));
    return;
  }

  const offender = outcome.offenders[0];
  const head = deps.exec('git', ['rev-parse', 'HEAD'], batch.worktree)?.trim();
  const { state: fixing, dispatch: fixDispatch } = beginFixAttempt(
    attributed,
    batchId,
    offender,
    rDeps,
    // #707: `dispatch` is the batch's own (profile-resolved) dispatch — the
    // fix agent rides the same family the members ran on.
    {
      config,
      tests: outcome.attributed.get(offender) ?? [],
      dispatch,
      ...(head !== undefined && SHA_RE.test(head) ? { head } : {}),
    }
  );
  deps.store.withLock((s) => ({
    state: applyBatchAndIssues(s, fixing, batchId, [], batch.members),
    result: undefined,
  }));
  if (fixDispatch === null) {
    // Already had its one attempt — evict directly (mirrors the module's own
    // documented next step when `beginFixAttempt` refuses).
    evictOffender(deps, config, batchId, offender, outcome.method, now, result);
    return;
  }

  claimAndSpawn(deps, config, batchId, 'fixing', now, (s, slot) => {
    const logFile = batchFixLogPath(deps.store.runsDir, batchId, offender);
    // #629: fences `handleDeadDispatchApiError`'s classification to this
    // dispatch's slice — see `spawnMember`'s identical comment.
    const logOffset = fileSizeOrZero(logFile);
    let pid: number;
    try {
      pid = deps.spawnDeps.spawn(fixDispatch.command, fixDispatch.prompt, logFile);
    } catch (err) {
      journalEvent(deps, 'unit-failed', unit(batchId), {
        issue: offender,
        reason: 'fix-spawn-error',
        detail: `fix agent spawn failed: ${(err as Error).message}`,
      });
      // The fix attempt was already recorded `dispatched` by `beginFixAttempt`
      // — a spawn failure never dispatched anything, so resolve it `red`
      // (pure, no I/O — safe inside this lock) rather than leaving the state
      // claiming an attempt is in flight forever.
      const resolved = resolveFixAttempt(s, batchId, offender, 'red', rDeps, []).state;
      return releaseSlot(resolved, batchId, now);
    }
    const patch = {
      pid,
      pid_start: deps.spawnDeps.processStart(pid),
      phase: 'fixing',
      last_progress_at: now.toISOString(),
      log_offset_at_spawn: logOffset,
    };
    const next = slot.status === 'assigned' ? transitionSlot(s, slot.id, 'running', patch, now) : s;
    result.spawned.push(unit(batchId));
    return next;
  });
}

function evictOffender(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  offender: number,
  attribution: AttributionMethod,
  now: Date,
  result: BatchTickResult
): void {
  const loaded = deps.store.load();
  const recorded = findBatch(loaded, batchId);
  if (!recorded) return;
  const { ranges, incomplete } = evictionRanges(deps, recorded, offender);
  const state = patchBatch(loaded, batchId, { ranges }, now);
  const batch = findBatch(state, batchId) ?? recorded;
  const rDeps = recoveryDeps(deps, config, batch, now);
  const outcome = evictMembers(
    state,
    batchId,
    { issues: [offender], reason: 'suite-red-after-fix', attribution, ranges, incomplete },
    rDeps
  );
  deps.store.withLock((s) => ({
    state: applyBatchAndIssues(
      s,
      outcome.state,
      batchId,
      [...new Set([...outcome.requeued, ...outcome.parked, ...(outcome.dissolve?.parked ?? [])])],
      batch.members
    ),
    result: undefined,
  }));
  // #810: `dissolve.blocked` — a full dissolve refused over validated
  // members; the batch is blocked for an operator, not validating.
  if (outcome.dissolved || outcome.dissolve?.blocked === true) {
    if (outcome.dissolve?.blocked === true) stopAndReleaseBlocked(deps, batchId, now);
    result.failed.push(unit(batchId));
    return;
  }
  if (outcome.suite?.ok) {
    deps.store.withLock((s) => ({
      state: readmitAfterValidation(s, batchId, now).state,
      result: undefined,
    }));
  }
}

/**
 * The green-gate exit of `validating` (#815 — one step for `runValidate`,
 * `evictOffender` and, since #1308, `reconcileFixSlot`): a member admitted while the suite ran sends the batch back
 * to `executing` (the suite must run again before final review); otherwise it
 * moves on to `reviewing`. A batch no longer `validating` is left untouched
 * (`admitted: false`, so the caller falls through to the tail spawn).
 */
function readmitAfterValidation(
  s: SchedState,
  batchId: string,
  now: Date
): { state: SchedState; admitted: boolean } {
  const b = findBatch(s, batchId);
  if (!b || b.status !== 'validating') return { state: s, admitted: false };
  if (b.executing_member < b.members.length) {
    return {
      state: transitionBatch(
        s,
        batchId,
        'executing',
        // #809: a parallel batch spawns every run-less member itself.
        isParallelBatch(b) ? {} : { executing_member: b.executing_member + 1 },
        now
      ),
      admitted: true,
    };
  }
  return { state: transitionBatch(s, batchId, 'reviewing', {}, now), admitted: false };
}

// --- Reconcile a batch currently holding a live/exited slot ---

/**
 * After a member leaves `executing` (green, gate-failed, or self-blocked):
 * advance to the next member, or — on the last member — transition to
 * `validating` and run the aggregate suite. Shared by every exit from
 * `reconcileMemberSlot` so the pointer-advance rail exists once.
 */
/** The outcome of a one-shot claim on a member's resolution (#613). */
interface MemberClaim {
  claimed: boolean;
  observed: number | null;
  status: BatchStatus | null;
}

/**
 * The one-shot claim on resolving `currentMember` (#613). Transitions the batch only while
 * it is still `executing` on exactly that member; `false` means another call already
 * claimed it (a duplicate dispatch of the same eviction/completion, or a re-entrant tick)
 * and this caller must journal nothing and spawn nothing. Advancing anyway would validate a
 * batch that already validated, or skip past a member that has not run at all — which is
 * precisely how one member's eviction record ends up naming the member the batch already
 * advanced past while the next member gets no record.
 *
 * Written once and called from both arms so the two can never drift apart: they are the
 * same claim, differing only in what they transition to.
 */
function claimMemberResolution(
  deps: BatchDispatchDeps,
  batchId: string,
  currentMember: number,
  now: Date,
  next: (b: BatchEntry) => { to: BatchStatus; patch: Partial<BatchEntry> }
): MemberClaim {
  return deps.store.withLock<MemberClaim>((s) => {
    const b = findBatch(s, batchId);
    if (!b || b.status !== 'executing' || b.executing_member !== currentMember) {
      return {
        state: s,
        result: {
          claimed: false,
          observed: b?.executing_member ?? null,
          status: b?.status ?? null,
        },
      };
    }
    const { to, patch } = next(b);
    return {
      state: transitionBatch(s, batchId, to, patch, now),
      result: { claimed: true, observed: b.executing_member, status: b.status },
    };
  });
}

/** Journal a lost claim so a batch that stops advancing never does so silently (#613). */
function journalAdvanceSkipped(
  deps: BatchDispatchDeps,
  batchId: string,
  memberIssue: number,
  currentMember: number,
  claim: { observed: number | null; status: BatchStatus | null }
): void {
  journalEvent(deps, 'member-advance-skipped', unit(batchId), {
    issue: memberIssue,
    detail: `another resolution already advanced past member ${currentMember} (batch is now executing_member=${claim.observed ?? 'gone'}, status=${claim.status ?? 'gone'}) — no second member-advanced and no second continuation`,
  });
}

function advanceMemberOrValidate(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  memberCount: number,
  currentMember: number,
  memberIssue: number,
  now: Date,
  result: BatchTickResult,
  /** What the caller's `teardownMemberWorktree` did with the member's tree (#855). */
  serialTeardown: SerialTreeTeardown | null
): void {
  // #809: a parallel batch reaches this serial rail only through `sched resume
  // --batch` resolving its gate-inconclusive member — hand back to the
  // parallel rail instead of advancing a serial member pointer.
  const current = findBatch(deps.store.load(), batchId);
  if (current && isParallelBatch(current)) {
    settleParallelResume(deps, batchId, memberIssue, now, serialTeardown);
    advanceParallelBatch(deps, config, dispatch, batchId, now, result);
    return;
  }
  const isLast = currentMember >= memberCount;
  if (isLast) {
    const claim = claimMemberResolution(deps, batchId, currentMember, now, () => ({
      to: 'validating',
      patch: {},
    }));
    if (!claim.claimed) {
      journalAdvanceSkipped(deps, batchId, memberIssue, currentMember, claim);
      return;
    }
    runValidate(deps, config, dispatch, batchId, now, result);
    return;
  }
  const claim = claimMemberResolution(deps, batchId, currentMember, now, (b) => ({
    to: 'executing',
    patch: { executing_member: b.executing_member + 1 },
  }));
  if (!claim.claimed) {
    journalAdvanceSkipped(deps, batchId, memberIssue, currentMember, claim);
    return;
  }
  journalEvent(deps, 'member-advanced', unit(batchId), { issue: memberIssue });
  spawnMemberContinuation(deps, config, dispatch, batchId, now, result);
}

/**
 * Evict the current member and either dissolve, or continue the batch via
 * `advanceMemberOrValidate` — the shared tail of the serial member-failure
 * rails (dead/blocked, the incremental gate below, the wrong-procedure
 * evictions, and `sched resume --batch`'s recheck).
 *
 * #844: a caller whose member still holds its slot MUST pass its release as
 * `preWrite` — never release under a separate lock first. `evictMemberDirectly` commits
 * the release with the park/eviction record in one write, so an engine exit
 * cannot leave the member slotless and un-evicted (and so respawned).
 *
 * #613: `evictMemberDirectly`'s duplicate check (#595) is the one atomic,
 * lock-protected claim on "did THIS member's eviction already happen" — so
 * the `unit-failed` journal is emitted inside `evictMemberDirectly`, the
 * moment that claim succeeds and BEFORE the dissolve that claim may trigger,
 * rather than by each caller before it ever calls this function. A caller
 * that journaled `unit-failed` unconditionally, before the claim, could fire
 * it twice for one member (and once for the next member never at all) under
 * a duplicate/re-entrant resolve — the record and the journal must share the
 * same gate or they can disagree about which member the batch is advancing
 * past. Emitting it inside also keeps cause before effect in the journal and
 * survives a kill during the dissolve's shell-outs, which would otherwise
 * leave the eviction record on disk with no line saying why.
 *
 * Exported (not part of the package's `index.ts` public surface — imported
 * directly by `batch-integration.test.ts`) so #613's regression test can
 * call it twice with one stale `BatchEntry` snapshot: the exact "another
 * resolution already claimed this member" condition, which the public
 * `runBatchTick`/`resumeBlockedGate` entry points cannot reproduce since
 * both always read state fresh.
 */
export function evictMemberAndContinue(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  batch: BatchEntry,
  memberIssue: number,
  failure: MemberFailure,
  now: Date,
  result: BatchTickResult,
  /** #844: the member's slot release (or any pre-write) — committed in the eviction's own write. */
  preWrite?: (s: SchedState) => SchedState,
  afterEvict?: () => void
): void {
  const { batchEnded, duplicate } = evictMemberDirectly(
    deps,
    config,
    batchId,
    memberIssue,
    failure,
    now,
    preWrite
  );
  if (duplicate) return;
  afterEvict?.();
  if (batchEnded) {
    result.failed.push(unit(batchId));
    return;
  }
  continuePastEvictedMember(deps, config, dispatch, batchId, batch, memberIssue, now, result);
}

/**
 * The serial rail after a member's eviction has been recorded: tear its tree
 * down and advance. Also the crash recovery for an engine that died between
 * the eviction's write and this advance (#844) — `spawnMemberContinuation`
 * finds the batch still pointing at a member already in `evictions[]` and
 * continues from here instead of respawning it. `advanceMemberOrValidate`'s
 * one-shot claim (#613) keeps a re-entry from advancing twice.
 */
function continuePastEvictedMember(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  batch: BatchEntry,
  memberIssue: number,
  now: Date,
  result: BatchTickResult
): void {
  // #677: the evicted member's commits never landed (eviction is the
  // pre-landing rail), so there is nothing to revert on the integration
  // branch — but its worktree/branch must go, or the next tick's prep for
  // the NEXT member collides with a stale tree. `teardownBatch` already
  // handled it on the dissolved path (the fields are cleared there).
  const serialTeardown = teardownMemberWorktree(deps, batchId, now, false);
  advanceMemberOrValidate(
    deps,
    config,
    dispatch,
    batchId,
    batch.members.length,
    batch.executing_member,
    memberIssue,
    now,
    result,
    serialTeardown
  );
}

/**
 * The incremental gate (#523 AC2, revised #583): typecheck + focused tests
 * via `cap run`, when the repo has a manifest for them — a second,
 * independent check that the member's own self-reported "done" is real,
 * matching this codebase's "never trust a claimed completion" ethos
 * (AC2/#464's `isVerifiedComplete`). Three-way policy: `task-failed` evicts
 * the member directly, same rail as a self-reported block (RFC F.1) — no
 * aggregate suite has run yet, so there is nothing to attribute.
 * `automation-broken`/`capability-unavailable` — the gate itself could not
 * reach a verdict — BLOCK the batch instead of silently proceeding (#583: a
 * script that legitimately could not run its suite must not be read as
 * either a pass or a real failure). Only both `ok` falls through.
 *
 * Three carve-outs from that block rail: an UNDECLARED id skips (#625 — not a
 * verdict, a repo that has not opted in), a TIMEOUT-shaped
 * `automation-broken` skips too (#681 — the capability ran and needed more
 * time than it was given; recorded `capability-unavailable`, the parent's
 * expensive stage covers the member), and so does a capability that ran and
 * DECLINED with exit 3 (#1281 — `gate-skipped-declined:<cap>`, same record and
 * the same coverage by the batch gate).
 *
 * A `task-failed` is itself split in two (#594): its `outputTail` must carry
 * recognizable evidence of a failing test (`hasFailingTestEvidence`) before
 * it is trusted as a red suite. A `task-failed` whose output proves nothing —
 * empty, or only a wrapper script's own framing — did not earn its exit
 * code, and joins the inconclusive case on the block-the-batch path instead
 * of evicting a member for a failure that never happened.
 *
 * Returns `true` when the gate already decided the member's fate (evicted or
 * blocked, both of which `return` from the caller); `false` when no hook is
 * configured or both checks came back `ok`, meaning the caller should treat
 * the member as genuinely complete.
 */
function runIncrementalGate(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  batch: BatchEntry,
  memberIssue: number,
  now: Date,
  result: BatchTickResult,
  /** The member's slot release — handed to the eviction on `failed` (#844). */
  release: (s: SchedState) => SchedState
): boolean {
  if (batch.worktree === null || !deps.runCapability) return false;
  // #677: the gate judges the member's OWN work — pre-landing, its diff
  // exists only in the member worktree/branch. The shared batch worktree is
  // the fallback for a batch dispatched before member worktrees existed (its
  // members' commits landed directly on the integration branch).
  const worktree = batch.member_worktree ?? batch.worktree;
  const verdict = evaluateIncrementalGate(deps, batchId, worktree, memberIssue, now);
  if (verdict.kind === 'pass') return false;
  if (verdict.kind === 'failed') {
    evictMemberAndContinue(
      deps,
      config,
      dispatch,
      batchId,
      batch,
      memberIssue,
      { reason: verdict.reason, detail: verdict.detail },
      now,
      result,
      release
    );
    return true;
  }
  deps.store.withLock((s) => ({ state: release(s), result: undefined }));
  // #677: F.11's block semantics are "the member's commit stays on the
  // branch, nothing requeued/reverted" — under member worktrees that is
  // true only if the member LANDS before the batch blocks. The block means
  // the gate could not reach a verdict, not that the work is bad, so the
  // verified member joins the integration branch and is there for an
  // operator (or the #686 out-of-band reconcile) to act on. A landing
  // failure blocks the batch with its own reason — same operator outcome.
  const landed = landMemberBranch(deps, batchId, now);
  if (!landed.ok) {
    blockLandingFailure(deps, config, batch, landed.reason, now, result);
    return true;
  }
  blockBatchForOperator(
    deps,
    config,
    batchId,
    { reason: verdict.reason, milestonePhase: 'batch-review' },
    now,
    result
  );
  return true;
}

/** A full object name from `git merge-base` — SHA-1 (40 hex) or SHA-256 (64 hex). */
const FULL_OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The member's fork point off the integration branch (#1284): `git merge-base
 * <integration> HEAD` in the member worktree, trying the local branch first
 * and then `origin/<integration>` — a pool-claimed member worktree may be a
 * separate clone holding only the remote-tracking ref (`claimMemberWorktree`
 * re-points it at `origin/<branch>`). Null when neither resolves; the gate
 * then runs with the branch name alone, as before.
 */
export function resolveMemberForkPoint(
  deps: BatchDispatchDeps,
  worktree: string,
  integrationRef: string
): string | null {
  // The persisted ref reaches git argv — re-validate its shape (#677 review).
  if (!SAFE_REF_RE.test(integrationRef)) return null;
  // Probe which refs exist first: `for-each-ref` exits 0 either way, so the
  // engine's exec does not log a failure on every pool-clone member gate
  // (where the local branch is routinely absent). Exact names only — a
  // pattern also matches refs nested under it.
  const candidates = [`refs/heads/${integrationRef}`, `refs/remotes/origin/${integrationRef}`];
  const existing = new Set(
    (deps.exec('git', ['for-each-ref', '--format=%(refname)', ...candidates], worktree) ?? '')
      .split('\n')
      .map((line) => line.trim())
  );
  for (const ref of candidates) {
    if (!existing.has(ref)) continue;
    const sha = deps.exec('git', ['merge-base', ref, 'HEAD'], worktree)?.trim().toLowerCase();
    if (sha !== undefined && FULL_OBJECT_ID_RE.test(sha)) return sha;
  }
  return null;
}

/** What the incremental gate concluded about one member (#809 split it from its actions). */
type GateVerdict =
  | { kind: 'pass' }
  | { kind: 'failed'; reason: string; detail: string }
  | { kind: 'inconclusive'; reason: string; capability: string };

/**
 * Run the incremental gate's capabilities against one member worktree and
 * reach a verdict — journaling, gate logs and `member_gates` included, but NO
 * state action: serial (`runIncrementalGate`) and parallel
 * (`reconcileParallelMemberSlot`, #809) members act on the verdict
 * differently. See `runIncrementalGate`'s doc for the policy.
 */
function evaluateIncrementalGate(
  deps: BatchDispatchDeps,
  batchId: string,
  worktree: string,
  memberIssue: number,
  now: Date
): GateVerdict {
  const runCapability = deps.runCapability;
  if (!runCapability) return { kind: 'pass' };
  // #1281: tell the capability which batch it gates and the integration
  // branch the member forked from, so a repo script can scope to the
  // member's OWN diff (`git merge-base <ref> HEAD`) rather than one that
  // still includes siblings already landed.
  // Only when the gate runs in a MEMBER worktree: in the shared batch
  // worktree (the pre-#677 fallback) HEAD is the integration branch itself,
  // so that diff would be empty and a scoped script would pass trivially.
  const gatedBatch = findBatch(deps.store.load(), batchId);
  const integrationRef = gatedBatch && worktree !== gatedBatch.worktree ? gatedBatch.branch : null;
  // #1284: the branch NAME may not resolve where the gate runs — a
  // pool-claimed member worktree can live in a separate clone that only has
  // `origin/<branch>` — so also hand over the fork-point SHA itself.
  const forkPoint =
    integrationRef !== null ? resolveMemberForkPoint(deps, worktree, integrationRef) : null;
  const ctx: CapabilityGateContext = {
    batchId,
    ...(integrationRef !== null ? { integrationRef } : {}),
    ...(forkPoint !== null ? { forkPoint } : {}),
    issue: memberIssue,
    // #1303: a step that already passed on this exact state is not repeated
    // after an engine restart. Without a fork point the capability's diff scope
    // is unknown, so it always runs.
    ...(forkPoint !== null ? { resumable: true } : {}),
  };
  const gateResults = ['typecheck.run', 'test.focused'].map((id) => ({
    id,
    ...runCapability(worktree, id, ctx),
  }));
  const rawFailure = gateResults.find((r) => r.outcome === 'task-failed');
  // #625: `capability-unavailable` is NOT an inconclusive verdict — it means
  // the repo never declared this id, i.e. it has not opted into this half of
  // the gate. Blocking on it made batching opt-in per repo behind an
  // undocumented, source-only requirement: a repo declaring neither capability
  // blocked on member 1 with `gate-inconclusive:typecheck.run` and no way to
  // discover why. That is the opposite of the capability layer's contract —
  // declare more, spend fewer tokens; declare nothing, it still works.
  //
  // #583/#585's block-the-batch rail is for `automation-broken`: a DECLARED
  // capability whose machinery could not be trusted. That reasoning does not
  // extend to an id nobody wrote down.
  //
  // `warmColdBatchWorktree` in this same file already draws exactly this
  // distinction for `worktree.prepare`, and the member workflow (member-cycle,
  // #677) runs its own relevance-scoped tests rather than treating a broken
  // capability as fatal. This was the one place that treated it as fatal.
  //
  // Skipping costs EARLY detection, not correctness: the aggregate `test.full`
  // gate still runs before ship, CI still runs on the batch PR, and #562's
  // attribution still pins a red suite to the member that caused it.
  // #681: a timeout is a statement about DURATION, not about the harness's
  // reliability — the capability ran correctly and simply needed more time
  // than it was given (a member touching two workspace roots selects a
  // dependents closure that approaches the whole workspace). It therefore
  // joins #625's skip rail, not the block rail: the gate DECLINES the member
  // (recorded `capability-unavailable` — skip, parent covers it) instead of
  // blocking the batch on `automation-broken`.
  const timedOut = gateResults.filter(isGateTimeout);
  const gateInconclusive = gateResults.find(
    (r) => r.outcome === 'automation-broken' && !isGateTimeout(r)
  );
  // #1281: a capability that ran and DECLINED (exit 3) is not "undeclared" —
  // it joins the timeout's decline rail below with its own reason slug.
  const declinedByCapability = gateResults.filter(isGateDecline);
  const undeclared = gateResults.filter(
    (r) => r.outcome === 'capability-unavailable' && !isGateDecline(r)
  );
  for (const skipped of undeclared) {
    // Journalled per member: a gate that silently does not run is its own
    // trap (#594's shape — absence reading as a verdict). Silence must never
    // be mistaken for a pass.
    //
    // #632: confirmed this fires once per member, not once per tick: the
    // gate runs only on a member dispatch's verified completion, and both
    // rails resolve that member (serial: the pointer advances; parallel:
    // the run leaves `running` and its slot is released) before returning.
    journalEvent(deps, 'gate-skipped', unit(batchId), {
      issue: memberIssue,
      reason: `gate-skipped:${skipped.id}`,
      detail: `cap run ${skipped.id} is not declared by this repo — member judged on the checks that ARE available`,
    });
  }
  for (const declined of timedOut) {
    // Journalled per member with a DISTINCT reason slug (`gate-skipped-timeout`
    // vs #625's `gate-skipped`): an operator reading the journal must see
    // "the gate declined — needed more time" as different from "the gate was
    // never declared", and neither may read as a pass (#594's shape).
    // AC2/AC4: the capability's own output — which carries the resolved
    // package selection (e.g. the `pnpm --filter ...` line) — is what makes
    // the selection breadth visible; it goes to the per-gate log in full,
    // into the journal excerpt, and onto `member_gates.output_tail` with the
    // capability's `duration_ms`, the per-shape gate-cost recording.
    writeGateLog(deps, batchId, declined.id, memberIssue, declined.outputTail);
    journalEvent(deps, 'gate-skipped', unit(batchId), {
      issue: memberIssue,
      reason: `gate-skipped-timeout:${declined.id}`,
      detail: withExcerpt(
        `cap run ${declined.id} ${declined.reason ?? 'timed out'} after member review done — a statement about duration, not the harness's reliability; the parent's expensive stage (aggregate suite + CI) covers this member (#681)`,
        gateDetailExcerpt(declined.outputTail, declined.reason)
      ),
    });
    recordMemberGate(
      deps,
      batchId,
      memberIssue,
      {
        id: declined.id,
        // #681 AC3: record the DECLINE, not a machinery failure — the batch
        // outcome for an ungateable member is `capability-unavailable` (skip,
        // parent covers it), never `automation-broken` (block).
        outcome: 'capability-unavailable',
        outputTail: declined.outputTail,
        durationMs: declined.durationMs,
      },
      now
    );
  }
  for (const declined of declinedByCapability) {
    // #1281: distinct slug (`gate-skipped-declined`) — "the capability ran and
    // said this member needs the full verification" must read differently
    // from "never declared" (#625) and "needed more time" (#681).
    writeGateLog(deps, batchId, declined.id, memberIssue, declined.outputTail);
    journalEvent(deps, 'gate-skipped', unit(batchId), {
      issue: memberIssue,
      reason: `gate-skipped-declined:${declined.id}`,
      detail: withExcerpt(
        `cap run ${declined.id} declined (exit ${declined.exitCode}) after member review done — the capability cannot reach a verdict for this member; the batch gate (aggregate suite + CI) covers it (#1281)`,
        gateDetailExcerpt(declined.outputTail, declined.reason)
      ),
    });
    recordMemberGate(
      deps,
      batchId,
      memberIssue,
      {
        id: declined.id,
        outcome: 'capability-unavailable',
        outputTail: declined.outputTail,
        durationMs: declined.durationMs,
      },
      now
    );
  }
  const earnedFailure =
    rawFailure && hasEarnedFailureEvidence(rawFailure.id, rawFailure.outputTail)
      ? rawFailure
      : undefined;
  const unevidencedFailure = rawFailure && !earnedFailure ? rawFailure : undefined;
  // Record the gate the batch is actually routed on, not merely the worst
  // outcome: an unevidenced `task-failed` alongside a genuine
  // `automation-broken` blocks on the LATTER, and `member_gates` naming the
  // former would contradict `blocked_reason` in `sched status` — and would
  // name a different capability than `resumeBlockedGate` rechecks, since that
  // parses `blocked_reason`.
  const decisiveGate = earnedFailure ?? gateInconclusive ?? unevidencedFailure;
  if (decisiveGate) {
    recordMemberGate(deps, batchId, memberIssue, decisiveGate, now);
  }
  if (earnedFailure) {
    writeGateLog(deps, batchId, earnedFailure.id, memberIssue, earnedFailure.outputTail);
    const excerpt = gateDetailExcerpt(earnedFailure.outputTail, earnedFailure.reason);
    return {
      kind: 'failed',
      reason: `incremental-gate-failed:${earnedFailure.id}`,
      detail: withExcerpt(
        `cap run ${earnedFailure.id} reported task-failed with failing-test evidence after member review done`,
        excerpt
      ),
    };
  }
  const inconclusive = gateInconclusive ?? unevidencedFailure;
  if (inconclusive) {
    const reason = `gate-inconclusive:${inconclusive.id}`;
    writeGateLog(deps, batchId, inconclusive.id, memberIssue, inconclusive.outputTail);
    const excerpt = gateDetailExcerpt(inconclusive.outputTail, inconclusive.reason);
    // #594 AC3: say WHICH of the two block-the-batch branches fired. Both land
    // on `gate-inconclusive:<cap>`, and a later run must not have to re-derive
    // "the capability was broken" from "the capability reported a failure it
    // could not evidence" — the operator's next action differs.
    journalEvent(deps, 'gate-inconclusive', unit(batchId), {
      issue: memberIssue,
      reason,
      detail: withExcerpt(
        `cap run ${inconclusive.id} ${describeInconclusive(inconclusive)} after member review done`,
        excerpt
      ),
    });
    return { kind: 'inconclusive', reason, capability: inconclusive.id };
  }
  return { kind: 'pass' };
}

/**
 * The member is verifiably done — self-reported complete AND (when checked)
 * the incremental gate agrees. Recompute the member's commit range, mark it
 * validated, and advance the batch. Shared by `reconcileMemberSlot`'s
 * immediate "both gate checks ok" fallthrough and `resumeBlockedGate` (#583)
 * — a member confirmed complete via a delayed `sched resume --batch` recheck
 * gets exactly the same treatment as one confirmed complete on the first try.
 * `releaseSlot` is idempotent (a no-op once the slot is already idle), so
 * this is safe to call whether or not the caller already released it.
 */
function completeMemberGate(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  batch: BatchEntry,
  memberIssue: number,
  now: Date,
  result: BatchTickResult
): void {
  // #677 (§J.3): land the member's verified work on the integration branch
  // BEFORE anything reads it — the range recompute below runs `git log` on
  // the batch branch, which only sees the member's commits once landed. The
  // exec calls run OUTSIDE the lock (same invariant as the range recompute's
  // own comment below).
  const landed = landMemberBranch(deps, batchId, now);
  if (!landed.ok) {
    blockLandingFailure(deps, config, batch, landed.reason, now, result);
    return;
  }
  // The commit-range recompute (`git log`) is a blocking subprocess call — it
  // must run OUTSIDE the lock, like every other exec in this module; the
  // result then lands as a pure data patch under the lock (Convention review:
  // `recordRanges` used to run `git log` INSIDE the withLock mutator, which
  // is exactly what `engine.ts`'s own "a slow git call never holds the lock"
  // invariant exists to prevent).
  const ranges = batchMemberRanges(deps, batch);
  deps.store.withLock((s) => {
    // #629: a verified member completion is proof dispatch is healthy —
    // reset the confirmed-failure streak, mirroring the per-issue path's
    // `resetDispatchApiErrorStreak` on its own verified-complete branch, or a
    // healthy member sandwiched between two unrelated api-error hits (this
    // one and a later one on the tail/report agent) would be invisible to
    // the streak and could still tip it into a false-positive pause.
    let n = resetDispatchApiErrorStreak(releaseSlot(s, batchId, now));
    n = patchBatch(n, batchId, { ranges }, now);
    n = advanceMemberToValidated(n, memberIssue, now);
    return { state: n, result: undefined };
  });
  result.completed.push(unit(batchId));
  // #677: the member's tree is done serving — landed, ranges recomputed.
  // Teardown before the advance so the next member's prep cannot collide
  // with this tree's cleanup.
  const serialTeardown = teardownMemberWorktree(deps, batchId, now, true);
  advanceMemberOrValidate(
    deps,
    config,
    dispatch,
    batchId,
    batch.members.length,
    batch.executing_member,
    memberIssue,
    now,
    result,
    serialTeardown
  );
}

/**
 * `sched resume --batch <id>` (#583 AC4): an operator-triggered, synchronous
 * one-shot recheck of a batch blocked on `gate-inconclusive:<capabilityId>`
 * — re-runs exactly that capability against the current member and resolves
 * the block:
 *
 * - still `automation-broken`/`capability-unavailable` → stays `blocked`,
 *   no state change (the capability still isn't fixed).
 * - a TIMEOUT-shaped `automation-broken` (#681) → the block dissolves: the
 *   gate declines the member (`capability-unavailable`, skip — the parent's
 *   expensive stage covers it) and the member completes via the same rail an
 *   `ok` recheck uses. Returns `outcome: 'skipped'`. A recheck that comes
 *   back as the capability's own exit-3 decline (#1281) takes the same route.
 * - `task-failed` with recognizable failing-test evidence (#594,
 *   `hasFailingTestEvidence`) → the member really is broken; evict via the
 *   same rail the live gate uses. `task-failed` with no evidence stays
 *   `blocked`, same as the still-inconclusive case above.
 * - `ok` → the member really was fine; complete it via the same rail the
 *   live gate uses.
 *
 * Deliberately NOT a generic engine tick: `runBatchTick`'s own "executing
 * with no live slot" wedge-recovery path (`spawnMemberContinuation`,
 * unconditional) exists for a dispatch that never happened — reusing it here
 * would redispatch a fresh agent for a member whose work is already
 * committed and reviewed. This function transitions `blocked → executing`
 * and immediately, synchronously, calls the same completion/eviction
 * functions the live gate calls — no intervening tick ever sees the batch
 * `executing` with nothing in flight.
 */
export function resumeBlockedGate(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date
): {
  outcome: 'still-blocked' | 'evicted' | 'completed' | 'skipped';
  capability: string;
  /**
   * Why the batch is still blocked, when it is. Both branches land on
   * `gate-inconclusive:<cap>`, but the operator's next action differs — fix
   * the capability's availability, or fix the wrapper that reports a failure
   * it cannot evidence — so the caller must not have to guess from the detail.
   */
  blockedBy?: 'inconclusive' | 'unevidenced-failure';
  /**
   * Why the gate was skipped, when `outcome` is `skipped` (#1284): the
   * recheck TIMED OUT (#681) or the capability DECLINED (#1281). The two
   * read differently to an operator, so the caller must not print one for
   * the other.
   */
  skippedBy?: 'timeout' | 'declined';
  detail?: string;
} {
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch) throw new SchedNotFoundError(`Batch not found: ${batchId}`);
  // A gate recheck can immediately advance to the next provider dispatch, so
  // it must use the batch's recorded profile rather than the engine default.
  const batchDispatch =
    batch.dispatch_profile === null
      ? dispatch
      : resolveProfiledDispatch(config, batch.dispatch_profile);
  if (batch.status !== 'blocked' || !batch.blocked_reason?.startsWith('gate-inconclusive:')) {
    // #677 review: the landing-failure blocks have no resume verb — name the
    // actual reason and the operator path instead of a bare illegal-transition
    // error that reads like a bug.
    if (batch.status === 'blocked') {
      throw new SchedNotFoundError(
        `Batch ${batchId} is blocked on '${batch.blocked_reason ?? '?'}', which has no gate recheck (a batch blocked over landed work — dissolve-refused / tail-blocked / members-mismatch / respawn-cap:tail / suite-unreadable — resumes via \`sched resume --batch\`, #822): inspect the batch worktree/state named in its journal, then \`sched abandon --batch ${batchId}\` if it is a dead end`
      );
    }
    throw new IllegalTransitionError('batch', batch.status, 'executing');
  }
  const capabilityId = batch.blocked_reason.slice('gate-inconclusive:'.length);
  const memberIssue = batch.members[batch.executing_member - 1];
  if (batch.worktree === null || !deps.runCapability || memberIssue === undefined) {
    throw new SchedNotFoundError(
      `Batch ${batchId} has no worktree/current member/gate hook to recheck`
    );
  }
  const recheck = deps.runCapability(
    // #677: recheck the member's OWN tree — pre-landing, the member's diff
    // exists only in its worktree; a batch-worktree recheck would test a
    // tree missing the change and trivially pass it. The fallback preserves
    // the pre-#677 behavior for a batch blocked before member worktrees
    // existed (its member's commits were already on the integration branch).
    batch.member_worktree ?? batch.worktree,
    capabilityId,
    // #1281: no `integrationRef` here — the live gate LANDS the member before
    // blocking, so on a recheck its fork point may already equal HEAD and a
    // script scoping to `merge-base(<ref>, HEAD)` would see an empty diff and
    // pass trivially. Without it the script keeps its own default scope.
    { batchId, issue: memberIssue }
  );
  const result = emptyResult();
  const excerpt = gateDetailExcerpt(recheck.outputTail, recheck.reason);

  // #681: a recheck can classify what the batch blocked on as a TIMEOUT —
  // the capability ran correctly and needed more time than it was given,
  // which is a statement about duration, not about the harness's
  // reliability. That is not a verdict the batch may stay blocked on:
  // unblock and complete the member via the same rail an `ok` recheck uses,
  // recording the decline (`capability-unavailable` — skip, the parent's
  // expensive stage covers it) so the batch outcome never reads as a
  // machinery failure that never existed.
  // #1281: a recheck that comes back as the capability's own DECLINE (exit
  // 3) dissolves the block the same way — re-running a gate that declines
  // would otherwise decline again on every resume, leaving the batch blocked
  // for good.
  const timedOut = isGateTimeout(recheck);
  if (timedOut || isGateDecline(recheck)) {
    writeGateLog(deps, batchId, capabilityId, memberIssue, recheck.outputTail);
    journalEvent(deps, 'gate-skipped', unit(batchId), {
      issue: memberIssue,
      reason: timedOut
        ? `gate-skipped-timeout:${capabilityId}`
        : `gate-skipped-declined:${capabilityId}`,
      detail: withExcerpt(
        timedOut
          ? `sched resume --batch: cap run ${capabilityId} ${recheck.reason ?? 'timed out'} on recheck — gate declines, member stands; the parent's expensive stage (aggregate suite + CI) covers it (#681)`
          : `sched resume --batch: cap run ${capabilityId} declined (exit ${recheck.exitCode}) on recheck — member stands; the batch gate (aggregate suite + CI) covers it (#1281)`,
        excerpt
      ),
    });
    deps.store.withLock((s) => ({
      state: patchBatch(
        transitionBatch(s, batchId, 'executing', {}, now),
        batchId,
        { blocked_reason: null },
        now
      ),
      result: undefined,
    }));
    recordMemberGate(
      deps,
      batchId,
      memberIssue,
      {
        id: capabilityId,
        outcome: 'capability-unavailable',
        outputTail: recheck.outputTail,
        durationMs: recheck.durationMs,
      },
      now
    );
    completeMemberGate(deps, config, batchDispatch, batchId, batch, memberIssue, now, result);
    return {
      outcome: 'skipped',
      capability: capabilityId,
      skippedBy: timedOut ? 'timeout' : 'declined',
      detail: excerpt,
    };
  }

  recordMemberGate(deps, batchId, memberIssue, { id: capabilityId, ...recheck }, now);

  if (recheck.outcome === 'automation-broken' || recheck.outcome === 'capability-unavailable') {
    // Still inconclusive: leave an audit trail (log + journal) exactly like
    // the live gate does, even though the batch stays `blocked` — otherwise
    // a repeated `sched resume --batch` leaves no record of when it was last
    // checked or what it said (#583 review).
    writeGateLog(deps, batchId, capabilityId, memberIssue, recheck.outputTail);
    journalEvent(deps, 'gate-inconclusive', unit(batchId), {
      issue: memberIssue,
      reason: `gate-inconclusive:${capabilityId}`,
      detail: withExcerpt(
        `sched resume --batch: cap run ${capabilityId} still reports ${recheck.outcome} on recheck`,
        excerpt
      ),
    });
    return {
      outcome: 'still-blocked',
      capability: capabilityId,
      blockedBy: 'inconclusive',
      detail: excerpt,
    };
  }

  // A recheck can still come back `task-failed` with no evidence behind it
  // (#594) — the same routing the live gate applies, so a resumed batch
  // never evicts a member for a failure `hasFailingTestEvidence` cannot
  // confirm.
  if (
    recheck.outcome === 'task-failed' &&
    !hasEarnedFailureEvidence(capabilityId, recheck.outputTail)
  ) {
    writeGateLog(deps, batchId, capabilityId, memberIssue, recheck.outputTail);
    journalEvent(deps, 'gate-inconclusive', unit(batchId), {
      issue: memberIssue,
      reason: `gate-inconclusive:${capabilityId}`,
      detail: withExcerpt(
        `sched resume --batch: cap run ${capabilityId} still reports task-failed with no failing-test evidence on recheck`,
        excerpt
      ),
    });
    return {
      outcome: 'still-blocked',
      capability: capabilityId,
      blockedBy: 'unevidenced-failure',
      detail: excerpt,
    };
  }

  const unblock = (s: SchedState): SchedState =>
    patchBatch(
      transitionBatch(s, batchId, 'executing', {}, now),
      batchId,
      { blocked_reason: null },
      now
    );

  if (recheck.outcome === 'task-failed') {
    const reason = `incremental-gate-failed:${capabilityId}`;
    writeGateLog(deps, batchId, capabilityId, memberIssue, recheck.outputTail);
    evictMemberAndContinue(
      deps,
      config,
      batchDispatch,
      batchId,
      batch,
      memberIssue,
      {
        reason,
        detail: withExcerpt(
          `sched resume --batch: cap run ${capabilityId} reported task-failed on recheck`,
          excerpt
        ),
      },
      now,
      result,
      // #844: the unblock commits with the eviction — two writes left a
      // slotless `executing` batch whose un-evicted member the wedge arm
      // then respawned.
      unblock
    );
    return { outcome: 'evicted', capability: capabilityId, detail: excerpt };
  }

  deps.store.withLock((s) => ({ state: unblock(s), result: undefined }));

  journalEvent(deps, 'external-advance', unit(batchId), {
    issue: memberIssue,
    detail: `sched resume --batch: cap run ${capabilityId} reported ok on recheck`,
  });
  completeMemberGate(deps, config, batchDispatch, batchId, batch, memberIssue, now, result);
  return { outcome: 'completed', capability: capabilityId };
}

/**
 * Record one member dispatch's tokens/cost to `runs.jsonl` (#564) — the
 * `batch-dispatch.ts` analogue of `engine.ts`'s `recordDispatchRunLog`.
 * Batch members never go through `engine.ts`'s per-unit spawn/record path
 * (`spawnMember` calls `deps.spawnDeps.spawn()` directly), so #524's capture
 * never covered them; this closes that gap using the exact same
 * `buildSchedRunLogEntry`/`appendSchedRunLog` machinery, attributed to
 * `issue:<memberIssue>` — the SAME unit scheme ordinary issue dispatches use,
 * so a member's cost shows up in the default `sched stats` view with no new
 * unit format for the read side to special-case.
 *
 * Exactly-once per dispatch, mirroring `recordDispatchRunLog`'s own
 * invariant: called from both of `reconcileMemberSlot`'s exit branches
 * (member complete, member blocked/dead) — a batch never redispatches the
 * same member slot (an evicted member is parked, #810, and any later
 * full-cycle run is an independent unit), so unlike `engine.ts`'s per-unit log, a member's log file is
 * always one-shot and reading from offset 0 is always correct.
 */
function prepareMemberRunLog(
  deps: BatchDispatchDeps,
  dispatch: ResolvedDispatch,
  state: SchedState,
  batchId: string,
  /** 1-based member index — names the per-member log file (serial: `executing_member`; parallel: `MemberRun.index`). */
  memberIndex: number,
  memberIssue: number,
  slot: SlotEntry,
  now: Date
): { lastTool: string | null; append: () => void } | null {
  if (slot.status !== 'running' || slot.spawned_at === null) {
    journalEvent(deps, 'run-log-skipped', unit(batchId), {
      issue: memberIssue,
      reason: slot.spawned_at === null ? 'never-spawned' : `already-recorded-${slot.status}`,
      slot: slot.id,
    });
    return null;
  }

  // Same effective tier `spawnMember` dispatched at (#771), so the run log
  // records the model that actually ran.
  const memberEntry = findEntry(state, memberIssue);
  const tier: ModelTier = memberEntry ? memberDispatchTier(memberEntry) : 'mid';
  const { cmd, model } = resolveTierSpawn(dispatch, tier, memberIssue);
  const logFile = batchMemberLogPath(deps.store.runsDir, batchId, memberIndex, memberIssue);
  // #629: fenced to THIS dispatch's slice (`log_offset_at_spawn`, stamped by
  // `spawnMember`/`spawnMemberContinuation` at spawn time) rather than a
  // fixed byte-0 read. Before #629 a member log never outlived one attempt
  // (eviction was the only exit besides completion), so byte-0 was safe; a
  // confirmed-API-error hold now retries the SAME member in place, appending
  // a SECOND attempt to the same file — an unfenced read would double-count
  // the first attempt's tokens into the second's `runs.jsonl` entry, exactly
  // the #524 divergence this telemetry system exists to prevent.
  const logContent = readDispatchLog(logFile, slot.log_offset_at_spawn ?? 0);

  const runEntry = buildSchedRunLogEntry({
    unit: `issue:${memberIssue}`,
    role: 'batch-member',
    cmd0: cmd[0],
    cmd,
    logContent,
    spawnedAt: slot.spawned_at,
    completedAt: now,
    configuredModel: model,
    cwd: deps.repoDir,
    tier,
  });

  return {
    lastTool: parseLastToolUse(logContent),
    append: () =>
      finalizeRunLogEntry(
        runEntry,
        logContent,
        deps.homeDir,
        (event, extra) => journalEvent(deps, event, unit(batchId), extra),
        { issue: memberIssue, log: logFile }
      ),
  };
}

function recordMemberRunLog(
  deps: BatchDispatchDeps,
  dispatch: ResolvedDispatch,
  state: SchedState,
  batchId: string,
  memberIndex: number,
  memberIssue: number,
  slot: SlotEntry,
  now: Date
): string | null {
  const runLog = prepareMemberRunLog(
    deps,
    dispatch,
    state,
    batchId,
    memberIndex,
    memberIssue,
    slot,
    now
  );
  if (runLog === null) return null;
  runLog.append();
  return runLog.lastTool;
}

/**
 * #622: the milestone a member dispatch's fate is read from.
 *
 * Returns the LAST milestone this dispatch posted that is terminal for a
 * member — complete (`review/done mode=slot`) or blocked (`blocked
 * mode=slot`) — falling back to the newest milestone when the dispatch
 * produced no terminal one, and to `latestMilestone` entirely when the
 * ground truth cannot enumerate a window.
 *
 * "Last terminal" rather than "last": a member may post a non-terminal
 * catch-up milestone after finishing (the observed case: `review done` then
 * `implement done` fifteen seconds later), and a reader that takes the
 * newest concludes the unit never finished. It is also "last" rather than
 * "first" so a member that posts `blocked` and then genuinely completes, or
 * vice versa, is judged on its final word.
 *
 * The tri-state contract is preserved exactly: `undefined` still means the
 * poll failed and the caller must pause.
 */
function terminalMilestoneForDispatch(
  deps: BatchDispatchDeps,
  memberIssue: number,
  slot: SlotEntry
): GroundTruthMilestone | null | undefined {
  const latest = deps.groundTruth.latestMilestone(memberIssue);
  if (latest === undefined) return undefined; // unreachable — pause
  const since = slot.spawned_at;
  if (since === null || deps.groundTruth.milestonesSince === undefined) return latest;

  const window = deps.groundTruth.milestonesSince(memberIssue, since);
  // A failed enumeration is NOT fatal here — the caller already has a usable
  // answer from `latestMilestone`. Degrade to it rather than pausing the
  // batch on a secondary read.
  if (window === undefined) return latest;

  for (let i = window.length - 1; i >= 0; i--) {
    const m = window[i];
    if (m === undefined) continue;
    if (isMemberComplete(m, since) || isMemberBlocked(m, since)) return m;
  }
  return latest;
}

/** What one member dispatch's ground truth says this tick — shared by the serial and parallel (#809) rails. */
type MemberDispatchRead =
  | { kind: 'unreachable' }
  | { kind: 'complete' }
  | {
      kind: 'pending';
      milestone: GroundTruthMilestone | null;
      dead: boolean;
      blockedNow: boolean;
      /** #822: this dispatch posted a full-cycle-shaped milestone (`isWrongProcedureMilestone`). */
      wrongProcedure: boolean;
    };

/**
 * Read one member dispatch's fate: the fenced terminal milestone (#575/#605/
 * #622) plus liveness, journaling a stale terminal milestone once per
 * dispatch (#610). Pure reading — the caller acts on the result.
 */
function readMemberDispatch(
  deps: BatchDispatchDeps,
  batchId: string,
  memberIssue: number,
  slot: SlotEntry,
  now: Date
): MemberDispatchRead {
  const dead = slot.pid !== null && !deps.spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined);
  // #622: the milestone this DISPATCH's fate should be read from — the last
  // TERMINAL one it posted, not merely the newest one on the issue.
  //
  // `latestMilestone` alone gets this wrong in a way that evicts finished
  // work: a member posted `review done` at 12:52:37 and a catch-up
  // `implement done` at 12:52:52, and the engine — seeing only the newest —
  // concluded the unit never finished and evicted it, despite a pushed
  // commit and 7/7 conformance. `review done` satisfied every condition
  // `isMemberComplete` checks except being last.
  //
  // Searching the dispatch's own milestones does NOT weaken #575/#605's
  // fence: the window starts at `spawned_at`, so a previous run's terminal
  // milestone is excluded by construction rather than by predicate. When the
  // ground truth cannot answer (older implementation, or an unreachable
  // poll) this degrades to the previous latest-only behaviour.
  const milestone = terminalMilestoneForDispatch(deps, memberIssue, slot);
  if (milestone === undefined) return { kind: 'unreachable' }; // pause this batch's decisions

  // #575 / #605: fence to THIS member dispatch's `spawned_at` — a member
  // re-added to a fresh batch run after a PREVIOUS batch already posted a
  // terminal `mode=slot` milestone (pilot re-run, requeue-with-context, and
  // above all RFC-0001 F.8's requeue of every member of a dissolved batch)
  // must not read as instantly finished against that stale milestone. Mirrors
  // the per-issue fence in `engine.ts`'s `reconcileRunning`/
  // `completeUnitOrRecover` — same bug class, same fix, different predicates
  // (`isMemberComplete`/`isMemberBlocked` vs `isVerifiedComplete`).
  //
  // BOTH terminal predicates are fenced, and it took losing a batch to learn
  // why: #575 fenced only `isMemberComplete`, so a stale `blocked mode=slot`
  // still evicted a healthy member mid-run and the journal reported the OLD
  // run's `reason=`, naming a precondition that had already been fixed.
  const staleTerminal =
    milestone !== null &&
    ((isMemberComplete(milestone) && !isMemberComplete(milestone, slot.spawned_at)) ||
      (isMemberBlocked(milestone) && !isMemberBlocked(milestone, slot.spawned_at)));
  // #610: this dispatch's own spawned_at IS the fence value the two
  // predicates above already key on — reusing it here as the "already
  // journalled" marker means a fresh dispatch (new spawned_at) invalidates
  // the marker for free, with no reset needed at any spawn site. Without the
  // gate this re-fired every tick for as long as the stale milestone stayed
  // latest — once every reconcile interval for the member's whole run.
  if (staleTerminal && slot.stale_milestone_ignored_for !== slot.spawned_at) {
    journalEvent(deps, 'stale-milestone-ignored', unit(batchId), {
      issue: memberIssue,
      slot: slot.id,
      run: milestone.run,
      // The engine's OWN decision time — `milestone.at` is kept separately so
      // an operator can still see how old the stale milestone actually is.
      at: now.toISOString(),
      milestone_at: milestone.at,
      detail: `${milestone.status === 'blocked' ? 'blocked' : 'complete'} milestone predates dispatch spawned_at=${slot.spawned_at}`,
    });
    deps.store.withLock((s) => ({
      state: patchSlot(s, slot.id, { stale_milestone_ignored_for: slot.spawned_at }, now),
      result: undefined,
    }));
  }

  if (isMemberComplete(milestone, slot.spawned_at)) return { kind: 'complete' };
  return {
    kind: 'pending',
    milestone,
    dead,
    blockedNow: isMemberBlocked(milestone, slot.spawned_at),
    wrongProcedure: isWrongProcedureMilestone(milestone, slot.spawned_at),
  };
}

/**
 * #822: whether a wrong-procedure read counts against THIS dispatch of
 * `memberIssue`. After a re-prompt, only a milestone posted strictly after
 * the re-prompt does: the killed first dispatch's milestones still sit
 * inside the respawn's 60s fence tolerance and would otherwise evict the
 * member the moment it respawns. No tolerance here — the engine and the
 * member's CLI stamp times on the same host.
 */
function wrongProcedureCounts(
  batch: BatchEntry,
  memberIssue: number,
  read: { wrongProcedure: boolean; milestone: GroundTruthMilestone | null }
): boolean {
  if (!read.wrongProcedure || read.milestone === null) return false;
  const prior = batch.reprompted_members.find((r) => r.issue === memberIssue);
  if (prior === undefined) return true;
  const at = Date.parse(read.milestone.at);
  const repromptedAt = Date.parse(prior.reprompted_at);
  return Number.isNaN(at) || Number.isNaN(repromptedAt) ? false : at > repromptedAt;
}

/**
 * A kill timestamp that belongs to the slot's CURRENT dispatch, or null
 * (#844): one stamped before `spawned_at` was for an earlier dispatch in the
 * same slot, and an unparseable or future one is no anchor at all.
 */
function currentDispatchStamp(
  stamp: string | null,
  spawnedAt: string | null,
  now: Date
): string | null {
  if (stamp === null) return null;
  const at = Date.parse(stamp);
  if (Number.isNaN(at)) return null;
  if (spawnedAt !== null && at < Date.parse(spawnedAt)) return null;
  // A future stamp (clock step, hand edit) would make the elapsed time
  // negative and switch the escalation off for good — re-stamp instead.
  if (at > now.getTime()) return null;
  return stamp;
}

/**
 * Stop the slot's agent before a decision that must not run alongside it
 * (#844). Returns waiting while alive, gone once dead (or without a pid),
 * and unkillable once SIGKILL's bound expires and the batch blocks.
 *
 * The first sight sends SIGTERM, stamps `kill_sent_at` and journals
 * `member-stop-requested` once; each later tick
 * re-sends SIGTERM until the agent has outlived it by `KILL_ESCALATION_MS`,
 * then sends SIGKILL (to its process group — `SpawnDeps.kill`) and journals
 * `kill-escalated` once (`kill_escalated_at`). Pre-#844 this path re-sent
 * SIGTERM forever, so an agent ignoring it held its member indefinitely.
 */
function stopAgentBeforeDeciding(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  memberIssue: number,
  slot: SlotEntry,
  now: Date,
  result: BatchTickResult,
  reason: 'wrong-procedure' | 'member-complete'
): 'waiting' | 'gone' | 'unkillable' {
  if (!agentAlive(deps, slot)) return 'gone';
  const pid = slot.pid as number;
  const pidStart = slot.pid_start ?? undefined;
  const sentAt = currentDispatchStamp(slot.kill_sent_at, slot.spawned_at, now);
  const aliveForMs = sentAt === null ? 0 : now.getTime() - Date.parse(sentAt);
  const escalate = sentAt !== null && aliveForMs >= KILL_ESCALATION_MS;
  // `kill` refuses a pid whose recorded identity no longer matches (reused by
  // another process): the agent we spawned is gone, so stop waiting on it.
  if (!deps.spawnDeps.kill(pid, pidStart, escalate ? 'SIGKILL' : 'SIGTERM')) return 'gone';
  const escalatedAt = currentDispatchStamp(slot.kill_escalated_at, slot.spawned_at, now);
  const ineffective =
    escalatedAt !== null && now.getTime() - Date.parse(escalatedAt) >= KILL_ESCALATION_MS;
  if (ineffective) {
    const firstIneffective =
      currentDispatchStamp(slot.kill_ineffective_at, slot.spawned_at, now) === null;
    if (firstIneffective) {
      deps.store.withLock((s) => ({
        state: patchSlot(s, slot.id, { kill_ineffective_at: now.toISOString() }, now),
        result: undefined,
      }));
      journalEvent(deps, 'kill-ineffective', unit(batchId), {
        issue: memberIssue,
        pid,
        slot: slot.id,
        detail: `agent remained alive ${KILL_ESCALATION_MS / 1000}s after SIGKILL — blocking for operator`,
      });
    }
    // A crash after the stamp but before the block must finish the block on
    // the next tick; the stamp deduplicates telemetry, not the transition.
    blockBatchForOperator(deps, config, batchId, { reason: 'agent-unkillable' }, now, result);
    return 'unkillable';
  }
  const firstEscalation =
    escalate && currentDispatchStamp(slot.kill_escalated_at, slot.spawned_at, now) === null;
  if (sentAt === null || firstEscalation) {
    deps.store.withLock((s) => {
      const live = s.slots.find((x) => x.id === slot.id);
      // Only the slot still holding THIS agent — never a later dispatch's.
      if (!live || live.unit !== slot.unit || live.pid !== pid) {
        return { state: s, result: undefined };
      }
      const stamp = now.toISOString();
      return {
        state: patchSlot(
          s,
          slot.id,
          sentAt === null
            ? { kill_sent_at: stamp, kill_escalated_at: null }
            : { kill_escalated_at: stamp },
          now
        ),
        result: undefined,
      };
    });
  }
  if (sentAt === null) {
    journalEvent(deps, 'member-stop-requested', unit(batchId), {
      reason,
      issue: memberIssue,
      pid,
      slot: slot.id,
      detail: `SIGTERM sent — waiting for the agent to exit before deciding (SIGKILL after ${KILL_ESCALATION_MS / 1000}s)`,
    });
  }
  if (firstEscalation) {
    journalEvent(deps, 'kill-escalated', unit(batchId), {
      issue: memberIssue,
      pid,
      slot: slot.id,
      detail: `agent still alive ${Math.round(aliveForMs / 1000)}s after SIGTERM (bound ${KILL_ESCALATION_MS / 1000}s) — sent SIGKILL (to its process group where available)`,
    });
  }
  return 'waiting';
}

/**
 * #822 (#810 proposal 3): the member's dispatch ran the wrong procedure (a
 * full-cycle-shaped trail — imboard #4174 ran full-cycle as a batch member).
 * That is a dispatch mistake, not the member's work failing, so the first
 * time it is RE-PROMPTED: a live agent is stopped (a full-cycle run left going
 * would open its own PR), the slot is released, and the member is recorded in
 * `reprompted_members` — the wedge arm (serial) or `spawnParallelMembers`
 * (parallel) respawns it in place, in the same worktree, with
 * `wrongProcedureDirective` appended. Returns `'evict'` when the member was
 * already re-prompted once: the caller evicts it `wrong-procedure`. On
 * `'evict'` the slot is NOT released here — the caller passes `release` to
 * `evictMemberAndContinue`/`evictParallelMember`, which commits it in the
 * eviction's own write (#844).
 */
function repromptWrongProcedure(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  memberIssue: number,
  milestoneAt: string,
  slot: SlotEntry,
  release: (s: SchedState) => SchedState,
  now: Date,
  result: BatchTickResult
): 'waiting' | 'reprompted' | 'evict' {
  // Never respawn into (or release) a worktree the old agent is still in: a
  // dying full-cycle run could still push, post, or open a PR. Signal it and
  // decide on a later tick, once it is gone — and so the re-prompt's
  // `reprompted_at` fence postdates everything it could still post.
  if (
    stopAgentBeforeDeciding(
      deps,
      config,
      batchId,
      memberIssue,
      slot,
      now,
      result,
      'wrong-procedure'
    ) !== 'gone'
  )
    return 'waiting';
  const outcome = deps.store.withLock((s) => {
    const b = findBatch(s, batchId);
    if (!b || b.reprompted_members.some((r) => r.issue === memberIssue)) {
      // #844: NOT released here — the caller's eviction commits the release
      // in its own write, so a crash in between cannot leave the member
      // slotless and un-evicted (and so respawned).
      return { state: s, result: 'evict' as const };
    }
    const released = release(s);
    return {
      state: patchBatch(
        released,
        batchId,
        {
          reprompted_members: [
            ...b.reprompted_members,
            { issue: memberIssue, milestone_at: milestoneAt, reprompted_at: now.toISOString() },
          ],
        },
        now
      ),
      result: 'reprompted' as const,
    };
  });
  if (outcome === 'reprompted') {
    journalEvent(deps, 'member-reprompted', unit(batchId), {
      issue: memberIssue,
      reason: 'wrong-procedure',
      milestone_at: milestoneAt,
      detail: `${WRONG_PROCEDURE_SHAPE} — respawning it once in place with a member-cycle directive`,
    });
  }
  return outcome;
}

/** #822: the evidence line every wrong-procedure journal/eviction names. */
const WRONG_PROCEDURE_SHAPE =
  'member posted a full-cycle-shaped milestone (no batch=/mode=slot key)';

/** #822: the eviction a member earns for running the wrong procedure after its one re-prompt. */
function wrongProcedureFailure(
  lastTool: string | null,
  shippedPr: number | 'unknown' | null = null
): MemberFailure {
  return {
    reason: shippedPr === null ? 'wrong-procedure' : 'wrong-procedure-shipped',
    detail:
      shippedPr === null
        ? `${WRONG_PROCEDURE_SHAPE} again after its one re-prompt`
        : `${WRONG_PROCEDURE_SHAPE} and its full-cycle run already reached ship (PR ${shippedPr === 'unknown' ? 'not named' : `#${shippedPr}`}) — evicted without a re-prompt; close or reconcile that PR by hand`,
    kind: 'evicted',
    extraKv: {
      ...(lastTool ? { last_tool: lastTool } : {}),
      ...(typeof shippedPr === 'number' ? { stray_pr: String(shippedPr) } : {}),
    },
  };
}

/**
 * #822: the one wrong-procedure decision shared by both member rails —
 * `'waiting'` (the old agent is still dying), `'reprompted'`, or the
 * eviction failure to apply. A run that already shipped is evicted without
 * a re-prompt. On an eviction the slot is still held: the caller passes
 * `release` to the eviction, which commits both in one write (#844).
 */
function decideWrongProcedure(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  memberIssue: number,
  milestone: GroundTruthMilestone,
  slot: SlotEntry,
  release: (s: SchedState) => SchedState,
  lastTool: () => string | null,
  now: Date,
  result: BatchTickResult
): 'waiting' | 'reprompted' | MemberFailure {
  const shipped = wrongProcedureShippedPr(milestone);
  if (shipped !== null) {
    if (
      stopAgentBeforeDeciding(
        deps,
        config,
        batchId,
        memberIssue,
        slot,
        now,
        result,
        'wrong-procedure'
      ) !== 'gone'
    )
      return 'waiting';
    // #844: the caller's eviction releases the slot in its own write.
    return wrongProcedureFailure(lastTool(), shipped);
  }
  const verdict = repromptWrongProcedure(
    deps,
    config,
    batchId,
    memberIssue,
    milestone.at,
    slot,
    release,
    now,
    result
  );
  if (verdict === 'waiting') return verdict;
  // The finished dispatch's run-log entry, exactly once (never while waiting).
  const tool = lastTool();
  return verdict === 'reprompted' ? verdict : wrongProcedureFailure(tool);
}

/**
 * The eviction a blocked-or-dead member dispatch earns (shared by both rails).
 * #605: only a milestone THIS dispatch posted may name the reason. A dead
 * agent whose issue carries only a stale `blocked` milestone is an unverified
 * exit, not a re-run of the previous run's block — reporting the old
 * `reason=` here is what made the journal misdirect, naming a precondition
 * that had already been fixed on a run where it no longer applied.
 * #804: `memberBlockedReason` also names a `review partial` hand-back.
 */
function memberFailureFor(
  read: { milestone: GroundTruthMilestone | null; dead: boolean; blockedNow: boolean },
  lastTool: string | null
): MemberFailure {
  const rawReason =
    read.blockedNow && read.milestone ? memberBlockedReason(read.milestone) : undefined;
  const reason =
    typeof rawReason === 'string' && rawReason.length > 0
      ? sanitizeUntrustedText(rawReason)
      : read.dead
        ? 'agent-exited-unverified'
        : 'member-blocked';
  return {
    reason,
    // #810: a block THIS dispatch posted is the member's own hand-back — parked
    // `handed-back`, never counted toward the dissolve threshold. A member that
    // died without one is an engine-decided eviction (`agent-exited-unverified`).
    kind: read.blockedNow ? 'handed-back' : 'evicted',
    // This rail covers a self-reported block AND a member that simply died, so the
    // detail must follow the RESOLVED reason — `member blocked` on an
    // `agent-exited-unverified` eviction contradicts the reason on its own journal line.
    detail:
      reason === 'agent-exited-unverified'
        ? 'member agent exited without posting a terminal milestone'
        : 'member blocked',
    // #591: attributes an unverified member exit to a concrete cause (e.g.
    // `Monitor`) without opening the transcript. Gated on the RESOLVED reason, not
    // `dead` — a member can be simultaneously `dead` AND carry a milestone-posted
    // `reason` (it posted `blocked` and then exited), and that real block has no
    // log-derived cause to attribute; only `agent-exited-unverified` does.
    extraKv:
      reason === 'agent-exited-unverified' && lastTool !== null
        ? { last_tool: lastTool }
        : undefined,
  };
}

function reconcileMemberSlot(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  slot: SlotEntry,
  now: Date,
  result: BatchTickResult
): void {
  const state0 = deps.store.load();
  const batch = findBatch(state0, batchId);
  if (!batch) return;
  const memberIssue = batch.members[batch.executing_member - 1];
  if (memberIssue === undefined) return;
  // #844: every rail below that evicts hands THIS to the eviction, which
  // commits it in the same write — never released under a lock of its own.
  const release = (s: SchedState) => releaseSlot(s, batchId, now);

  const read = readMemberDispatch(deps, batchId, memberIssue, slot, now);
  if (read.kind === 'unreachable') return;

  if (read.kind === 'complete') {
    deps.journal.append(
      unitEvent('external-advance', unit(batchId), {
        issue: memberIssue,
        detail: 'member review done',
      }),
      now
    );
    // The member's own agent process is done regardless of what the
    // incremental gate below decides — record its telemetry once here (#564)
    // rather than at each of this branch's two later exit points.
    recordMemberRunLog(
      deps,
      dispatch,
      state0,
      batchId,
      batch.executing_member,
      memberIssue,
      slot,
      now
    );

    // Incremental gate (#523 AC2, revised #583) — see `runIncrementalGate`'s
    // own doc comment for the three-way policy. A `true` return means the
    // gate already decided the member's fate (evicted or blocked) and
    // returned early; `false` means both checks were `ok` and the member is
    // genuinely done.
    if (
      runIncrementalGate(deps, config, dispatch, batchId, batch, memberIssue, now, result, release)
    ) {
      return;
    }

    completeMemberGate(deps, config, dispatch, batchId, batch, memberIssue, now, result);
    return;
  }

  // #822: a wrong-procedure trail is re-prompted once, then evicted — decided
  // before the dead/blocked rail, which would otherwise evict it as an
  // unverified exit at the first sight.
  if (wrongProcedureCounts(batch, memberIssue, read) && read.milestone !== null) {
    const decision = decideWrongProcedure(
      deps,
      config,
      batchId,
      memberIssue,
      read.milestone,
      slot,
      release,
      () =>
        recordMemberRunLog(
          deps,
          dispatch,
          state0,
          batchId,
          batch.executing_member,
          memberIssue,
          slot,
          now
        ),
      now,
      result
    );
    if (typeof decision === 'object') {
      evictMemberAndContinue(
        deps,
        config,
        dispatch,
        batchId,
        batch,
        memberIssue,
        decision,
        now,
        result,
        release
      );
    }
    return;
  }

  if (
    read.dead &&
    !read.blockedNow &&
    handleDeadDispatchApiError(
      deps,
      batchId,
      batchMemberLogPath(deps.store.runsDir, batchId, batch.executing_member, memberIssue),
      slot.log_offset_at_spawn ?? 0,
      now
    )
  ) {
    // #629: a confirmed provider API error is not a real member failure —
    // evicting the member for an account-wide spend wall would silently
    // throw away real, correct work. `runBatchTick`'s "same wedge" retry
    // (`spawnMemberContinuation`, now pause-gated) retries the SAME member in
    // place, keeping its position.
    return;
  }
  if (read.blockedNow || read.dead) {
    const runLog = prepareMemberRunLog(
      deps,
      dispatch,
      state0,
      batchId,
      batch.executing_member,
      memberIssue,
      slot,
      now
    );
    // A member that never went green (RFC F.1) evicts DIRECTLY — no aggregate
    // suite has run yet, so there is nothing for `attributing`/`evicting` (the
    // AGGREGATE-suite-red pipeline, RFC F.2) to attribute or revert: the
    // offender is already known, and `batch.ranges` has no entry for a member
    // that never reached `isMemberComplete`. `executing → validating →
    // attributing → evicting` is not even a legal edge from mid-`executing`
    // (BATCH_TRANSITIONS has no `executing → evicting`) — this stays entirely
    // within `executing`/`dissolving`, both of which ARE legal from here.
    evictMemberAndContinue(
      deps,
      config,
      dispatch,
      batchId,
      batch,
      memberIssue,
      memberFailureFor(read, runLog?.lastTool ?? null),
      now,
      result,
      // #844: released in the eviction's own write, never before it.
      release,
      () => runLog?.append()
    );
  }
}

/**
 * Recover the durable setup→member handoff when an engine dies after
 * `landSetup` saved `batch.status=executing` but before the member process was
 * spawned and its pid was saved. The slot is still `assigned`; release that
 * claim and reuse `spawnMemberContinuation`, whose deterministic member
 * worktree path adopts the already-prepared tree. This is the batch equivalent
 * of `engine.ts`'s assigned-before-spawn recovery rail.
 */
function recoverAssignedMemberSlot(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  slot: SlotEntry,
  now: Date,
  result: BatchTickResult
): void {
  const current = deps.store.load();
  const batch = findBatch(current, batchId);
  if (
    !batch ||
    batch.status !== 'executing' ||
    isParallelBatch(batch) ||
    slot.status !== 'assigned' ||
    slot.pid !== null
  ) {
    return;
  }
  const released = deps.store.withLock((state) => {
    const fresh = findBatch(state, batchId);
    const freshSlot = slotFor(state, batchId);
    if (
      !fresh ||
      fresh.status !== 'executing' ||
      isParallelBatch(fresh) ||
      !freshSlot ||
      freshSlot.status !== 'assigned' ||
      freshSlot.pid !== null
    ) {
      return { state, result: false };
    }
    return { state: releaseSlot(state, batchId, now), result: true };
  });
  if (!released) return;
  journalEvent(deps, 'assigned-recovered', unit(batchId), {
    slot: slot.id,
    detail:
      'engine restarted after a serial batch assignment was persisted but before member spawn was recorded',
  });
  spawnMemberContinuation(deps, config, dispatch, batchId, now, result);
}

/**
 * Park a member that left the batch before landing, record the exit, and
 * dissolve if this tips the batch past its `dissolve_policy` threshold (#563;
 * RFC F.1/F.8) — WITHOUT going through `recovery.ts`'s `evictMembers` (which
 * needs `attributing`/`evicting` status and a commit range to revert; a
 * member evicted here has neither). Returns whether the batch dissolved.
 *
 * #810 — the member is PARKED, never auto-requeued:
 * - `failure.kind === 'handed-back'` (the member posted its own `blocked` /
 *   `review partial` milestone) → entry `handed-back`, record
 *   `kind: 'handed-back'`, journal `member-handed-back`. A hand-back is a
 *   valued outcome, not a batch failure: it never counts toward the dissolve
 *   threshold.
 * - otherwise (unverified exit, gate task-failed, landing conflict, worktree
 *   prep) → entry `evicted`, journal `unit-failed`, counted.
 * Either way the member branch is recorded on the record and the entry's
 * `failure_evidence`, and the batch's dispatch profile on the entry — so an
 * operator's `sched requeue` continues the work from that branch on the same
 * provider. The pre-#810 rail requeued `mode: 'full', dispatch_profile: null`
 * from the base branch, discarding the member's commits and its profile.
 *
 * #810: when the threshold trips while members are already VALIDATED (landed
 * on the integration branch), the batch does not dissolve — dissolving would
 * requeue validated work from scratch. It journals `dissolve-suppressed` and
 * continues with the remaining members; its validated members still ship.
 *
 * A member already in `evictions[]` is a NO-OP here, not merely a skipped
 * record (#595 AC1): the park must not run a second time either.
 *
 * Returns `{ batchEnded, duplicate }`: `batchEnded` is whether this exit ended
 * the batch's run — it dissolved, or (a `full` dissolve refused over validated
 * members, #810) it blocked for an operator; either way the caller must not
 * advance it. `duplicate: true` means another resolution had already claimed
 * this member's exit, and the caller must journal nothing and advance nothing
 * on top of it (#613). A dissolve interrupted between pass 1 and pass 2 is not
 * retried by a re-entry: the re-entry takes the duplicate path (pre-existing,
 * #595/#613) and the batch continues.
 */
function evictMemberDirectly(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  memberIssue: number,
  failure: MemberFailure,
  now: Date,
  /**
   * #844: a state transform applied inside pass 1's lock in every branch —
   * typically the member's slot release (plus, on the parallel rail, its
   * run's `evicted` status; on `sched resume --batch`, the batch's
   * `blocked → executing` transition) — so it and the park/eviction record
   * commit as ONE write. Pre-#844 callers wrote it under a separate lock
   * first, and an engine exit between the two left the member in-work with
   * no slot, which the wedge arm (serial) or `spawnParallelMembers`
   * (parallel) then respawned.
   */
  preWrite?: (s: SchedState) => SchedState
): { batchEnded: boolean; duplicate: boolean } {
  const { reason } = failure;
  const kind: MemberExitKind = failure.kind ?? 'evicted';
  const dissolvePolicy = resolveDissolvePolicy(config.dissolve_policy);
  // Pass 1 (pure — park + record the exit): safe to run entirely inside the
  // lock, unlike `dissolveBatch` below, which shells out
  // (`deps.exec`/`postMilestone`) and so must NOT hold the lock while it runs.
  const { triggered, duplicate, prior, branch, validated } = deps.store.withLock<{
    triggered: boolean;
    duplicate: boolean;
    prior: EvictionRecord | undefined;
    branch: string | null;
    validated: number[];
  }>((held) => {
    const s = preWrite ? preWrite(held) : held;
    const b = findBatch(s, batchId);
    if (!b) {
      return {
        state: s,
        result: {
          triggered: false,
          duplicate: false,
          prior: undefined,
          branch: null,
          validated: [],
        },
      };
    }
    const priorRecord = b.evictions.find((e) => e.issue === memberIssue);
    if (priorRecord) {
      // A duplicate never re-evaluates the dissolve threshold: the resolution that WROTE
      // this record already did, under this same lock. (#595: a duplicate must not count
      // twice; #613: it must not act on the batch at all.)
      return {
        state: s,
        result: {
          triggered: false,
          duplicate: true,
          prior: priorRecord,
          branch: null,
          validated: [],
        },
      };
    }
    const memberBranch = recordedMemberBranch(b, memberIssue);
    let next = parkMember(s, memberIssue, kind, reason, now, {
      failure_evidence: memberExitEvidence(batchId, reason, memberBranch, now),
    }).state;
    // `appendEvictions` stays the state-level backstop even though the
    // duplicate is already short-circuited above — it is the one append path.
    const { evictions, duplicate: duplicateRecords } = appendEvictions(b, [
      {
        issue: memberIssue,
        reason,
        attribution: 'none',
        reverted_commits: [],
        group: [],
        kind,
        branch: memberBranch,
        at: now.toISOString(),
      },
    ]);
    next = patchBatch(next, batchId, { evictions }, now);
    const updated = findBatch(next, batchId);
    return {
      state: next,
      result: {
        triggered: updated !== undefined && checkDissolveTrigger(updated, dissolvePolicy),
        duplicate: duplicateRecords.length > 0,
        prior: undefined,
        branch: memberBranch,
        validated: updated !== undefined ? validatedMembersOf(next, updated) : [],
      },
    };
  });
  if (duplicate) {
    journalEvent(deps, 'eviction-duplicate', unit(batchId), {
      issue: memberIssue,
      detail: duplicateEvictionDetail(memberIssue, reason, prior),
    });
    // Another resolution already claimed this member's exit record — the
    // caller must not journal its own `unit-failed`/advance the batch again
    // on top of that one (#613).
    return { batchEnded: false, duplicate: true };
  }
  // This call owns the member's resolution, so it owns recording WHY — before pass 2 below
  // can dissolve, tear the worktree down, or be killed mid-shell-out and leave the record
  // on disk with no journal line naming its cause (#613). The caller's extras go first so
  // the authoritative keys always win.
  journalEvent(deps, kind === 'handed-back' ? 'member-handed-back' : 'unit-failed', unit(batchId), {
    ...(failure.extraKv ?? {}),
    issue: memberIssue,
    reason,
    detail:
      `${failure.detail} — parked ${kind}` +
      (branch !== null ? ` (work on ${branch})` : '') +
      `; remedy: sched requeue --issue ${memberIssue}`,
  });
  if (!triggered) return { batchEnded: false, duplicate: false };
  return {
    batchEnded: settleEvictionThreshold(deps, config, batchId, memberIssue, validated, now),
    duplicate: false,
  };
}

/**
 * Pass 2 of an eviction that tipped the batch past its dissolve threshold:
 * dissolve it — unless members are already VALIDATED (#810: never dissolve
 * over landed work; journal `dissolve-suppressed` and continue). Returns
 * whether the batch's run ended. Shared by `evictMemberDirectly` and #844's
 * crash recovery in `spawnMemberContinuation`, which re-runs it for an
 * eviction whose pass 1 landed but whose engine exited before this ran.
 */
function settleEvictionThreshold(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  memberIssue: number,
  validated: readonly number[],
  now: Date
): boolean {
  if (validated.length > 0) {
    // #810: never dissolve over validated work — it stays landed and ships
    // with the batch; the members that failed are parked, not requeued.
    journalEvent(deps, 'dissolve-suppressed', unit(batchId), {
      issue: memberIssue,
      detail: `eviction threshold reached, but member(s) ${validated.join(',')} are validated on the integration branch — keeping them and continuing with the remaining members instead of dissolving`,
    });
    return false;
  }

  // Outside the lock — dissolveBatch shells out: re-load fresh (pass 1's
  // write already landed), dissolve, then re-apply just this batch's + the
  // requeued members' state under a fresh lock.
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch) return false;
  const rDeps = recoveryDeps(deps, config, batch, now);
  const outcome = dissolveBatch(
    state,
    batchId,
    { strategy: 'full', reason: 'eviction-threshold' },
    rDeps
  );
  applyDissolveOutcome(deps, batchId, outcome, now);
  return true;
}

function reconcileFixSlot(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  slot: SlotEntry,
  now: Date,
  result: BatchTickResult
): void {
  if (slot.pid !== null && deps.spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined)) return; // still running

  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.worktree === null) return;
  const offenderRecord = [...batch.fix_attempts].reverse().find((a) => a.outcome === 'dispatched');
  if (!offenderRecord) return;

  // #629: a confirmed provider API error means the fix agent never got a
  // real chance to fix anything — record it against the shared pause (AC1/
  // AC2/AC3) so an operator reads "spend limit", not a fix that failed on
  // its merits. `release: false`: this function releases the slot itself a
  // few lines below, after also deciding whether to resolve the fix attempt
  // — one release, not two. The one-shot fix-attempt model has no existing
  // "retry the same attempt" primitive (unlike tail/member/report, which the
  // tick loop itself retries), so the suite still runs and resolves the
  // attempt below exactly as today: the member's one fix attempt is consumed
  // and resolves per the suite's real result. An operator who wants it back
  // must re-trigger the fix after `sched resume` — see
  // packages/sched/README.md's dispatch-health section.
  handleDeadDispatchApiError(
    deps,
    batchId,
    batchFixLogPath(deps.store.runsDir, batchId, offenderRecord.issue),
    slot.log_offset_at_spawn ?? 0,
    now,
    { release: false }
  );

  deps.store.withLock((s) => ({ state: releaseSlot(s, batchId, now), result: undefined }));

  const fixCommits = fixAttemptCommits(deps, batch, offenderRecord);
  const suite = safeSuite(deps, batch, batch.worktree);
  const rDeps = recoveryDeps(deps, config, batch, now);
  const { state: resolved } = resolveFixAttempt(
    deps.store.load(),
    batchId,
    offenderRecord.issue,
    suite.ok ? 'green' : 'red',
    rDeps,
    fixCommits
  );
  deps.store.withLock((s) => ({
    state: applyBatchAndIssues(s, resolved, batchId, []),
    result: undefined,
  }));

  if (suite.ok) {
    deps.store.withLock((s) => ({
      state: readmitAfterValidation(s, batchId, now).state,
      result: undefined,
    }));
    return;
  }
  evictOffender(deps, config, batchId, offenderRecord.issue, 'overlap', now, result);
}

/**
 * #832: how many times one tail-work phase's agent (`tail` or `report`) is
 * RESPAWNED after exiting unverified — the first dispatch plus this many
 * respawns; the next unverified exit ends the phase instead. The #629 class:
 * the tick loop's "same wedge" arm respawns a dead tail/report agent on its
 * own, so without a cap an agent that exits without a verdict is
 * redispatched forever (b-20260924-04: the strong-tier tail four times,
 * ~375k tokens, stopped only by hand).
 */
export const MAX_BATCH_AGENT_RESPAWNS = 2;

/** #832: whether `batch` has already spent its respawns for `phase`. */
function agentRespawnsSpent(batch: BatchEntry, phase: BatchAgentPhase): boolean {
  return (
    batch.agent_exits !== null &&
    batch.agent_exits.phase === phase &&
    batch.agent_exits.count > MAX_BATCH_AGENT_RESPAWNS
  );
}

/**
 * #832: count one unverified exit of `phase`'s agent, release its slot, and
 * journal the exit with its position against the cap — one lock, so the count
 * and the release cannot come apart. Returns `'capped'` when this exit spent
 * the phase's last respawn (the caller ends the phase), else `'respawn'`.
 * The count is per phase — another phase's exits start it over — and verified
 * progress clears it (`clearAgentExits`).
 */
function releaseAndCountAgentExit(
  deps: BatchDispatchDeps,
  batchId: string,
  phase: BatchAgentPhase,
  failed: { event: 'unit-failed' | 'report-failed'; extra: Record<string, unknown>; log: string },
  now: Date
): 'respawn' | 'capped' {
  const count = deps.store.withLock((s) => {
    const b = findBatch(s, batchId);
    const prior = b?.agent_exits;
    const next = prior && prior.phase === phase ? prior.count + 1 : 1;
    let n = releaseSlot(s, batchId, now);
    if (b) n = patchBatch(n, batchId, { agent_exits: { phase, count: next } }, now);
    return { state: n, result: next };
  });
  journalEvent(deps, failed.event, unit(batchId), {
    ...failed.extra,
    detail: `${String(failed.extra.detail ?? 'unverified exit')} ${count}/${MAX_BATCH_AGENT_RESPAWNS + 1} (log: ${failed.log})`,
  });
  return count > MAX_BATCH_AGENT_RESPAWNS ? 'capped' : 'respawn';
}

/** #832: verified progress in a tail-work phase — the respawn count starts over. */
function clearAgentExits(s: SchedState, batchId: string, now: Date): SchedState {
  const b = findBatch(s, batchId);
  return b && b.agent_exits !== null ? patchBatch(s, batchId, { agent_exits: null }, now) : s;
}

/**
 * #832: the tail posted its own `batch-review`/`batch-ship blocked` — release
 * its slot and block the batch with that reason in ONE lock (no milestone to
 * post: the agent's is already the anchor's record, so no exec runs under the
 * lock), so a crash can never leave the slot released with the batch still
 * `reviewing` for the wedge arm to respawn. The agent decided; respawning it
 * would only get the same answer again.
 */
function blockOnTailHandBack(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batch: BatchEntry,
  reason: string,
  now: Date,
  result: BatchTickResult
): void {
  const rDeps = recoveryDeps(deps, config, batch, now);
  deps.store.withLock((s) => {
    const released = releaseSlot(s, batch.id, now);
    const b = findBatch(released, batch.id);
    if (!b || TERMINAL_BATCH_STATUSES.has(b.status) || b.status === 'blocked') {
      return { state: released, result: undefined };
    }
    const blocked = blockBatch(
      released,
      batch.id,
      { reason, milestonePhase: 'batch-review', milestoneAlreadyPosted: true },
      rDeps
    );
    return { state: blocked.state, result: undefined };
  });
  result.failed.push(unit(batch.id));
}

/**
 * #832: close a MERGED batch whose report agent spent its respawns, without
 * its report. The report is the batch's summary, not its work — the PR is
 * merged and deployed — so the batch goes `deployed → reported → done` and
 * is torn down like any finished batch. Blocking it instead would not stop
 * anything: `reconcileStaleBlockedBatches` walks a blocked batch with a
 * merged PR straight back to `deployed`, and the report agent would respawn.
 */
function closeWithoutReport(
  deps: BatchDispatchDeps,
  batchId: string,
  why: string,
  now: Date,
  result: BatchTickResult
): void {
  const closed = deps.store.withLock((s) => {
    const b = findBatch(s, batchId);
    if (!b || b.status !== 'deployed') return { state: s, result: false };
    let n = transitionBatch(s, batchId, 'reported', { agent_exits: null }, now);
    n = transitionBatch(n, batchId, 'done', {}, now);
    return { state: n, result: true };
  });
  if (!closed) return;
  journalEvent(deps, 'report-failed', unit(batchId), {
    detail: `${why} — batch closed without its report (the PR is merged); post the batch report by hand if one is wanted`,
  });
  result.failed.push(unit(batchId));
  teardownBatch(deps, batchId, now);
}

function reconcileTailSlot(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  slot: SlotEntry,
  now: Date,
  result: BatchTickResult
): void {
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.anchor === null) return;
  const dead = slot.pid !== null && !deps.spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined);
  const milestone = deps.groundTruth.latestMilestone(batch.anchor);
  if (milestone === undefined) return;

  if (
    batch.status === 'reviewing' &&
    isBatchPhaseDone(milestone, 'batch-review', slot.spawned_at)
  ) {
    deps.store.withLock((s) => {
      const b = findBatch(s, batchId);
      if (!b || b.status !== 'reviewing') return { state: s, result: undefined };
      const n = clearAgentExits(s, batchId, now);
      return { state: transitionBatch(n, batchId, 'shipping', {}, now), result: undefined };
    });
    return;
  }

  // #832: the tail handed back (`batch-review`/`batch-ship blocked`, e.g.
  // `members-mismatch`) — block the batch with its reason, never respawn.
  // Checked before liveness: the agent is done deciding whether or not its
  // process has exited yet, and the block releases its slot. Only for a slot
  // that recorded its dispatch time: a tail spawned before #832 stamped
  // `spawned_at` has no fence, and an unfenced read would let an older
  // `blocked` milestone on the anchor block this dispatch — that exit falls
  // through to the (capped) unverified path instead.
  const handedBack =
    slot.spawned_at === null
      ? null
      : batchPhaseBlockedReason(milestone, ['batch-review', 'batch-ship'], slot.spawned_at);
  if (handedBack !== null) {
    if (!dead) killLiveAgent(deps, slot);
    blockOnTailHandBack(deps, config, batch, `tail-blocked:${handedBack}`, now, result);
    return;
  }

  if (isBatchTailParked(milestone)) {
    const pr = prOfMilestone(milestone);
    journalEvent(deps, 'pr-parked', unit(batchId), { pr: pr ?? undefined });
    deps.store.withLock((s) => {
      // #629: a verified park is proof dispatch is healthy — reset the
      // confirmed-failure streak, mirroring the per-issue path's own parked
      // branch.
      let n = resetDispatchApiErrorStreak(releaseSlot(s, batchId, now));
      const b = findBatch(n, batchId);
      if (!b) return { state: n, result: undefined };
      n = clearAgentExits(n, batchId, now);
      n = b.status === 'reviewing' ? transitionBatch(n, batchId, 'shipping', {}, now) : n;
      n = transitionBatch(n, batchId, 'awaiting-merge', { pr }, now);
      return { state: n, result: undefined };
    });
    result.parked.push(unit(batchId));
    return;
  }

  if (dead) {
    // #629: a confirmed provider API error is not a real tail-agent failure —
    // record it against the shared pause and let `runBatchTick`'s "same
    // wedge" retry (`spawnTailAgent`, now pause-gated) respawn it, instead of
    // journaling a failure that will never stop respawning on its own.
    if (
      handleDeadDispatchApiError(
        deps,
        batchId,
        batchTailLogPath(deps.store.runsDir, batchId),
        slot.log_offset_at_spawn ?? 0,
        now
      )
    ) {
      return;
    }
    // #832: counted — once the respawns are spent the batch blocks instead.
    const outcome = releaseAndCountAgentExit(
      deps,
      batchId,
      'tail',
      {
        event: 'unit-failed',
        extra: { reason: 'tail-agent-exited-unverified' },
        log: batchTailLogPath(deps.store.runsDir, batchId),
      },
      now
    );
    if (outcome === 'capped') {
      blockBatchForOperator(
        deps,
        config,
        batchId,
        { reason: 'respawn-cap:tail', milestonePhase: 'batch-review' },
        now,
        result
      );
      return;
    }
    result.failed.push(unit(batchId));
  }
}

function reconcileReportSlot(
  deps: BatchDispatchDeps,
  // Unused — kept so this function's signature matches its `reconcile*Slot`
  // siblings (`reconcileMemberSlot`, `reconcileFixSlot`, `reconcileTailSlot`),
  // all called uniformly as `reconcile*Slot(deps, config, ...)` from the same
  // dispatch loop (#830 — pre-existing Biome `noUnusedFunctionParameters`,
  // independently fixed the same way by #855/#857).
  _config: SchedConfig,
  batchId: string,
  slot: SlotEntry,
  now: Date,
  result: BatchTickResult
): void {
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.anchor === null) return;
  const dead = slot.pid !== null && !deps.spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined);
  const milestone = deps.groundTruth.latestMilestone(batch.anchor);
  if (milestone === undefined) return;

  if (isBatchPhaseDone(milestone, 'batch-report', slot.spawned_at)) {
    deps.journal.append(
      unitEvent('external-advance', unit(batchId), { detail: 'batch report done' }),
      now
    );
    deps.store.withLock((s) => {
      // #629: a verified report completion is proof dispatch is healthy —
      // reset the confirmed-failure streak, mirroring the per-issue path's
      // own verified-complete branch.
      let n = clearAgentExits(
        resetDispatchApiErrorStreak(releaseSlot(s, batchId, now)),
        batchId,
        now
      );
      const b = findBatch(n, batchId);
      if (!b || b.status !== 'deployed') return { state: n, result: undefined };
      n = transitionBatch(n, batchId, 'reported', {}, now);
      n = transitionBatch(n, batchId, 'done', {}, now);
      return { state: n, result: undefined };
    });
    result.completed.push(unit(batchId));
    teardownBatch(deps, batchId, now);
    return;
  }
  if (dead) {
    // #629: same reasoning as `reconcileTailSlot` — a confirmed API error is
    // not a real report-agent failure; record it and let the `deployed`
    // branch's `spawnReportAgent` retry (now pause-gated) instead of
    // journaling `report-failed` for a wall that will keep respawning anyway.
    if (
      handleDeadDispatchApiError(
        deps,
        batchId,
        batchReportLogPath(deps.store.runsDir, batchId),
        slot.log_offset_at_spawn ?? 0,
        now
      )
    ) {
      return;
    }
    // #832: counted — once the respawns are spent the merged batch closes
    // without its report (see `closeWithoutReport` for why not a block).
    const outcome = releaseAndCountAgentExit(
      deps,
      batchId,
      'report',
      {
        event: 'report-failed',
        extra: { detail: 'unverified exit' },
        log: batchReportLogPath(deps.store.runsDir, batchId),
      },
      now
    );
    if (outcome === 'capped') closeWithoutReport(deps, batchId, 'respawn-cap:report', now, result);
  }
}

// --- PR watch for `awaiting-merge` batches (mirrors `pollParkedPrs`/`reconcileParked`) ---

/**
 * Clear one `<prefix>_reason`/`_since`/`_ticks` batch dedup marker — a no-op
 * when no streak is recorded (`currentReason === null`), so every caller is
 * safe to invoke unconditionally, every tick, on a batch that may or may not
 * have an open streak. Shared by `pr-watch-failed` (#630/#633),
 * `anchor-close-failed` (#768) and `pr-detect-ambiguous` (#789) — each
 * family previously carried its own copy of this exact body (#789 review).
 */
function clearBatchDedupMarker(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  currentReason: string | null,
  clearedFields: Partial<BatchEntry>,
  now: Date
): void {
  if (currentReason === null) return;
  deps.store.withLock((s) => ({
    state: patchBatch(s, batch.id, clearedFields, now, false),
    result: undefined,
  }));
}

/**
 * Advance one `<prefix>_reason`/`_since`/`_ticks` batch dedup marker by one
 * tick and decide whether THIS tick should journal — the streak's first tick,
 * or every `JOURNAL_DEDUP_REANNOUNCE_TICKS` after, never every tick
 * (#610/#630/#632/#768/#789's shared shape). Pure — the caller still owns
 * building its own journal payload (each family logs different extra fields)
 * and the `deps.store.withLock` persistence write; this only computes
 * `since`/`ticks`/whether to announce.
 */
function advanceBatchDedupStreak(
  priorReason: string | null,
  priorSince: string | null,
  priorTicks: number,
  reason: string,
  now: Date
): { since: string; ticks: number; announce: boolean } {
  return advanceStreak({ since: priorSince, ticks: priorTicks }, priorReason !== reason, now);
}

/**
 * Reset a batch's `pr-watch-failed` dedup marker (#630/#633). A no-op when no
 * streak is recorded, so it is safe to call on every non-`awaiting-merge`
 * batch every tick.
 */
function clearPrWatchFailed(deps: BatchDispatchDeps, batch: BatchEntry, now: Date): void {
  clearBatchDedupMarker(deps, batch, batch.pr_watch_failed_reason, CLEARED_PR_WATCH_FIELDS, now);
  clearNoMergeMechanism(deps, batch, now);
}

/** Drop the #921 `no-merge-mechanism` onset marker (a no-op, no write, when none is recorded). */
function clearNoMergeMechanism(deps: BatchDispatchDeps, batch: BatchEntry, now: Date): void {
  if (batch.no_merge_mechanism_since == null) return;
  deps.store.withLock((s) => ({
    state: patchBatch(s, batch.id, { no_merge_mechanism_since: null }, now, false),
    result: undefined,
  }));
}

function reconcilePrWatch(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  now: Date,
  result: BatchTickResult
): void {
  const state = deps.store.load();
  for (const batch of state.batches) {
    if (batch.status !== 'awaiting-merge') {
      // #633: the marker is scoped to ONE awaiting-merge stretch. Merged,
      // blocked and dissolved batches all leave through this guard, and
      // `BATCH_TRANSITIONS` lets a batch come back to `awaiting-merge` on the
      // same id (`awaiting-merge → rebasing → re-validating → shipping →
      // awaiting-merge`, `recovery.ts`'s `handlePrConflict`). Leaving a live
      // reason behind would make the SAME reason recurring after a real
      // rebase-and-reship read as an unchanged streak and stay silent —
      // contradicting `BatchEntry.pr_watch_failed_reason`'s own contract.
      clearPrWatchFailed(deps, batch, now);
      continue;
    }
    const pr = batch.pr;
    if (pr === null) continue;
    const truth: PrTruth | undefined = deps.groundTruth.prState(pr);
    if (truth === undefined) continue; // unreachable — keep watching

    if (truth.state === 'MERGED' && truth.mergedAt !== null) {
      journalEvent(deps, 'merge-accepted', unit(batch.id), { pr });
      deps.store.withLock((s) => {
        const b = findBatch(s, batch.id);
        if (!b || b.status !== 'awaiting-merge') return { state: s, result: undefined };
        let n = transitionBatch(s, batch.id, 'merged', {}, now);
        n = transitionBatch(n, batch.id, 'deployed', {}, now);
        for (const issue of b.members) {
          const entry = findEntry(n, issue);
          if (entry && entry.status !== 'shipped-in-batch') {
            try {
              n = transitionIssue(n, issue, 'shipped-in-batch', {}, now);
              n = transitionIssue(n, issue, 'done', {}, now);
            } catch {
              // Already terminal via another rail — leave it.
            }
          }
        }
        return { state: n, result: undefined };
      });
      result.mergeAccepted.push(unit(batch.id));
      continue;
    }
    if (truth.blocked || truth.mergeable === 'CONFLICTING') {
      const reason = truth.blocked ? 'auto-merge-blocked' : 'pr-conflicting';
      // #630: journal on the streak's first tick, then again only every
      // `JOURNAL_DEDUP_REANNOUNCE_TICKS` — never every tick — mirrors #610's
      // `stale_milestone_ignored_for` dedup for the "distinct condition"
      // half, while still giving a still-blocked streak a later line an
      // operator can read "still blocked, Nth check" off (a single onset
      // entry never updates, so "after 40 minutes" would otherwise never be
      // legible from any journal line at all). `at` is the engine's OWN
      // decision time, never copied from `truth` (which carries no timestamp
      // of its own); `since` is the streak's onset, and is what makes the
      // duration legible — `ticks_persisted` is a tick count against an
      // operator-tunable `reconcile_interval_ms`, not a fixed wall-clock.
      const { since, ticks, announce } = advanceBatchDedupStreak(
        batch.pr_watch_failed_reason,
        batch.pr_watch_failed_since,
        batch.pr_watch_failed_ticks,
        reason,
        now
      );
      if (announce) {
        journalEvent(deps, 'pr-watch-failed', unit(batch.id), {
          reason,
          pr,
          at: now.toISOString(),
          since,
          ticks_persisted: ticks,
        });
      }
      deps.store.withLock((s) => ({
        // `touchUpdatedAt: false` — a silent tick that only advances the
        // streak counter is bookkeeping, not activity (same rule as
        // `patchEntry`'s dedup writes).
        state: patchBatch(
          s,
          batch.id,
          {
            pr_watch_failed_reason: reason,
            pr_watch_failed_since: since,
            pr_watch_failed_ticks: ticks,
          },
          now,
          false
        ),
        result: undefined,
      }));

      // A conflicting/blocked PR is a different condition: end any no-merge-mechanism onset so a
      // re-ship starts a fresh grace window.
      clearNoMergeMechanism(deps, batch, now);

      // An awaiting-merge record without its integration checkout is an
      // incomplete/corrupt batch, not safe to rebase. Keep its durable watch
      // evidence for an operator rather than running recovery in repoDir.
      if (batch.branch === null || batch.worktree === null) continue;

      // Recovery runs git and the aggregate suite outside the store lock. Apply
      // its result to fresh state below so concurrent scheduler updates survive.
      const recovered = handlePrConflict(state, batch.id, recoveryDeps(deps, config, batch, now), {
        reason,
      });
      if (recovered.action === 'reship') {
        // Rebasing rewrites the integration branch. Pin the lease to origin's
        // current tip so a concurrent push cannot be overwritten.
        const remote = deps.exec(
          'git',
          ['ls-remote', 'origin', `refs/heads/${batch.branch ?? ''}`],
          batch.worktree ?? deps.repoDir
        );
        const remoteTip = remote?.trim().split(/\s+/)[0] ?? '';
        const pushed =
          batch.branch !== null &&
          (remoteTip === '' || GIT_OID_RE.test(remoteTip)) &&
          deps.exec(
            'git',
            [
              'push',
              `--force-with-lease=refs/heads/${batch.branch}:${remoteTip}`,
              'origin',
              '--',
              batch.branch,
            ],
            batch.worktree ?? deps.repoDir
          ) !== null;
        if (!pushed) {
          const blocked = blockBatch(
            recovered.state,
            batch.id,
            { reason: 'rebase-force-push-failed', milestonePhase: 'batch-ship' },
            recoveryDeps(deps, config, batch, now)
          );
          deps.store.withLock((s) => ({
            state: applyBatchAndIssues(s, blocked.state, batch.id, [], batch.members),
            result: undefined,
          }));
          stopAndReleaseBlocked(deps, batch.id, now);
          result.failed.push(unit(batch.id));
          continue;
        }
        // A force-push updates the recorded PR's head. Re-dispatching the tail
        // would try to ship a second PR, so resume watching this same PR.
        const reshipped = transitionBatch(recovered.state, batch.id, 'awaiting-merge', { pr }, now);
        deps.store.withLock((s) => ({
          state: applyBatchAndIssues(s, reshipped, batch.id, [], batch.members),
          result: undefined,
        }));
        continue;
      }
      if (recovered.action === 'dissolved' && recovered.dissolve) {
        applyDissolveOutcome(deps, batch.id, recovered.dissolve, now, batch.members);
        result.failed.push(unit(batch.id));
        continue;
      }
      const touched = recovered.dissolve
        ? [...recovered.dissolve.requeued, ...recovered.dissolve.parked]
        : [];
      deps.store.withLock((s) => ({
        state: applyBatchAndIssues(s, recovered.state, batch.id, touched, batch.members),
        result: undefined,
      }));
      if (recovered.action === 'blocked') {
        stopAndReleaseBlocked(deps, batch.id, now);
        result.failed.push(unit(batch.id));
      }
    } else if (
      truth.state === 'OPEN' &&
      truth.autoMergeRequested === false &&
      parkedWithoutMerger(truth, deps.groundTruth.mergeMechanism?.())
    ) {
      // #921: the issue-unit backstop (#887) for a batch PR — parked OPEN with no auto-merge
      // request and a POSITIVELY absent watcher. sched's watch only waits, so once this has
      // persisted past the grace window the batch blocks loudly instead of waiting forever.
      // `mergeMechanism()` is cached and, like `prState`, read outside the store lock.
      clearBatchDedupMarker(
        deps,
        batch,
        batch.pr_watch_failed_reason,
        CLEARED_PR_WATCH_FIELDS,
        now
      );
      const step = advanceNoMergeMechanism(batch.no_merge_mechanism_since, pr, now);
      if (step.arm !== null) {
        deps.store.withLock((s) => ({
          state: patchBatch(s, batch.id, { no_merge_mechanism_since: step.arm }, now, false),
          result: undefined,
        }));
      } else if (step.due) {
        // Re-check on a fresh load: the batch may have merged, blocked or been abandoned since
        // the poll above, and blockBatch throws on a terminal batch — never abort the tick.
        const fresh = deps.store.load();
        if (findBatch(fresh, batch.id)?.status !== 'awaiting-merge') continue;
        let blocked: { state: SchedState };
        try {
          blocked = blockBatch(
            fresh,
            batch.id,
            { reason: NO_MERGE_MECHANISM_REASON, milestonePhase: 'batch-ship' },
            recoveryDeps(deps, config, batch, now)
          );
        } catch {
          continue;
        }
        journalEvent(deps, 'pr-watch-failed', unit(batch.id), {
          reason: NO_MERGE_MECHANISM_REASON,
          pr,
          at: now.toISOString(),
        });
        deps.store.withLock((s) => ({
          state: applyBatchAndIssues(s, blocked.state, batch.id, [], batch.members),
          result: undefined,
        }));
        stopAndReleaseBlocked(deps, batch.id, now);
        result.failed.push(unit(batch.id));
      }
    } else {
      // #630: the condition cleared — reset the marker so a future
      // re-occurrence (even the SAME reason) journals its own fresh entry.
      // This is de-duplication, not suppression: only an UNCHANGED streak
      // stays silent.
      clearPrWatchFailed(deps, batch, now);
    }
  }
}

// --- #686: stale-BLOCKED batch reconciliation (ground truth beats the ledger) ---

/**
 * #686: how long after a batch `blocked` its merge evidence may still arrive
 * and reconcile it — measured from `updated_at`, which is when the batch
 * became blocked (dedup writes don't touch it). Same window semantics as the
 * per-issue path's `STALE_RECONCILE_WINDOW_MS` (engine.ts): past it, an
 * abandoned batch is left as-is rather than polled (one `gh pr view` plus git
 * probes) forever. A local constant rather than an import: engine.ts already
 * imports THIS module, so the arrow points one way only.
 */
const STALE_BLOCKED_RECONCILE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The forward rail a surviving member walks to `done` on a stale-blocked
 * reconcile — every step an ALREADY-LEGAL `ISSUE_BASE_TRANSITIONS` edge, so
 * the walk invents no new state-machine surface (AC3: a member whose commits
 * are in the base must not stay `in-work`, and `in-work → shipped-in-batch`
 * is not an edge — but `in-work → committed → validated → shipped-in-batch →
 * done` is). Members whose current status has no entry here (`waiting`, i.e.
 * never dispatched) are not walked: no recorded work, nothing shipped.
 */
const MEMBER_RECONCILE_CHAIN: Partial<Record<IssueStatus, IssueStatus>> = {
  'in-work': 'committed',
  committed: 'validated',
  validated: 'shipped-in-batch',
  'shipped-in-batch': 'done',
};

/**
 * Whether every SURVIVING member of `batch` was actually dispatched — i.e. no
 * surviving member is still sitting in a pre-dispatch status (`queued`,
 * `classified`, `batched`, `waiting`). Surviving = a `batch.members` issue
 * that is still a slot-mode entry, not evicted / handed back (parked, #810),
 * and not already preserved (shipped/terminal through
 * another rail).
 *
 * This is the safety rail behind AC1: a member that never ran has NO work on
 * the branch, so a batch carrying one is NOT reconcilable to shipped —
 * reconciling it would call an issue `done` that shipped nothing, minting the
 * exact ledger/ground-truth drift (#675-class) this issue exists to cure,
 * just with the signs flipped. A dispatched member, by contrast, put its work
 * ON the branch (even when the gate blocked before its range was recorded —
 * the b-20260909-01 shape, where the only surviving member sat `in-work`),
 * and the branch is exactly what the merge evidence below covers.
 */
function everySurvivingMemberDispatched(state: SchedState, batch: BatchEntry): boolean {
  return undispatchedSurvivingMembers(state, batch).length === 0;
}

/**
 * The surviving members `everySurvivingMemberDispatched` finds NOT yet
 * dispatched — the members that keep a blocked batch out of
 * `reconcileStaleBlockedBatches` (#686). Exported for `sched attach-pr`
 * (#824), which refuses to record a PR the reconcile would then never act on,
 * and names these members in the refusal.
 */
export function undispatchedSurvivingMembers(state: SchedState, batch: BatchEntry): number[] {
  const evicted = new Set(batch.evictions.map((e) => e.issue));
  const undispatched: number[] = [];
  for (const issue of batch.members) {
    const entry = findEntry(state, issue);
    if (!entry) continue;
    // #810: a PARKED member (evicted / handed back) left the batch before
    // landing — not a survivor, whether or not it has an `evictions[]` record.
    if (
      entry.mode !== 'slot' ||
      evicted.has(issue) ||
      isPreservedMember(entry) ||
      PARKED_MEMBER_STATUSES.has(entry.status)
    ) {
      continue;
    }
    // Pre-dispatch statuses: queued/classified/batched/waiting. `in-work` is
    // stamped at SPAWN (`spawnMember`), `committed`/`validated` at verified
    // completion — everything the entry can reach afterwards means the
    // member was dispatched and its work is on the branch.
    if (!DISPATCHED_MEMBER_STATUSES.has(entry.status)) undispatched.push(issue);
  }
  return undispatched;
}

/** Slot-line statuses that prove a member was actually dispatched (see above). */
const DISPATCHED_MEMBER_STATUSES: ReadonlySet<IssueStatus> = new Set([
  'in-work',
  'committed',
  'validated',
]);

/**
 * Whether the batch branch has landed in the base — the b-20260909-01 shape
 * of merge evidence ("The batch branch is in `main` at c277ff59b", `pr=None`):
 * the branch was merged out of band, so its commits are IN the base even
 * though the batch never shipped a PR of its own. Two probes against the
 * remote-tracking ref (refreshed first — a merge that landed on the remote is
 * invisible to `rev-list` until fetched; since #768 a FAILED fetch yields no
 * evidence at all: a stale ref is not proof, and this answer can reconcile a
 * batch to shipped):
 *
 * - `git rev-list --count origin/<base>..<branch>` is 0 — nothing of the
 *   branch is missing from the base, i.e. every member commit on it is an
 *   ancestor of the base (AC1's wording);
 * - the branch tip is NOT the base tip — the branch actually carried work.
 *   A batch branch starts AT the base tip, so a branch that never received a
 *   member commit still probes 0 on the range; requiring a different tip is
 *   what separates "shipped" from "vacuously empty".
 */
function branchMergedIntoBase(deps: BatchDispatchDeps, batch: BatchEntry): boolean {
  if (batch.worktree === null || batch.branch === null) return false;
  // CWE-88 (the repo's own trap index): both refs are interpolated into git
  // argv below. They are state values written by batch-setup, not remote
  // input, but `runBatchSetup` refuses to CREATE anything this pattern would
  // reject (SAFE_REF_RE at the branch-creation site) — hold the reader to
  // the same bar instead of trusting upstream state shape.
  if (!SAFE_REF_RE.test(batch.branch) || !SAFE_REF_RE.test(batch.base_branch)) return false;
  const base = `origin/${batch.base_branch}`;
  if (deps.exec('git', ['fetch', 'origin', batch.base_branch], deps.repoDir) === null) return false;
  const ahead = deps.exec('git', ['rev-list', '--count', `${base}..${batch.branch}`], deps.repoDir);
  if ((ahead ?? '').trim() !== '0') return false;
  const branchTip = deps.exec('git', ['rev-parse', batch.branch], deps.repoDir);
  const baseTip = deps.exec('git', ['rev-parse', base], deps.repoDir);
  return branchTip !== null && baseTip !== null && branchTip.trim() !== '' && branchTip !== baseTip;
}

/**
 * The ambiguity condition stopped qualifying (the branch resolved to zero or
 * exactly one candidate), or the batch left `blocked` some other way (this
 * reconcile's own success, `sched resume --batch`, `sched abandon`, or the
 * batch aging out of the reconcile window): end any `pr-detect-ambiguous`
 * streak, so a future ambiguity episode — even a re-block of the SAME batch
 * with the SAME candidates — journals its own first line instead of silently
 * continuing a streak from a previous `blocked` stretch (#789 review). A
 * no-op (no write) when no streak is recorded.
 */
function clearPrDetectAmbiguous(deps: BatchDispatchDeps, batch: BatchEntry, now: Date): void {
  clearBatchDedupMarker(
    deps,
    batch,
    batch.pr_detect_ambiguous_reason,
    CLEARED_PR_DETECT_AMBIGUOUS_FIELDS,
    now
  );
}

/**
 * #789: more than one MERGED PR matches `batch.branch` — positive evidence
 * only, so the caller records nothing. Journal it on the streak's first tick
 * and every `JOURNAL_DEDUP_REANNOUNCE_TICKS` after — never every tick — the
 * same dedup shape `recordAnchorCloseFailed`/`reconcilePrWatch` use.
 */
function recordPrDetectAmbiguous(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  matches: number[],
  now: Date
): void {
  const { since, ticks, announce } = advanceBatchDedupStreak(
    batch.pr_detect_ambiguous_reason,
    batch.pr_detect_ambiguous_since,
    batch.pr_detect_ambiguous_ticks,
    PR_DETECT_AMBIGUOUS_REASON,
    now
  );
  // #824 review: the lookup above ran outside the lock — an operator's
  // `sched attach-pr` (or a resume/abandon) may have landed meanwhile. Write
  // the streak (and journal it) only while the batch is STILL blocked with no
  // PR; never rewrite the marker an attach just cleared, nor tell the
  // operator to run `sched attach-pr` after they already did.
  const written = deps.store.withLock((s) => {
    const b = findBatch(s, batch.id);
    if (!b || b.status !== 'blocked' || b.pr !== null) return { state: s, result: false };
    return {
      state: patchBatch(
        s,
        batch.id,
        {
          pr_detect_ambiguous_reason: PR_DETECT_AMBIGUOUS_REASON,
          pr_detect_ambiguous_since: since,
          pr_detect_ambiguous_ticks: ticks,
        },
        now,
        false
      ),
      result: true,
    };
  });
  if (!written) return;
  if (announce) {
    journalEvent(deps, 'pr-detect-ambiguous', unit(batch.id), {
      reason: PR_DETECT_AMBIGUOUS_REASON,
      branch: batch.branch ?? undefined,
      matches: matches.join(','),
      at: now.toISOString(),
      since,
      ticks_persisted: ticks,
      // #789 review: "close the extras" (a MERGED PR cannot be closed, so it
      // never leaves `gh pr list --state merged`) was never an actionable
      // remedy — state what actually resolves it instead: the operator names
      // the batch's own PR with `sched attach-pr` (#824), which holds it to
      // these same candidate checks.
      detail: `${matches.length} MERGED PRs match head=${batch.branch ?? '?'} (#${matches.join(', #')}) — refusing to guess which is ours; nothing recorded. The batch still reconciles via commits-in-base/members-closed evidence if either holds; otherwise inspect the candidates and record the batch's own with \`sched attach-pr --batch ${batch.id} <pr>\`, or \`sched abandon --batch ${batch.id}\``,
    });
  }
}

/**
 * #686: reconcile a `blocked` batch whose work demonstrably shipped anyway.
 * `reconcilePrWatch` above only watches `awaiting-merge` batches, and
 * `resumeBlockedGate` only re-runs the gate — so a batch blocked on a stale
 * verdict (the concrete case: `gate-inconclusive:test.focused`, itself often
 * a #690-declined gate TIMEOUT) whose PR merged out of band — or whose every
 * member commit is already in the base — stayed blocked FOREVER: no report,
 * no teardown, an operator-visible `blocked` row, and members stuck
 * `in-work`. Sibling of the per-issue `reconcileStaleFailedParks`
 * (engine.ts) under the same principle: ground truth beats the ledger, for
 * ANY stale verdict — the blocked_reason is deliberately not examined.
 *
 * Evidence (cheapest first): the batch PR is MERGED with a real timestamp (a
 * merged batch PR contains the whole batch branch) — including one
 * `batch.pr` never recorded at all (#789): when `pr === null`, before falling
 * through to the weaker branch/members evidence below, look for exactly one
 * MERGED PR whose head is the batch branch (`imboard#4255`, a hand-opened PR
 * the ledger never saw). Positive evidence only — zero candidates changes
 * nothing, more than one is `ambiguous` and journaled rather than guessed —
 * or the batch branch has fully landed in the base branch. A survivability
 * guard applies to every path (see `everySurvivingMemberDispatched`) — a
 * batch with a surviving member that was never dispatched is not
 * reconcilable.
 *
 * On reconcile the batch joins the SAME rail a normally-merged batch takes:
 * `blocked → merged → deployed` (the `blocked → merged` edge exists for
 * exactly this caller), surviving members walked to `done` along legal
 * edges, and — when the batch now carries a PR (recorded before or detected
 * here) — the ordinary `deployed` machinery dispatches the report agent next
 * tick, with teardown after `batch-report done`. With no PR at all no report
 * agent can be prompted (it names the PR), so the same lock continues
 * `deployed → reported → done` and the worktree is torn down here instead;
 * the journal line says why no report agent was dispatched rather than
 * leaving the gap silent.
 *
 * Bounded by construction: only `blocked` batches within the window are
 * examined, the PR check is one `gh` call, git runs only when PR evidence
 * didn't already reconcile, and a reconciled batch leaves `blocked` — the
 * one journal line fires on the one-way transition, never per-tick (the
 * #632 lesson: no journal inside a loop that doesn't terminate the unit).
 */
export function reconcileStaleBlockedBatches(
  deps: BatchDispatchDeps,
  now: Date,
  result: BatchTickResult,
  anchorCtx: AnchorTickContext | undefined
): void {
  const state = deps.store.load();
  const nowMs = now.getTime();
  for (const batch of state.batches) {
    if (batch.status !== 'blocked') {
      // #789 review: the marker is scoped to ONE `blocked` stretch, exactly
      // like `pr_watch_failed_*`'s own `awaiting-merge` scoping (#633) — the
      // batch left `blocked` (this reconcile's own success below, `sched
      // resume --batch`, or `sched abandon`), so a LATER re-block — even of
      // the SAME batch with the SAME candidate PRs — must journal a fresh
      // first line, never silently continue a stale streak from before.
      clearPrDetectAmbiguous(deps, batch, now);
      continue;
    }
    if (nowMs - Date.parse(batch.updated_at) >= STALE_BLOCKED_RECONCILE_WINDOW_MS) continue;
    if (!everySurvivingMemberDispatched(state, batch)) continue;

    let evidence:
      | { kind: 'pr-merged'; pr: number; mergedAt: string }
      | { kind: 'commits-in-base' }
      | { kind: 'members-closed' }
      | null = null;
    // #789 review: one outer variable for the whole lookup outcome (rather
    // than three separate booleans/values re-deriving pieces of it) — the
    // resolution block below reads `lookup.kind` directly instead of a
    // parallel flag that has to be kept in sync with it by hand.
    let lookup: MergedPrLookup | undefined;
    if (batch.pr !== null) {
      const truth = deps.groundTruth.prState(batch.pr);
      if (truth !== undefined && truth.state === 'MERGED' && truth.mergedAt !== null) {
        evidence = { kind: 'pr-merged', pr: batch.pr, mergedAt: truth.mergedAt };
      }
    } else if (batch.branch !== null) {
      // #789: batch.pr was never recorded — a hand-opened or manually
      // recovered PR the ledger never saw (the imboard#4255 shape). Look for
      // exactly one MERGED PR whose head is the batch branch before falling
      // through to the weaker branch/members evidence below. Positive
      // evidence only: `undefined` (unreachable) touches nothing, and
      // `ambiguous` (more than one candidate) is journaled, never guessed.
      lookup = deps.groundTruth.mergedPrForBranch?.(
        batch.branch,
        batch.base_branch,
        batch.created_at
      );
      if (lookup?.kind === 'found') {
        evidence = { kind: 'pr-merged', pr: lookup.pr, mergedAt: lookup.mergedAt };
      }
    }
    // Set only when THIS tick's automatic lookup found the PR — never when
    // `batch.pr` was already recorded (that PR is reported via `evidence.pr`
    // as before, and there is nothing new to persist).
    const detectedPr = lookup?.kind === 'found' ? lookup.pr : null;
    if (evidence === null && branchMergedIntoBase(deps, batch)) {
      evidence = { kind: 'commits-in-base' };
    }
    // #768: the evidence that survives a rebase-merge (which rewrites SHAs, so
    // the ancestry probe above can never pass) and a member shipped through a
    // PR of its own (nothing batch-shaped ever merges): every member issue is
    // CLOSED as completed BY CODE IN THE BASE (a merged PR / reachable commit —
    // never a bare hand close) with no failure trail — the SAME strict
    // predicate the anchor close uses, so the two never disagree.
    if (
      evidence === null &&
      anchorCtx !== undefined &&
      membersShippedVerdict(state, batch, anchorCtx.read, {
        repo: anchorCtx.repo,
        commitInBase: anchorCtx.commitInBase,
      }).kind === 'closable'
    ) {
      evidence = { kind: 'members-closed' };
    }
    // #789: resolve the ambiguity streak exactly once per tick. An ambiguous
    // lookup records only when the batch ISN'T reconciling by other evidence
    // this same tick; any evidence at all (including a `found`/`none` lookup
    // result) clears a stale or same-tick streak — reconciling via ANY
    // evidence means the batch is leaving `blocked`, so a same-tick ambiguity
    // is moot too.
    if (lookup?.kind === 'ambiguous' && evidence === null) {
      recordPrDetectAmbiguous(deps, batch, lookup.matches, now);
    } else if (evidence !== null || lookup?.kind === 'found' || lookup?.kind === 'none') {
      clearPrDetectAmbiguous(deps, batch, now);
    }
    if (evidence === null) continue;
    // ...but never tear its worktree down: the members shipped OUTSIDE the
    // batch branch, so the blocked integration worktree may hold an
    // operator's unpushed repair work. It is left in place, inert, and the
    // journal says so.
    const keepWorktree = evidence.kind === 'members-closed';

    const blockedReason = batch.blocked_reason ?? 'blocked';
    const failedAt = batch.updated_at;
    let reconciled = false;
    let unwalkable: number[] = [];
    // #789 review: what the lock ACTUALLY applied, not what the outer
    // snapshot predicted — re-derived from `b` (read under the lock) below,
    // since `batch.pr` could in principle have changed between the snapshot
    // above and the lock acquiring (e.g. `sched attach-pr`, #824).
    let effectivePr: number | null = null;
    let prWasRecorded = false;
    deps.store.withLock((s) => {
      const b = findBatch(s, batch.id);
      // Re-check under the lock: `sched resume --batch` (a passing recheck)
      // or `sched abandon` may have moved the batch out from under the
      // snapshot this pass started from.
      if (!b || b.status !== 'blocked') return { state: s, result: undefined };
      // #789: record the auto-detected PR as part of the SAME transition that
      // leaves `blocked` — a batch whose ledger never had one now does. Only
      // when `b.pr` is STILL null under the lock — never overwrite a PR
      // something else recorded between the snapshot and here.
      prWasRecorded = detectedPr !== null && b.pr === null;
      effectivePr = prWasRecorded ? detectedPr : b.pr;
      let n = transitionBatch(
        s,
        batch.id,
        'merged',
        {
          // The ambiguity streak (this tick's own, or a stale one) is moot
          // the instant the batch reconciles by any evidence — fold the
          // clear into this same transition instead of a separate lock write.
          ...CLEARED_PR_DETECT_AMBIGUOUS_FIELDS,
          ...(prWasRecorded ? { pr: detectedPr as number } : {}),
          // #855: persist the keep decision in the same transition, so every
          // later teardown path — the terminal-batch safety net included —
          // reads it for `member_runs[]` too.
          ...(keepWorktree ? { worktree_kept: true } : {}),
        },
        now
      );
      n = transitionBatch(n, batch.id, 'deployed', {}, now);
      unwalkable = [];
      for (const issue of b.members) {
        let entry = findEntry(n, issue);
        if (!entry || isPreservedMember(entry)) continue;
        let guard = 0;
        while (entry !== undefined) {
          const nextStatus = MEMBER_RECONCILE_CHAIN[entry.status];
          if (nextStatus === undefined || guard++ > 8) break; // chain is 4 long; never loop forever on a bad table
          try {
            n = transitionIssue(n, issue, nextStatus, {}, now);
          } catch {
            // Not reachable along legal edges from here — name it in the
            // journal rather than forcing an illegal transition.
            unwalkable.push(issue);
            break;
          }
          entry = findEntry(n, issue);
        }
      }
      // The batch now carries a PR — recorded before, recorded just above,
      // or still null — only when one exists does the ordinary `deployed`
      // machinery have anything to hand the report agent. A members-closed
      // reconcile has no merged batch PR to report on regardless.
      if (effectivePr === null || evidence.kind === 'members-closed') {
        // No (merged) PR → no report agent is possible (its prompt names the
        // PR). Finish the terminal rail and let teardown run below.
        n = transitionBatch(n, batch.id, 'reported', {}, now);
        n = transitionBatch(n, batch.id, 'done', {}, now);
      }
      reconciled = true;
      return { state: n, result: undefined };
    });
    if (!reconciled) continue;
    const finishInline = effectivePr === null || evidence.kind === 'members-closed';

    journalEvent(deps, 'stale-failure-reconciled', unit(batch.id), {
      pr: effectivePr ?? undefined,
      reason: blockedReason,
      failedAt,
      evidence: evidence.kind,
      ...(evidence.kind === 'pr-merged' ? { mergedAt: evidence.mergedAt } : {}),
      ...(prWasRecorded ? { pr_detected: true } : {}),
      detail:
        (evidence.kind === 'pr-merged'
          ? (prWasRecorded
              ? `batch.pr was never recorded — detected PR #${evidence.pr} MERGED with head=${batch.branch} (gh pr list --state merged), recorded batch.pr=${evidence.pr}`
              : `PR #${evidence.pr} is MERGED`) +
            ` — ledger reconciled blocked (${blockedReason}) to the merged rail (blocked at ${failedAt}); report and teardown will now dispatch`
          : evidence.kind === 'members-closed'
            ? `every member issue is CLOSED as completed on GitHub with no failure trail — ledger reconciled blocked (${blockedReason}) to shipped (blocked at ${failedAt})`
            : `every member commit is an ancestor of ${batch.base_branch} — ledger reconciled blocked (${blockedReason}) to shipped (blocked at ${failedAt})`) +
        (finishInline
          ? ' — no merged PR of its own, so no report agent can be prompted; ' +
            (keepWorktree
              ? `worktree KEPT in place (${batch.worktree ?? 'none'}) — the work shipped outside the batch branch, which may hold unpushed work; once inspected, remove it with \`git worktree remove\` (or \`worktree-pool return\` if pool-claimed)`
              : 'teardown dispatched inline')
          : '') +
        (unwalkable.length > 0
          ? `; members NOT walked (no legal edge): ${unwalkable.join(',')}`
          : ''),
    });
    result.mergeAccepted.push(unit(batch.id));
    if (finishInline && !keepWorktree) {
      teardownBatch(deps, batch.id, now);
    }
  }
}

/**
 * #791: once a `done` batch's kept worktree (left in place by the
 * `members-closed` branch above) is DEFINITIVELY gone — the path no longer
 * exists on disk, or the pool itself now reports it back as a warm spare —
 * clear the ledger's `worktree`/`pool_claimed` (and, separately,
 * `member_worktree`/`member_pool_claimed`, and — #834 — each live
 * `member_runs[]` entry's `torn_down`) fields so `sched status`'s
 * `kept-worktree` warning does not persist after the operator's cleanup
 * already happened. Ledger-only, by construction: this function reads
 * `fsExists` and `worktree-pool status --json` (both read-only) and never
 * builds a `git worktree remove` / `worktree-pool return` argv — the actual
 * removal stays entirely the operator's call, exactly like the warning
 * itself. Bounded the same way the warning's own candidate scan is: only
 * `done` batches carrying a kept worktree are considered, which in practice
 * is a small set.
 *
 * #834: `MemberRun.worktree` is a required `string` (unlike
 * `BatchEntry.worktree: string | null`) — there is no null to clear it to,
 * so "cleared" for a member run means `torn_down: true`, the same flag
 * `recordRunTeardown` sets after a teardown that verifiably landed. Set
 * here it means the same thing evidentially (nothing is holding this path
 * any more), just reached by definitive evidence instead of by running
 * `teardownParallelRuns`.
 *
 * #834/#855: a terminal batch's live `member_runs[]` entries are ALSO
 * reached by the terminal-batch arm in `runBatchTick` (search
 * `TERMINAL_BATCH_STATUSES.has(batch.status)` above the call site below),
 * added by #809 for `sched stop`/`abandon`, which runs earlier in the same
 * tick than this function. Since #855 that arm respects the keep decision
 * (`worktree_kept`) and marks a run torn down only after a teardown that
 * verifiably landed, so on a KEPT batch, or a run whose teardown failed
 * (`teardown_failed_at`), `torn_down` stays false and this function is the
 * only thing that ever clears it — once the operator has removed or
 * returned the tree. On a non-kept batch the arm usually tears the tree
 * down (and records it) first.
 *
 * Exported (not part of the package's public `index.ts` surface — same
 * test-only convention as `reconcileStaleBlockedBatches`) so `member_runs[]`
 * tests can call it directly, isolated from the terminal-batch safety net
 * described above, which reaches a non-kept batch's `member_runs[]` first
 * when both run inside one `runBatchTick` call.
 */
export function reconcileKeptWorktrees(deps: BatchDispatchDeps, now: Date): void {
  const state = deps.store.load();
  const fsExists = deps.fsExists ?? ((p: string) => fs.existsSync(p));
  // #855: a `stopped`/`dissolved` batch's run whose teardown failed is a
  // leftover too (`isLeftoverMemberRun`) — its ledger clears on the same
  // evidence once the operator has dealt with it.
  const candidates = state.batches.filter(
    (b) =>
      (b.status === 'done' && (b.worktree !== null || b.member_worktree !== null)) ||
      b.member_runs.some((r) => isLeftoverMemberRun(b, r))
  );
  if (candidates.length === 0) return;

  const needsPoolCheck = candidates.some(
    (b) =>
      (b.worktree !== null && b.pool_claimed) ||
      (b.member_worktree !== null && b.member_pool_claimed) ||
      b.member_runs.some((r) => r.pool_claimed && isLeftoverMemberRun(b, r))
  );
  // One pool query per TICK, not per candidate — `worktree-pool status` is a
  // real subprocess (`npx ...`), and this reconcile is meant to be cheap.
  const poolStatusJson = needsPoolCheck
    ? deps.exec(POOL_BIN, [...POOL_ARGS_PREFIX, 'status', '--json'], deps.repoDir)
    : null;

  const goneOrReturned = (worktree: string, poolClaimed: boolean): boolean => {
    if (!fsExists(worktree)) return true;
    if (poolClaimed && poolStatusJson !== null) {
      return poolEntryFor(poolStatusJson, worktree) === 'warm';
    }
    return false;
  };

  for (const batch of candidates) {
    const clears: Omit<Partial<BatchEntry>, 'id' | 'status'> = {};
    const clearedFields: string[] = [];
    const done = batch.status === 'done';
    if (done && batch.worktree !== null && goneOrReturned(batch.worktree, batch.pool_claimed)) {
      clears.worktree = null;
      clears.pool_claimed = false;
      clearedFields.push('worktree', 'pool_claimed');
    }
    if (
      done &&
      batch.member_worktree !== null &&
      goneOrReturned(batch.member_worktree, batch.member_pool_claimed)
    ) {
      clears.member_worktree = null;
      clears.member_pool_claimed = false;
      clearedFields.push('member_worktree', 'member_pool_claimed');
    }

    // #834: unlike `worktree`/`member_worktree`, `member_runs[]` is actively
    // mutated by many OTHER code paths while a tick runs (member dispatch,
    // eviction, `recordRunTeardown`, `sched attach-pr`, ...), so its evidence
    // check must NOT be computed from this function's own outer, unlocked
    // `batch` snapshot: `patchBatch` merges `member_runs` as a whole-array
    // replacement, not per-entry, so writing an array built from a stale
    // snapshot would silently discard a concurrent writer's change to a
    // SIBLING entry in the gap between this snapshot and the lock below
    // (a lost update — found in review). Only a coarse "is there anything
    // to look at" pre-check runs out here, to decide whether entering the
    // lock is worth it at all; the real per-run evidence check re-reads
    // `member_runs` fresh, from the batch `withLock` reloads below.
    const mightClearRuns = batch.member_runs.some((r) => isLeftoverMemberRun(batch, r));

    if (clearedFields.length === 0 && !mightClearRuns) continue;

    // A missing directory alone cannot turn an ownership refusal into
    // success while Git still lists it. Probe outside the state lock.
    const evidenceKey = (r: MemberRun) =>
      JSON.stringify([
        r.issue,
        r.index,
        r.branch,
        r.worktree,
        r.pool_claimed,
        r.teardown_failed_at,
      ]);
    const verifiedGone = new Set(
      batch.member_runs
        .filter(
          (r) =>
            r.teardown_failed_at &&
            (!r.pool_claimed || poolConfirmsReleased(poolStatusJson, r.worktree, r.branch)) &&
            !r.torn_down &&
            !fsExists(r.worktree) &&
            !listedAsWorktree(deps.exec, deps.repoDir, r.worktree)
        )
        .map(evidenceKey)
    );
    const clearedRunIssues: number[] = [];
    deps.store.withLock((s) => {
      const b = findBatch(s, batch.id);
      // Re-check under the lock: another tick, or an operator command, may
      // have already moved this batch or cleared the fields itself.
      if (!b || b.status !== batch.status) return { state: s, result: undefined };
      const runClears: Omit<Partial<BatchEntry>, 'id' | 'status'> = {};
      if (mightClearRuns) {
        const updatedRuns: MemberRun[] = b.member_runs.map((run) => {
          if (!isLeftoverMemberRun(b, run)) return run;
          if (!goneOrReturned(run.worktree, run.pool_claimed)) return run;
          if (run.teardown_failed_at && run.branch !== memberBranchFor(b.id, run.index, run.issue))
            return run;
          if (
            run.teardown_failed_at &&
            !verifiedGone.has(evidenceKey(run)) &&
            !(
              run.pool_claimed &&
              poolEntryFor(poolStatusJson ?? '', run.worktree) === 'warm' &&
              poolConfirmsReleased(poolStatusJson, run.worktree, run.branch)
            )
          )
            return run;
          clearedRunIssues.push(run.issue);
          return { ...run, torn_down: true };
        });
        if (clearedRunIssues.length > 0) runClears.member_runs = updatedRuns;
      }
      if (Object.keys(clears).length === 0 && Object.keys(runClears).length === 0) {
        return { state: s, result: undefined };
      }
      return {
        state: patchBatch(s, batch.id, { ...clears, ...runClears }, now, false),
        result: undefined,
      };
    });

    if (clearedRunIssues.length > 0) {
      clearedFields.push(`member_runs[${clearedRunIssues.join(',')}].torn_down`);
    }
    if (clearedFields.length === 0) continue;

    journalEvent(deps, 'kept-worktree-cleared', unit(batch.id), {
      cleared: clearedFields.join(','),
      detail: `kept-worktree ledger field(s) cleared on definitive evidence (${clearedFields.join(', ')}) — path gone or pool reports it returned; no removal command was run`,
    });
  }
}

/**
 * #768: what one tick's anchor work reads GitHub and git through — built once
 * per tick so the stale-blocked reconcile and the anchor close never read the
 * same issue twice in a tick. `undefined` when the tick cannot verify anything
 * (no issue-closure ground truth, or no verified `anchorRepo`): then neither
 * pass acts at all.
 */
interface AnchorTickContext {
  repo: string;
  /** Cached for the tick — the verdict passes. */
  read: IssueCloseReader;
  /** Uncached — the re-read immediately before an irreversible close. */
  readFresh: IssueCloseReader;
  commitInBase: CommitInBase;
}

function anchorTickContext(deps: BatchDispatchDeps): AnchorTickContext | undefined {
  const reader = issueCloseReader(deps.groundTruth);
  if (reader === undefined || deps.anchorRepo === undefined) return undefined;
  const cache = new Map<number, IssueCloseTruth | undefined>();
  const read: IssueCloseReader = (issue) => {
    if (!cache.has(issue)) cache.set(issue, reader(issue));
    return cache.get(issue);
  };
  const fetched = new Map<string, boolean>();
  const commitInBase: CommitInBase = (oid, baseBranch) => {
    // CWE-88: both are interpolated into git argv — the oid comes from GitHub.
    if (!GIT_OID_RE.test(oid) || !SAFE_REF_RE.test(baseBranch)) return false;
    if (!fetched.has(baseBranch)) {
      fetched.set(
        baseBranch,
        deps.exec('git', ['fetch', 'origin', baseBranch], deps.repoDir) !== null
      );
    }
    // A failed fetch leaves a possibly stale `origin/<base>` (a force-push may
    // have dropped the commit since): unverifiable, so never evidence.
    if (fetched.get(baseBranch) !== true) return false;
    // `--is-ancestor` exits 0 (non-null) iff reachable; 1 and any failure → null.
    return (
      deps.exec(
        'git',
        ['merge-base', '--is-ancestor', oid, `origin/${baseBranch}`],
        deps.repoDir
      ) !== null
    );
  };
  return { repo: deps.anchorRepo, read, readFresh: reader, commitInBase };
}

/**
 * #768: close a batch's anchor issue when — and ONLY when — the positive
 * evidence holds: every member CLOSED as completed by code that landed in the
 * base, and no member evicted, handed back, requeued, or failed
 * (`anchor-close.ts`). Before this, the anchor closed only on the happy path
 * (batch-integrate's #720 step), so a blocked or hand-recovered batch — or one
 * whose members shipped through PRs of their own — left it open forever
 * (imboard#4244, imboard#4253).
 *
 * Every other shape is left strictly alone: a blocked, abandoned, or
 * partially shipped batch keeps its anchor open, and `sched status --anchors`
 * shows it as `needs-operator`. Closing an anchor on a terminal transition
 * alone was rejected on #768 — it would bury the failure trail.
 *
 * Bounded: only `blocked`/`done` batches touched within
 * `STALE_BLOCKED_RECONCILE_WINDOW_MS` whose anchor is not yet recorded closed
 * are examined (an older one is only ever surfaced, never auto-closed); the
 * ledger check runs first and costs no GitHub call; member reads stop at the
 * first disqualifier or undecided member (#850). When this pass reads an
 * anchor and finds it closed it records `anchor_closed_at` and never polls it
 * again. A batch the ledger rules out is never read here at all, so its
 * `anchor_closed_at` stays null — the sweep reads (but never closes) those
 * anchors when asked.
 */
function reconcileAnchorClosure(
  deps: BatchDispatchDeps,
  now: Date,
  ctx: AnchorTickContext | undefined
): void {
  if (ctx === undefined) return;
  const state = deps.store.load();
  for (const batch of openAnchorBatches(state, ANCHOR_CLOSE_BATCH_STATUSES)) {
    if (now.getTime() - Date.parse(batch.updated_at) >= STALE_BLOCKED_RECONCILE_WINDOW_MS) {
      continue;
    }
    // Deliberately BEFORE classifyAnchor (which repeats it): a ledger-ruled-out
    // batch must cost no GitHub read, and a blocked one is re-checked every tick.
    if (anchorLedgerBlockers(state, batch).length > 0) continue;

    const verdict = classifyAnchor(state, batch, ctx.read, {
      repo: ctx.repo,
      commitInBase: ctx.commitInBase,
    });
    if (verdict.kind === 'anchor-closed') {
      // Closed outside this pass — or by a prior pass that crashed before
      // recording it; either way the trail gets one line.
      recordAnchorClosed(deps, batch.id, now);
      journalEvent(deps, 'anchor-closed', unit(batch.id), {
        issue: batch.anchor,
        detail: `anchor #${batch.anchor} found already closed — recorded, never polled again`,
      });
      continue;
    }
    if (verdict.kind !== 'closable') {
      clearAnchorCloseFailed(deps, batch, now);
      continue;
    }

    // The GitHub reads above took time: re-check the ledger on a FRESH load,
    // immediately before the irreversible close, so an eviction, `abandon` or
    // `stop` that landed meanwhile is never closed over.
    const stillClean = deps.store.withLock((s) => {
      const fresh = findBatch(s, batch.id);
      const ok =
        fresh !== undefined &&
        fresh.anchor_closed_at === null &&
        ANCHOR_CLOSE_BATCH_STATUSES.has(fresh.status) &&
        anchorLedgerBlockers(s, fresh).length === 0;
      return { state: s, result: ok };
    });
    // ...and GitHub itself, uncached: a member reopened or the anchor handed
    // back since the (cached) verdict read must stop the close too.
    const freshVerdict = stillClean
      ? classifyAnchor(state, batch, ctx.readFresh, {
          repo: ctx.repo,
          commitInBase: ctx.commitInBase,
        })
      : undefined;
    if (freshVerdict?.kind !== 'closable') {
      clearAnchorCloseFailed(deps, batch, now);
      continue;
    }

    const outcome = closeAnchor(
      deps.exec,
      deps.repoDir,
      ctx.repo,
      batch,
      batch.anchor,
      verdict.members
    );
    const shipped = verdict.members.map((m) => `#${m.issue}: ${m.shipped_by}`).join('; ');
    if (outcome !== 'closed') {
      recordAnchorCloseFailed(deps, batch, outcome, shipped, now);
      continue;
    }
    // Journal before recording: a crash between the two leaves the line, and
    // the next tick records the (already-closed) anchor.
    journalEvent(deps, 'anchor-closed', unit(batch.id), {
      issue: batch.anchor,
      detail: `every member closed as completed by code in ${batch.base_branch}, no failure trail — ${shipped}`,
    });
    recordAnchorClosed(deps, batch.id, now);
  }
}

function recordAnchorClosed(deps: BatchDispatchDeps, batchId: string, now: Date): void {
  deps.store.withLock((s) => ({
    // Bookkeeping, not activity — `updated_at` is the blocked-window clock.
    state: patchBatch(
      s,
      batchId,
      { anchor_closed_at: now.toISOString(), ...CLEARED_ANCHOR_CLOSE_FAILED_FIELDS },
      now,
      false
    ),
    result: undefined,
  }));
}

/**
 * The anchor stopped qualifying: end any `anchor-close-failed` streak, so the
 * next failure episode journals its own first line instead of continuing a
 * stale streak's count. A no-op (no write) when no streak is recorded.
 */
function clearAnchorCloseFailed(deps: BatchDispatchDeps, batch: BatchEntry, now: Date): void {
  clearBatchDedupMarker(
    deps,
    batch,
    batch.anchor_close_failed_reason,
    CLEARED_ANCHOR_CLOSE_FAILED_FIELDS,
    now
  );
}

/**
 * A close that qualified but failed: journal it on the streak's first tick and
 * every `JOURNAL_DEDUP_REANNOUNCE_TICKS` after — never every tick (#632) —
 * exactly `reconcilePrWatch`'s `pr-watch-failed` dedup.
 */
function recordAnchorCloseFailed(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  outcome: Exclude<AnchorCloseOutcome, 'closed'>,
  shipped: string,
  now: Date
): void {
  const { since, ticks, announce } = advanceBatchDedupStreak(
    batch.anchor_close_failed_reason,
    batch.anchor_close_failed_since,
    batch.anchor_close_failed_ticks,
    outcome,
    now
  );
  if (announce) {
    journalEvent(deps, 'anchor-close-failed', unit(batch.id), {
      issue: batch.anchor ?? undefined,
      reason: outcome,
      at: now.toISOString(),
      since,
      ticks_persisted: ticks,
      detail: `anchor #${batch.anchor} qualifies for close (${shipped}) but ${outcome}; retried every tick — the gh error is on the engine's stderr ('⚠ sched …')`,
    });
  }
  deps.store.withLock((s) => ({
    state: patchBatch(
      s,
      batch.id,
      {
        anchor_close_failed_reason: outcome,
        anchor_close_failed_since: since,
        anchor_close_failed_ticks: ticks,
      },
      now,
      false
    ),
    result: undefined,
  }));
}

/**
 * Remove the batch's shared worktree — called both on the happy path
 * (`reconcileReportSlot`, after `batch-report done`) and on every dissolve
 * path (`runValidate`'s unattributable-suite dissolve, `evictMemberDirectly`'s
 * eviction-threshold dissolve): a dissolved batch's worktree is otherwise
 * left on disk forever, since nothing else ever calls this for it.
 */
function teardownBatch(deps: BatchDispatchDeps, batchId: string, now: Date): void {
  // #855: a kept batch's trees are the operator's — every teardown path reads
  // the same persisted decision. Only its live agents are stopped.
  if (findBatch(deps.store.load(), batchId)?.worktree_kept === true) {
    teardownParallelRuns(deps, batchId, null, now);
    return;
  }
  // #677: the current member's worktree goes first — it is batch-owned
  // state on the same teardown path as the shared tree, and a blocked or
  // dissolved batch must not leak a member tree (its branch/fields are
  // cleared by the helper; a gate-inconclusive BLOCK that intends to resume
  // never reaches this function). The batch is terminal here, so the
  // ranges-recorded membership of the last current member is a safe landed
  // signal (a range exists only for a member whose verified work landed).
  const terminal = findBatch(deps.store.load(), batchId);
  const lastMemberLanded =
    terminal?.ranges.some((r) => r.issue === terminal.members[terminal.executing_member - 1]) ===
    true;
  const serial = teardownMemberWorktree(deps, batchId, now, lastMemberLanded);
  teardownParallelRuns(deps, batchId, serial, now);
  deleteMemberBranches(deps, batchId);
  const state = deps.store.load();
  const batch = findBatch(state, batchId);
  if (!batch || batch.worktree === null) return;
  const root = deps.exec('git', ['rev-parse', '--show-toplevel'], deps.repoDir) ?? deps.repoDir;
  // Pool-claimed worktrees are validated by the pool's own `return` (it only
  // accepts paths in pool state) and can legitimately live outside either
  // `isSafeWorktree` root when `.worktree-pool.json` configures a custom
  // `pool_dir` — mirrors `runTeardown`'s own internal skip for `poolClaimed`.
  if (batch.pool_claimed !== true && !isSafeBatchWorktree(deps, root, batch.worktree)) {
    journalEvent(deps, 'teardown-failed', unit(batchId), {
      reason: 'unsafe-worktree-path',
      detail: batch.worktree,
    });
    return;
  }
  const result = runTeardown(
    deps.exec,
    deps.repoDir,
    { worktree: batch.worktree, poolClaimed: batch.pool_claimed === true, branch: batch.branch },
    deps.fsExists
  );
  journalEvent(
    deps,
    result.cleanup === 'done' ? 'teardown-done' : 'teardown-failed',
    unit(batchId),
    {
      cleanup: result.cleanup,
      detail: result.detail,
      worktree: batch.worktree,
    }
  );
}

/**
 * #840: `teardownBatch`'s member-branch cleanup — `pruneMemberBranches`
 * (recovery.ts) plus the journal line. Best-effort: a failed listing or delete
 * is journaled, never thrown into the teardown path; a kept batch
 * (`worktree_kept`) never gets here.
 */
function deleteMemberBranches(deps: BatchDispatchDeps, batchId: string): void {
  const pruned = pruneMemberBranches(deps.exec, deps.repoDir, deps.store.load(), batchId);
  if (pruned === null) {
    journalEvent(deps, 'teardown-failed', unit(batchId), {
      cleanup: 'member-branches-unlisted',
      detail: `could not list origin's batch/${batchId}-m* member branches — none deleted`,
    });
    return;
  }
  const { deleted, kept, failed } = pruned;
  if (deleted.length + kept.length + failed.length === 0) return;
  journalEvent(
    deps,
    failed.length === 0 ? 'member-branches-deleted' : 'teardown-failed',
    unit(batchId),
    {
      ...(failed.length === 0 ? {} : { cleanup: 'member-branches-delete-failed' }),
      detail:
        `deleted=${deleted.join(',') || 'none'} kept=${kept.join(',') || 'none'}` +
        (failed.length > 0 ? ` failed=${failed.join(',')}` : ''),
    }
  );
}

// --- Parallel member dispatch (#809) ---

/**
 * How a batch should dispatch its members (#809) — decided once, at the
 * `ready → executing` claim, and persisted on `BatchEntry.member_dispatch`.
 *
 * Serial when the operator set `member_parallelism: 1`, or the batch itself
 * says its members are not independent: an eviction group (members that must
 * revert together — e.g. one built on another's API) or a member whose `deps`
 * names another member (it must see that member's landed work before it is
 * cut). Parallel otherwise — the batch-cycle skill's and prep dossier's
 * design (RFC-0001 §J.3: each member works off the integration branch and
 * sees no one else's changes until the parent lands them).
 */
/** @internal exported for tests. */
export function memberDispatchModeFor(
  state: SchedState,
  batch: BatchEntry,
  config: SchedConfig
): MemberDispatchMode {
  if (config.member_parallelism === 1) return 'serial';
  if (batch.eviction_groups.some((group) => group.length > 1)) return 'serial';
  const members = new Set(batch.members);
  for (const issue of batch.members) {
    if (findEntry(state, issue)?.deps.some((dep) => members.has(dep))) return 'serial';
  }
  return 'parallel';
}

/** Whether `batch` runs the parallel member rail — `null` (pre-#809, or not yet claimed) is serial. */
function isParallelBatch(batch: BatchEntry): boolean {
  return batch.member_dispatch === 'parallel';
}

/** At most this many members of one batch run at once (#809) — `max_slots` when unset. */
function memberParallelism(config: SchedConfig): number {
  // Both are validated ≥ 1 at config load (`member_parallelism`, `max_slots`).
  return config.member_parallelism ?? config.max_slots;
}

/** Historical state can outlive a claim. Check the linked checkout immediately before mutation. */
function memberOwnershipRefusal(
  deps: BatchDispatchDeps,
  batchId: string,
  run: Pick<MemberRun, 'worktree' | 'issue' | 'branch'>,
  pooled: boolean
): string | null {
  try {
    const tree = fs.realpathSync(run.worktree);
    if (tree !== run.worktree) return 'noncanonical member tree';
    const snapshot = deps.store.load();
    const claim = liveIssueClaimRefusal(
      snapshot,
      deps.groundTruth,
      tree,
      unit(batchId),
      run.branch
    );
    if (claim) return claim;
    const list = deps.exec('git', ['worktree', 'list', '--porcelain', '-z'], deps.repoDir);
    const rows = list
      ?.split('\0\0')
      .slice(1)
      .map((row) => row.split('\0'));
    if (
      !rows?.some(
        (fields) =>
          fields[0] === `worktree ${tree}` &&
          !fields.some((field) => field.startsWith('prunable')) &&
          fields.includes(`branch refs/heads/${run.branch}`)
      )
    )
      return 'member worktree registration or checked-out branch mismatch';
    const common = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    const rootGit = deps.exec('git', common, deps.repoDir);
    const memberGit = deps.exec('git', common, tree);
    if (!rootGit || !memberGit || fs.realpathSync(rootGit) !== fs.realpathSync(memberGit))
      return 'member belongs to a different or unavailable repository';
    const top = deps.exec('git', ['rev-parse', '--show-toplevel'], tree);
    if (
      !top ||
      fs.realpathSync(top) !== tree ||
      deps.exec('git', ['symbolic-ref', 'HEAD'], tree) !== `refs/heads/${run.branch}`
    )
      return 'member checkout changed or unavailable';
    // Polling setup may take seconds. Re-read all local claims afterwards.
    const state = deps.store.load();
    const claimVersion = (s: SchedState) =>
      JSON.stringify([
        s.slots.map(({ id, unit, role, branch, run_id, gen }) => [
          id,
          unit,
          role,
          branch,
          run_id,
          gen,
        ]),
        s.entries.filter((e) => e.status === 'parked').map((e) => [e.issue, e.mode]),
      ]);
    if (claimVersion(state) !== claimVersion(snapshot))
      return 'slot claims changed during ownership verification';
    if (!pooled && poolOwnsPath(tree)) return 'cold target belongs to a pool';
    const matches = (p: string | null) => {
      if (p === null) return false;
      if (path.resolve(p) === tree) return true;
      // Only a genuinely absent path can be ruled out. Permission failures
      // or a broken symlink must reach the fail-closed catch below.
      if (!fs.lstatSync(p, { throwIfNoEntry: false })) return false;
      const actual = fs.realpathSync(p);
      return actual === tree || actual.startsWith(tree + path.sep);
    };
    for (const b of state.batches) {
      if (b.id !== batchId && TERMINAL_BATCH_STATUSES.has(b.status)) continue;
      if (
        matches(b.worktree) ||
        (b.id !== batchId && matches(b.member_worktree)) ||
        b.member_runs.some(
          (r) => !r.torn_down && (b.id !== batchId || r.issue !== run.issue) && matches(r.worktree)
        )
      )
        return `competing batch claim: ${b.id}`;
    }
    return null;
  } catch {
    return 'member ownership unavailable';
  }
}

/** The teardown target of a member run (or a freshly prepared member tree). */
function runTree(r: MemberRun | MemberWorktree): {
  worktree: string;
  branch: string;
  poolClaimed: boolean;
} {
  return 'pool_claimed' in r
    ? { worktree: r.worktree, branch: r.branch, poolClaimed: r.pool_claimed }
    : { worktree: r.worktree, branch: r.branch, poolClaimed: r.poolClaimed };
}

/**
 * Tear one parallel member run's tree down and record what actually happened
 * (#855) — the one teardown-and-record path for the evict, land and
 * `teardownParallelRuns` rails.
 */
function teardownRunTree(
  deps: BatchDispatchDeps,
  batchId: string,
  run: MemberRun,
  landed: boolean,
  now: Date
): void {
  const cleared = teardownMemberTree(deps, batchId, runTree(run), landed, run.issue, run.index);
  recordRunTeardown(deps, batchId, run, cleared, now);
}

/** The one mapping from a member-tree teardown outcome to its run record (#855). */
function teardownOutcomePatch(cleared: boolean, now: Date): Partial<MemberRun> {
  return cleared ? { torn_down: true } : { teardown_failed_at: now.toISOString() };
}

/**
 * Record a run's teardown outcome. Written AFTER the teardown, so a crash in
 * between re-runs the (idempotent) teardown from `teardownParallelRuns`
 * instead of leaking the tree. #855: `torn_down` is set only when the
 * teardown verifiably landed; a failed one records `teardown_failed_at`
 * instead and leaves the tree on disk for the operator (never retried — see
 * `MemberRun.teardown_failed_at`). The caller's teardown already journaled
 * the failure, once.
 */
function recordRunTeardown(
  deps: BatchDispatchDeps,
  batchId: string,
  run: MemberRun,
  cleared: boolean,
  now: Date
): void {
  deps.store.withLock((s) => {
    const batch = findBatch(s, batchId);
    if (!batch) return { state: s, result: undefined };
    const member_runs = batch.member_runs.map((r) =>
      !r.torn_down &&
      !r.teardown_failed_at &&
      r.issue === run.issue &&
      r.index === run.index &&
      r.branch === run.branch &&
      r.worktree === run.worktree &&
      r.pool_claimed === run.pool_claimed
        ? { ...r, ...teardownOutcomePatch(cleared, now) }
        : r
    );
    return { state: patchBatch(s, batchId, { member_runs }, now), result: undefined };
  });
}

/** Merge `patch` into member `issue`'s run record (no-op when it has none). */
function patchRun(
  state: SchedState,
  batchId: string,
  issue: number,
  patch: Partial<MemberRun>,
  now: Date
): SchedState {
  const batch = findBatch(state, batchId);
  if (!batch || !batch.member_runs.some((r) => r.issue === issue)) return state;
  return patchBatch(
    state,
    batchId,
    { member_runs: batch.member_runs.map((r) => (r.issue === issue ? { ...r, ...patch } : r)) },
    now
  );
}

/** Insert or replace member `run.issue`'s run record. */
function upsertRun(state: SchedState, batchId: string, run: MemberRun, now: Date): SchedState {
  const batch = findBatch(state, batchId);
  if (!batch) return state;
  const others = batch.member_runs.filter((r) => r.issue !== run.issue);
  return patchBatch(
    state,
    batchId,
    { member_runs: [...others, run].sort((a, b) => a.index - b.index) },
    now
  );
}

/**
 * Whether `issue` is still an active member of `batch` — not evicted / handed back
 * (its `evictions[]` record — a #810 parked entry keeps `mode: 'slot'` and its
 * batch, so the record is what takes it out), and its queue entry (when it has
 * one) still a live slot-mode entry of THIS batch — which also covers a member
 * stopped, abandoned or operator-requeued out from under the batch.
 */
function memberStillInBatch(state: SchedState, batch: BatchEntry, issue: number): boolean {
  if (batch.evictions.some((e) => e.issue === issue)) return false;
  const entry = findEntry(state, issue);
  if (entry === undefined) return true;
  return (
    entry.mode === 'slot' &&
    entry.batch === batch.id &&
    !TERMINAL_ISSUE_STATUSES.has(entry.status) &&
    !PARKED_MEMBER_STATUSES.has(entry.status)
  );
}

/** Whether member `issue`'s own slot currently holds a live agent. */
function hasLiveMemberSlot(state: SchedState, batchId: string, issue: number): boolean {
  const slot = slotForBatchMember(state, batchId, issue);
  return slot !== undefined && LIVE_SLOT_STATUSES.has(slot.status);
}

/**
 * The next member to (re)spawn: first a run still `running` that holds no slot
 * (an api-error hold released it, its spawn threw, or the engine restarted) —
 * respawned in place, in its own worktree — then the first member in order
 * that has no run yet.
 */
function nextParallelCandidate(
  state: SchedState,
  batch: BatchEntry,
  attempted: ReadonlySet<number>
): { issue: number; index: number; run?: MemberRun } | undefined {
  for (const run of batch.member_runs) {
    if (
      run.status === 'running' &&
      !attempted.has(run.issue) &&
      slotForBatchMember(state, batch.id, run.issue) === undefined &&
      memberStillInBatch(state, batch, run.issue)
    ) {
      return { issue: run.issue, index: run.index, run };
    }
  }
  for (const [i, issue] of batch.members.entries()) {
    if (attempted.has(issue) || batch.member_runs.some((r) => r.issue === issue)) continue;
    if (!memberStillInBatch(state, batch, issue)) continue;
    return { issue, index: i + 1 };
  }
  return undefined;
}

/**
 * Fill the batch's member concurrency: spawn members into their OWN slots
 * (`batch:<id>#<issue>`) while fewer than `member_parallelism` run and the
 * scheduler has free capacity. Each gets its own worktree off the integration
 * branch (`prepareMemberWorktree`, outside the lock) — the integration branch
 * does not move until members land, so concurrent members are all cut from the
 * same base. A member whose worktree cannot be prepared is evicted (parked, #810 —
 * an operator's `sched requeue` runs it full-cycle, which does its own setup)
 * rather than retried every tick in front of the members behind it.
 */
function spawnParallelMembers(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  const limit = memberParallelism(config);
  const fsExists = deps.fsExists ?? ((p: string) => fs.existsSync(p));
  const attempted = new Set<number>();
  // Bounded by the member count: every iteration marks one member attempted.
  for (;;) {
    const state = deps.store.load();
    const batch = findBatch(state, batchId);
    if (!batch || batch.status !== 'executing' || !isParallelBatch(batch)) return;
    const live = batch.member_runs.filter((r) => hasLiveMemberSlot(state, batchId, r.issue)).length;
    if (live >= limit || freeCapacity(state, config) === 0) return;
    const next = nextParallelCandidate(state, batch, attempted);
    if (next === undefined) return;
    attempted.add(next.issue);

    let member: MemberWorktree;
    const reusable =
      next.run !== undefined &&
      fsExists(next.run.worktree) &&
      (next.run.pool_claimed ||
        isSafeBatchWorktree(
          deps,
          deps.exec('git', ['rev-parse', '--show-toplevel'], deps.repoDir) ?? deps.repoDir,
          next.run.worktree
        ));
    if (next.run !== undefined && reusable) {
      member = {
        branch: next.run.branch,
        worktree: next.run.worktree,
        poolClaimed: next.run.pool_claimed,
      };
      const preserved = preserveForRespawn(
        deps,
        batchMemberUnit(batchId, next.issue),
        member.worktree,
        now
      );
      if (preserved) member.preserved = preserved;
    } else {
      // The serial-member fields describe no member of a parallel batch —
      // blank them so the reuse branch re-derives THIS member's branch/path.
      const prep = prepareMemberWorktree(
        deps,
        { ...batch, member_branch: null, member_worktree: null, member_pool_claimed: false },
        next.index,
        next.issue,
        now
      );
      if (!prep.ok) {
        evictMemberDirectly(
          deps,
          config,
          batchId,
          next.issue,
          {
            reason: `member-worktree-prep-failed:${prep.reason}`,
            detail: `member worktree prep failed: ${prep.reason} (member ${next.index} #${next.issue}, branch ${memberBranchFor(batchId, next.index, next.issue)})`,
          },
          now,
          // #844: a run already recorded (a respawn whose tree vanished) must
          // not stay `running` once its member is evicted.
          (s) =>
            patchRun(s, batchId, next.issue, { status: 'evicted', gate_inconclusive: null }, now)
        );
        result.failed.push(batchMemberUnit(batchId, next.issue));
        continue;
      }
      member = prep;
    }

    const recorded = deps.store.withLock((s) => {
      const b = findBatch(s, batchId);
      if (!b || b.status !== 'executing' || slotForBatchMember(s, batchId, next.issue)) {
        return { state: s, result: false };
      }
      // The run is recorded whether or not a slot is free and the spawn
      // succeeds: its worktree exists either way, and a `running` run with no
      // slot is exactly what a later pass respawns in place.
      let n = upsertRun(
        s,
        batchId,
        {
          issue: next.issue,
          index: next.index,
          branch: member.branch,
          worktree: member.worktree,
          pool_claimed: member.poolClaimed,
          status: 'running',
          gate_inconclusive: null,
          torn_down: false,
          teardown_failed_at: null,
        },
        now
      );
      if (freeCapacity(n, config) === 0) return { state: n, result: true };
      const memberUnit = batchMemberUnit(batchId, next.issue);
      const assigned = assignToIdleSlot(n, memberUnit, 'member', now, 'cycle');
      const slot = assigned.state.slots.find((x) => x.id === assigned.slotId);
      if (!slot) return { state: n, result: true };
      n = spawnMemberAgent(deps, dispatch, assigned.state, slot, batchId, now, result, {
        index: next.index,
        issue: next.issue,
        member,
        unitId: memberUnit,
        release: (st) => releaseBatchMemberSlot(st, batchId, next.issue, now),
      }).state;
      n = patchBatch(
        n,
        batchId,
        { executing_member: Math.max(b.executing_member, next.index) },
        now
      );
      return { state: n, result: true };
    });
    if (!recorded && next.run === undefined) {
      // The batch left `executing` (stopped/abandoned/dissolved) while the
      // tree was being prepared outside the lock — nothing records it, so
      // give it back now rather than leak a worktree/pool claim.
      journalEvent(deps, 'unit-failed', unit(batchId), {
        issue: next.issue,
        reason: 'member-worktree-orphaned',
        detail: `batch left executing while member ${next.index}'s tree ${member.worktree} was prepared — tearing it down`,
      });
      teardownMemberTree(deps, batchId, runTree(member), false, next.issue, next.index);
    }
  }
}

/**
 * Evict one parallel member directly (RFC F.1 — its commits never landed) and
 * tear its worktree down; the pushed member branch is KEPT on origin (the
 * evicted work's only recoverable copy, as in serial mode). A dissolve this
 * tips over is torn down by `teardownBatch`, which covers every live run.
 */
function evictParallelMember(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  batchId: string,
  run: MemberRun,
  failure: MemberFailure,
  now: Date,
  result: BatchTickResult,
  /** #844: the member's own slot release — committed in the eviction's write. */
  release?: (s: SchedState) => SchedState,
  afterEvict?: () => void
): void {
  const { batchEnded, duplicate } = evictMemberDirectly(
    deps,
    config,
    batchId,
    run.issue,
    failure,
    now,
    // #844: the run's `evicted` status lands in the eviction's write too — a
    // separate write left an evicted member's run `running` (slotless, its
    // tree kept until batch end) when the engine exited in between.
    (s) =>
      patchRun(
        release ? release(s) : s,
        batchId,
        run.issue,
        { status: 'evicted', gate_inconclusive: null },
        now
      )
  );
  if (duplicate) return;
  afterEvict?.();
  result.failed.push(batchEnded ? unit(batchId) : batchMemberUnit(batchId, run.issue));
  if (batchEnded) return;
  teardownRunTree(deps, batchId, run, false, now);
}

/**
 * Reconcile one parallel member's slot — the parallel twin of
 * `reconcileMemberSlot`: the same fenced milestone read, the same incremental
 * gate (in the member's OWN worktree), the same eviction rail. A verified
 * member does NOT land here: landing is ordered (`advanceParallelBatch`), so
 * it only leaves `running` and gives its slot back.
 */
function reconcileParallelMemberSlot(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  run: MemberRun,
  slot: SlotEntry,
  now: Date,
  result: BatchTickResult
): void {
  const state0 = deps.store.load();
  const read = readMemberDispatch(deps, batchId, run.issue, slot, now);
  if (read.kind === 'unreachable') return;
  const memberUnit = batchMemberUnit(batchId, run.issue);
  const release = (s: SchedState) => releaseBatchMemberSlot(s, batchId, run.issue, now);

  if (read.kind === 'complete') {
    // Its slot is about to be released and its tree rebased/force-pushed at
    // landing: an agent still running after `review done` would keep writing
    // into that tree with its pid no longer tracked anywhere (so neither a
    // dissolve nor `sched stop --batch` could stop it). Its work is done —
    // stop it first.
    // The member's tree may be rebased or removed immediately after its slot
    // is released. Keep this slot draining until the agent is really gone so
    // the #844 SIGKILL bound remains available to a SIGTERM-ignoring agent.
    if (
      stopAgentBeforeDeciding(
        deps,
        config,
        batchId,
        run.issue,
        slot,
        now,
        result,
        'member-complete'
      ) !== 'gone'
    )
      return;
    journalEvent(deps, 'external-advance', unit(batchId), {
      issue: run.issue,
      detail: 'member review done',
    });
    recordMemberRunLog(deps, dispatch, state0, batchId, run.index, run.issue, slot, now);
    const verdict = evaluateIncrementalGate(deps, batchId, run.worktree, run.issue, now);
    if (verdict.kind === 'failed') {
      evictParallelMember(
        deps,
        config,
        batchId,
        run,
        { reason: verdict.reason, detail: verdict.detail },
        now,
        result,
        release
      );
      return;
    }
    deps.store.withLock((s) => ({
      // #629: a verified member completion is proof dispatch is healthy.
      state: patchRun(
        resetDispatchApiErrorStreak(release(s)),
        batchId,
        run.issue,
        {
          status: 'verified',
          gate_inconclusive: verdict.kind === 'inconclusive' ? verdict.capability : null,
        },
        now
      ),
      result: undefined,
    }));
    result.completed.push(memberUnit);
    return;
  }

  // #822: re-prompt once, then evict — see the serial rail.
  const parallelBatch = findBatch(state0, batchId);
  if (
    parallelBatch &&
    wrongProcedureCounts(parallelBatch, run.issue, read) &&
    read.milestone !== null
  ) {
    const decision = decideWrongProcedure(
      deps,
      config,
      batchId,
      run.issue,
      read.milestone,
      slot,
      release,
      () => recordMemberRunLog(deps, dispatch, state0, batchId, run.index, run.issue, slot, now),
      now,
      result
    );
    if (typeof decision === 'object') {
      evictParallelMember(deps, config, batchId, run, decision, now, result, release);
    }
    return;
  }

  if (
    read.dead &&
    !read.blockedNow &&
    handleDeadDispatchApiError(
      deps,
      batchId,
      batchMemberLogPath(deps.store.runsDir, batchId, run.index, run.issue),
      slot.log_offset_at_spawn ?? 0,
      now,
      { releaseWith: release }
    )
  ) {
    // #629: not a member failure — the run stays `running` with no slot, and
    // `spawnParallelMembers` (pause-gated) respawns it in place.
    return;
  }
  if (read.blockedNow || read.dead) {
    const runLog = prepareMemberRunLog(
      deps,
      dispatch,
      state0,
      batchId,
      run.index,
      run.issue,
      slot,
      now
    );
    evictParallelMember(
      deps,
      config,
      batchId,
      run,
      memberFailureFor(read, runLog?.lastTool ?? null),
      now,
      result,
      release,
      () => runLog?.append()
    );
  }
}

/**
 * Land one verified parallel member onto the integration branch (#809): rebase
 * its commits onto the integration TIP in its own worktree (earlier members may
 * have landed since it was cut), refresh the pushed member branch, then
 * `merge --ff-only` + push in the batch worktree — the same linear,
 * `(#<issue>)`-trailed history serial landing produces, so `memberRanges`
 * attribution and per-member commits are unchanged.
 *
 * `conflict` — the member's diff does not apply on top of the members landed
 * before it (the rebase is aborted, leaving its pushed branch untouched); the
 * caller evicts it, batch-integrate's eviction verdict. `failed` — a mechanical
 * step failed after a clean rebase; the caller blocks the batch, like serial.
 */
function landParallelRun(
  deps: BatchDispatchDeps,
  batch: BatchEntry,
  run: MemberRun,
  now: Date
): { kind: 'landed' } | { kind: 'conflict'; detail: string } | { kind: 'failed'; reason: string } {
  const fail = (reason: string, detail: string): { kind: 'failed'; reason: string } => {
    journalEvent(deps, 'landing-failed', unit(batch.id), { issue: run.issue, reason, detail });
    return { kind: 'failed', reason };
  };
  if (batch.worktree === null || batch.branch === null) {
    return fail('no-integration-branch', 'batch has no integration worktree/branch');
  }
  // Defense in depth (CWE-88): persisted refs reach git argv below.
  if (!SAFE_REF_RE.test(run.branch) || !SAFE_REF_RE.test(batch.branch)) {
    return fail(
      'invalid-branch-name',
      `persisted member/integration branch failed SAFE_REF_RE: ${run.branch} → ${batch.branch}`
    );
  }
  // The rebase rewrites whatever is checked out in `run.worktree` — confirm
  // it is this member's own tree, present, on this member's branch first.
  if (!(deps.fsExists ?? ((p: string) => fs.existsSync(p)))(run.worktree)) {
    return fail('member-worktree-missing', `member worktree ${run.worktree} is gone from disk`);
  }
  if (!run.pool_claimed) {
    const root = deps.exec('git', ['rev-parse', '--show-toplevel'], deps.repoDir) ?? deps.repoDir;
    if (!isSafeBatchWorktree(deps, root, run.worktree)) {
      return fail(
        'unsafe-member-worktree',
        `member worktree ${run.worktree} is outside the repo's worktree roots`
      );
    }
  }
  // A rebase an engine crash left half-done would make the next one fail
  // ("rebase already in progress") and read as a conflict — clear it first
  // (a no-op failure when none is in progress).
  deps.exec('git', ['rebase', '--abort'], run.worktree);
  const head = deps.exec('git', ['symbolic-ref', '--short', 'HEAD'], run.worktree)?.trim();
  if (head !== run.branch) {
    return fail(
      'member-worktree-off-branch',
      `member worktree ${run.worktree} has ${head ?? 'no branch'} checked out, expected ${run.branch} — not rebasing someone else's checkout`
    );
  }
  // The force-push below must never overwrite work pushed to the member
  // branch that is not part of what was verified here. Read origin's tip NOW
  // (a bare `--force-with-lease` would trust `origin/<branch>`, which any fetch
  // in the shared repo refreshes) and require it to be an ancestor of the
  // verified local branch (the member may not have pushed its last commit);
  // the lease then pins exactly that tip.
  const verified = deps
    .exec('git', ['rev-parse', `refs/heads/${run.branch}`], run.worktree)
    ?.trim();
  const remoteLine = deps.exec(
    'git',
    ['ls-remote', 'origin', `refs/heads/${run.branch}`],
    run.worktree
  );
  if (!verified || !GIT_OID_RE.test(verified) || remoteLine === null) {
    return fail(
      'member-branch-unresolved',
      `could not resolve ${run.branch} locally and on origin before landing`
    );
  }
  const remoteTip = remoteLine.trim().split(/\s+/)[0] ?? '';
  if (
    remoteTip !== '' &&
    (!GIT_OID_RE.test(remoteTip) ||
      deps.exec('git', ['merge-base', '--is-ancestor', remoteTip, verified], run.worktree) === null)
  ) {
    return fail(
      'member-branch-diverged',
      `origin/${run.branch} (${remoteTip.slice(0, 12)}) holds commits the verified ${verified.slice(0, 12)} does not — something was pushed after verification; blocking rather than overwriting it`
    );
  }
  // `--autostash`: a stray uncommitted file in the member tree is not the
  // member's deliverable and must not read as a conflict.
  if (deps.exec('git', ['rebase', '--autostash', batch.branch], run.worktree) === null) {
    // Only a rebase stopped on unmerged paths is a CONFLICT (eviction); any
    // other failure is mechanical and blocks like the other landing steps.
    const unmerged = (
      deps.exec('git', ['diff', '--name-only', '--diff-filter=U'], run.worktree) ?? ''
    )
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    deps.exec('git', ['rebase', '--abort'], run.worktree);
    if (unmerged.length === 0) {
      return fail(
        'member-rebase-failed',
        `git rebase of ${run.branch} onto ${batch.branch} failed with no conflicting paths — blocking for an operator`
      );
    }
    const detail = `${run.branch} does not rebase cleanly onto ${batch.branch} — conflicting with members landed before it in: ${unmerged.slice(0, 10).join(', ')}; evicted with its pushed branch intact`;
    journalEvent(deps, 'landing-failed', unit(batch.id), {
      issue: run.issue,
      reason: 'landing-conflict',
      detail,
    });
    return { kind: 'conflict', detail };
  }
  if (
    deps.exec(
      'git',
      [
        'push',
        `--force-with-lease=refs/heads/${run.branch}:${remoteTip}`,
        'origin',
        '--',
        run.branch,
      ],
      run.worktree
    ) === null
  ) {
    return fail(
      'member-push-failed',
      `rebased ${run.branch} onto ${batch.branch} but could not push it (origin moved since ${remoteTip.slice(0, 12) || 'absent'}, or the push failed) — blocking so nothing pushed after verification is overwritten`
    );
  }
  const ff = fastForwardOntoIntegration(deps, {
    batchId: batch.id,
    issue: run.issue,
    memberBranch: run.branch,
    integrationBranch: batch.branch,
    worktree: batch.worktree,
    now,
    mergeFailedDetail: 'right after a clean rebase — blocking for an operator',
    landedDetail: `${run.branch} rebased onto and fast-forwarded into ${batch.branch} (member ${run.index}, parallel)`,
  });
  return ff.ok ? { kind: 'landed' } : { kind: 'failed', reason: ff.reason };
}

/**
 * #815: how many consecutive ticks a parallel member's landing may fail on a
 * PUSH (`member-push-failed` / `landing-push-failed`) before the batch blocks.
 * A network blip should not cost an operator round-trip; the landing is
 * idempotent (the rebase is a no-op once done, the lease pins the same tip,
 * `merge --ff-only` succeeds when already merged), so the next tick simply
 * runs it again.
 */
export const MAX_LAND_PUSH_RETRIES = 3;

/** Reasons that mean "the push failed", as opposed to a broken invariant that retrying cannot fix. */
const TRANSIENT_LAND_REASONS: ReadonlySet<string> = new Set([
  'member-push-failed',
  'landing-push-failed',
]);

/**
 * Consecutive push-failure ticks per parallel member, keyed by state dir +
 * batch + issue. In-memory on purpose: a restart merely grants a fresh budget
 * (still bounded), and it keeps the persisted schema untouched.
 */
const landPushRetries = new Map<string, number>();

function landRetryKey(deps: BatchDispatchDeps, batchId: string, issue: number): string {
  return `${deps.store.dir}\0${batchId}\0${issue}`;
}

/**
 * Whether a failed parallel landing should be retried next tick instead of
 * blocking the batch: only push failures, at most `MAX_LAND_PUSH_RETRIES`
 * times in a row. Journals `landing-retry` with the position in the budget.
 */
function deferTransientPushFailure(
  deps: BatchDispatchDeps,
  batchId: string,
  run: MemberRun,
  reason: string,
  now: Date
): boolean {
  if (!TRANSIENT_LAND_REASONS.has(reason)) return false;
  const key = landRetryKey(deps, batchId, run.issue);
  const attempt = (landPushRetries.get(key) ?? 0) + 1;
  if (attempt > MAX_LAND_PUSH_RETRIES) return false;
  landPushRetries.set(key, attempt);
  deps.journal.append(
    unitEvent('landing-retry', unit(batchId), {
      issue: run.issue,
      reason,
      detail: `${reason} for member ${run.index} (#${run.issue}) — retrying next tick (${attempt}/${MAX_LAND_PUSH_RETRIES}) before blocking`,
    }),
    now
  );
  return true;
}

/** The next thing the ordered landing walk can do (#809). */
type LandingStep = { kind: 'land'; run: MemberRun } | { kind: 'wait' } | { kind: 'done' };

/**
 * Walk members IN ORDER: skip every resolved one (landed, evicted, or no longer
 * in the batch); the first unresolved one is either landable (`verified`) or
 * something the walk must wait for (not yet spawned, or still running) — later
 * members never land ahead of it, so the integration branch always holds a
 * member-order prefix.
 */
function nextLandingStep(state: SchedState, batch: BatchEntry): LandingStep {
  for (const issue of batch.members) {
    const run = batch.member_runs.find((r) => r.issue === issue);
    if (run?.status === 'landed' || run?.status === 'evicted') continue;
    if (!memberStillInBatch(state, batch, issue)) continue;
    if (run === undefined || run.status === 'running') return { kind: 'wait' };
    return { kind: 'land', run };
  }
  return { kind: 'done' };
}

/**
 * Land every landable member in order, then — once every member is resolved —
 * either block on a gate-inconclusive member (serial parity: it landed, the
 * batch blocks for `sched resume --batch`) or move to `validating` and run the
 * aggregate suite once.
 */
function advanceParallelBatch(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  // Bounded: every iteration lands or evicts one member.
  for (;;) {
    const state = deps.store.load();
    const batch = findBatch(state, batchId);
    if (!batch || batch.status !== 'executing' || !isParallelBatch(batch)) return;
    const step = nextLandingStep(state, batch);
    if (step.kind === 'wait') return;
    if (step.kind === 'done') {
      finalizeParallelMembers(deps, config, dispatch, batchId, now, result);
      return;
    }
    const { run } = step;
    const landed = landParallelRun(deps, batch, run, now);
    if (landed.kind === 'conflict') {
      evictParallelMember(
        deps,
        config,
        batchId,
        run,
        { reason: 'landing-conflict', detail: landed.detail },
        now,
        result
      );
      continue;
    }
    if (landed.kind === 'failed') {
      if (deferTransientPushFailure(deps, batchId, run, landed.reason, now)) return;
      landPushRetries.delete(landRetryKey(deps, batchId, run.issue));
      stopRunningMembers(deps, batchId, now);
      blockBatchForOperator(deps, config, batchId, { reason: landed.reason }, now, result);
      return;
    }
    landPushRetries.delete(landRetryKey(deps, batchId, run.issue));
    // `git log` outside the lock (same invariant as `completeMemberGate`).
    const ranges = batchMemberRanges(deps, batch);
    deps.store.withLock((s) => {
      let n = patchBatch(s, batchId, { ranges }, now);
      n = advanceMemberToValidated(n, run.issue, now);
      n = patchRun(n, batchId, run.issue, { status: 'landed' }, now);
      return { state: n, result: undefined };
    });
    // A gate-inconclusive member keeps its tree for `sched resume --batch`'s
    // recheck; everyone else's is done serving.
    if (run.gate_inconclusive === null) {
      teardownRunTree(deps, batchId, run, true, now);
    }
  }
}

/** Every member is resolved — block on a gate-inconclusive one, or validate. */
function finalizeParallelMembers(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult
): void {
  const batch = findBatch(deps.store.load(), batchId);
  if (!batch) return;
  const blockedOn = batch.member_runs.find(
    (r) => r.status === 'landed' && r.gate_inconclusive !== null
  );
  if (blockedOn !== undefined) {
    // Point the serial "current member" fields at it: `sched resume --batch`
    // (`resumeBlockedGate`) rechecks `member_worktree` and completes/evicts
    // `members[executing_member - 1]`, then hands back via
    // `advanceMemberOrValidate` → `settleParallelResume`.
    deps.store.withLock((s) => ({
      state: patchBatch(
        s,
        batchId,
        {
          executing_member: blockedOn.index,
          member_branch: blockedOn.branch,
          member_worktree: blockedOn.worktree,
          member_pool_claimed: blockedOn.pool_claimed,
        },
        now
      ),
      result: undefined,
    }));
    blockBatchForOperator(
      deps,
      config,
      batchId,
      {
        reason: `gate-inconclusive:${blockedOn.gate_inconclusive}`,
        milestonePhase: 'batch-review',
      },
      now,
      result
    );
    return;
  }
  const claimed = deps.store.withLock((s) => {
    const b = findBatch(s, batchId);
    if (!b || b.status !== 'executing') return { state: s, result: false };
    return {
      state: transitionBatch(s, batchId, 'validating', { executing_member: b.members.length }, now),
      result: true,
    };
  });
  if (claimed) runValidate(deps, config, dispatch, batchId, now, result);
}

/**
 * `sched resume --batch` resolved the gate-inconclusive member of a parallel
 * batch (completed or evicted it through the serial rail): record that on its
 * run so the landing walk treats it as resolved, then continue the parallel
 * rail from where it blocked.
 */
function settleParallelResume(
  deps: BatchDispatchDeps,
  batchId: string,
  memberIssue: number,
  now: Date,
  serialTeardown: SerialTreeTeardown | null
): void {
  deps.store.withLock((s) => {
    const b = findBatch(s, batchId);
    if (!b) return { state: s, result: undefined };
    const evicted = b.evictions.some((e) => e.issue === memberIssue);
    return {
      state: patchRun(
        s,
        batchId,
        memberIssue,
        {
          gate_inconclusive: null,
          // The serial rail's `teardownMemberWorktree` tore its tree down —
          // recorded as torn down only when that verifiably landed (#855).
          // No serial tree at all leaves the run live for `teardownBatch`.
          ...(serialTeardown !== null ? teardownOutcomePatch(serialTeardown.cleared, now) : {}),
          ...(evicted ? { status: 'evicted' as const } : {}),
        },
        now
      ),
      result: undefined,
    };
  });
}

/**
 * One tick of a parallel batch in `executing`: reconcile every member slot,
 * land what can land in order, then fill free member concurrency (unless the
 * scheduler is paused — a spawn is a provider dispatch).
 */
function reconcileParallelBatch(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch,
  batchId: string,
  now: Date,
  result: BatchTickResult,
  paused: boolean
): void {
  const batch = findBatch(deps.store.load(), batchId);
  if (!batch) return;
  for (const { issue } of batch.member_runs) {
    // Fresh per member: an earlier member's eviction may have dissolved the
    // batch (killing and releasing every other member) in this same pass.
    const state = deps.store.load();
    const fresh = findBatch(state, batchId);
    if (!fresh || fresh.status !== 'executing') return;
    const run = fresh.member_runs.find((r) => r.issue === issue);
    if (run?.status !== 'running') continue;
    const slot = slotForBatchMember(state, batchId, issue);
    if (slot && (slot.status === 'running' || slot.status === 'assigned')) {
      reconcileParallelMemberSlot(deps, config, dispatch, batchId, run, slot, now, result);
    }
  }
  advanceParallelBatch(deps, config, dispatch, batchId, now, result);
  if (!paused) spawnParallelMembers(deps, config, dispatch, batchId, now, result);
}

/**
 * #809: stop and tear down every parallel member whose tree is not yet torn
 * down — a dissolve can land while other members are mid-run (their agents are
 * killed: their entries were just parked or requeued, so a live member agent
 * would be working a unit nothing tracks any more), `sched stop`/`abandon`
 * make a batch terminal without a teardown, and a crash between a run's
 * resolution and its teardown leaves `torn_down: false` behind. Teardown is
 * idempotent, so re-running it is always safe. `serial` is what
 * `teardownMemberWorktree` just did with the serial-field tree (a
 * gate-inconclusive member of a blocked parallel batch) — its outcome is
 * recorded on the matching run without a second attempt.
 *
 * #855: default to KEEPING. A kept batch's (`worktree_kept`, #768's
 * members-closed reconcile) trees may hold unpushed operator work: its live
 * agents are still stopped (non-destructive), but no tree is removed or
 * pool-returned and `torn_down` stays false, so `sched status`'s
 * `kept-worktree` warning names them. A run whose earlier teardown failed
 * (`teardown_failed_at`) is not re-attempted either.
 */
function teardownParallelRuns(
  deps: BatchDispatchDeps,
  batchId: string,
  serial: SerialTreeTeardown | null,
  now: Date
): void {
  const batch = findBatch(deps.store.load(), batchId);
  if (!batch) return;
  for (const run of batch.member_runs) {
    if (run.torn_down) continue;
    stopMemberAgent(deps, batchId, run.issue, now);
    if (batch.member_runs.some((other) => other !== run && other.issue === run.issue)) {
      if (!run.teardown_failed_at) {
        journalEvent(deps, 'teardown-failed', unit(batchId), {
          issue: run.issue,
          worktree: run.worktree,
          cleanup: 'failed-invalid-worktree',
          detail: 'duplicate member identity',
        });
        recordRunTeardown(deps, batchId, run, false, now);
      }
      continue;
    }
    if (run.teardown_failed_at !== null) continue;
    const landed = run.status === 'landed';
    const status = landed ? 'landed' : 'evicted';
    // Only when it changes: a kept batch's runs pass through here every tick.
    if (run.status !== status || run.gate_inconclusive !== null) {
      deps.store.withLock((s) => ({
        state: patchRun(s, batchId, run.issue, { status, gate_inconclusive: null }, now),
        result: undefined,
      }));
    }
    if (batch.worktree_kept) continue;
    if (serial !== null && run.worktree === serial.path) {
      recordRunTeardown(deps, batchId, run, serial.cleared, now);
    } else {
      teardownRunTree(deps, batchId, run, landed, now);
    }
  }
}

/** Kill a parallel member's live agent (pid-start checked) and release its slot. */
function stopMemberAgent(deps: BatchDispatchDeps, batchId: string, issue: number, now: Date): void {
  const slot = slotForBatchMember(deps.store.load(), batchId, issue);
  if (slot === undefined) return;
  killLiveAgent(deps, slot);
  deps.store.withLock((s) => ({
    state: releaseBatchMemberSlot(s, batchId, issue, now),
    result: undefined,
  }));
}

/**
 * Stop every running member of a parallel batch that is about to BLOCK (a
 * landing failure, a reconcile error): nothing reconciles a blocked batch's
 * member slots, so a still-running agent would hold capacity and keep working
 * a unit an operator is about to abandon/requeue. Trees are kept for the
 * operator; `teardownBatch` removes them when the batch ends.
 */
function stopRunningMembers(deps: BatchDispatchDeps, batchId: string, now: Date): void {
  const batch = findBatch(deps.store.load(), batchId);
  for (const run of batch?.member_runs ?? []) {
    if (run.status === 'running') stopMemberAgent(deps, batchId, run.issue, now);
  }
}

// --- Entry point ---

/**
 * One batch reconcile+refill pass. Called from `engine.ts`'s `tick()` after
 * the issue-level pass — this pass never claims a slot the issue pass already
 * gave to an issue (see the module doc: a batch's OWN claim never goes
 * through `computeAssignments`/`runnableUnits`). It is not, however, run on
 * leftovers: `dispatchAssignments` (#565) reserves capacity ahead of time for
 * any ready batch that outranks a competing issue in `runnableUnits`'
 * priority order, so a higher-priority batch is not starved by same-tick
 * issue dispatch — see that function's doc for the reservation mechanics.
 * Loads and saves state itself via `deps.store.withLock` — the caller holds
 * no lock across this call. `deps.exec` and `deps.runSuite` are mandatory;
 * `deps.runCapability` is independently optional (AC2's incremental gate is
 * itself a "when available" fast path).
 */
export function runBatchTick(
  deps: BatchDispatchDeps,
  config: SchedConfig,
  dispatch: ResolvedDispatch
): BatchTickResult {
  const result = emptyResult();
  const now = deps.now();

  // #707: each batch dispatches through ITS OWN recorded profile, not the
  // engine's default. Successful resolution is cached per tick (per
  // runBatchTick call); missing profiles are handled per batch. A profile that
  // no longer resolves (config edited
  // mid-run) never silently falls back — the silent fallback is precisely
  // the #680 incident shape (a run that looked like one agent family,
  // executed as another). The reaction depends on how far the batch got:
  // - pre-merge (`dissolving` is a legal edge): DISSOLVE with reason
  //   `dispatch-profile-missing:<name>` — loud, deterministic, one-shot, and
  //   the members requeue as full-cycle units on the config default, which is
  //   a coherent recovery rather than a mislabelled continuation (#810: in-flight
  //   members park on the default; validated members block the batch instead).
  // - post-merge (PR parked/merged — the product already shipped): dissolving
  //   would discard a landed PR's bookkeeping, so the remaining dispatch (the
  //   report agent) runs on the default and journals
  //   `dispatch-profile-missing` once while it holds the decision open — a
  //   bounded phase (deployed → reported), with the journal acting as the
  //   durable deduplication record across ticks and process restarts.
  const profileCache = new Map<string, ResolvedDispatch>();
  const missingProfileBatches = new Set<string>();
  // History is relevant only on the exceptional post-merge path. In
  // particular an idle worker must never materialize events.jsonl (#1288).
  let missingProfileNotices: Set<string> | undefined;
  const dispatchFor = (batch: BatchEntry): ResolvedDispatch | null => {
    if (batch.dispatch_profile === null) return dispatch;
    const cached = profileCache.get(batch.dispatch_profile);
    if (cached !== undefined) return cached;
    if (missingProfileBatches.has(batch.id)) return dispatch;
    try {
      const resolved = resolveProfiledDispatch(config, batch.dispatch_profile);
      profileCache.set(batch.dispatch_profile, resolved);
      return resolved;
    } catch (err) {
      if (!(err instanceof DispatchProfileError)) throw err;
      missingProfileBatches.add(batch.id);
      const current = deps.store.load();
      const fresh = findBatch(current, batch.id);
      const dissolvable =
        fresh !== undefined && allowedBatchTransitions(fresh.status).includes('dissolving');
      if (dissolvable) {
        // #809: a parallel batch holds one slot per running member too.
        for (const liveSlot of slotsForBatch(current, batch.id)) killLiveAgent(deps, liveSlot);
        const outcome = dissolveBatch(
          current,
          batch.id,
          {
            strategy: 'full',
            reason: `dispatch-profile-missing:${batch.dispatch_profile}`,
            // #810: the profile is what is broken — requeue on the default.
            carryDispatchProfile: false,
          },
          recoveryDeps(deps, config, fresh, now)
        );
        applyDissolveOutcome(deps, batch.id, outcome, now);
        result.failed.push(unit(batch.id));
        // Resolution failed: clean up any batch/member worktrees, then skip
        // this batch for the rest of the pass. No further arm can claim it.
        // Do not cache a missing profile: every batch must receive its own
        // dissolve/journal reaction rather than inheriting a cached default.
        return null;
      } else {
        const batchUnit = unit(batch.id);
        missingProfileNotices ??= journalSummary(
          deps.journal.filePath,
          () => new Set<string>(),
          (seen, e) => {
            if (e.event === 'dispatch-profile-missing' && e.unit) seen.add(e.unit);
          }
        )();
        if (!missingProfileNotices.has(batchUnit)) {
          journalEvent(deps, 'dispatch-profile-missing', batchUnit, {
            detail: `profile '${batch.dispatch_profile}' is no longer configured; the post-merge tail runs on the default dispatch`,
          });
          missingProfileNotices.add(batchUnit);
        }
        return dispatch;
      }
    }
  };

  const containFailure = (batchId: string, err: unknown): void => {
    const detail = `${(err as Error).name}: ${(err as Error).message}`;
    // #809: a blocked batch's member slots are never reconciled — stop the agents too.
    try {
      stopRunningMembers(deps, batchId, now);
    } catch {
      // best-effort: the block below must still land
    }
    // A corrupt unit must not turn into a project-wide scheduler outage.
    // Keep the failed batch inspectable, release its slot, and continue.
    deps.store.withLock((state) => {
      const fresh = findBatch(state, batchId);
      if (!fresh || TERMINAL_BATCH_STATUSES.has(fresh.status) || fresh.status === 'blocked') {
        return { state, result: undefined };
      }
      const blocked = transitionBatch(
        state,
        batchId,
        'blocked',
        { blocked_reason: 'reconcile-error', agent_exits: null },
        now
      );
      return { state: releaseAllBatchSlots(blocked, batchId, now), result: undefined };
    });
    journalEvent(deps, 'unit-failed', unit(batchId), { reason: 'reconcile-error', detail });
    result.failed.push(unit(batchId));
    result.reconciliation_errors.push(`${unit(batchId)}: ${detail}`);
  };

  // #565: when more ready batches exist than free capacity, claim them in
  // the same priority order `runnableUnits` would (desc priority → asc
  // readiness age → anchor) — this loop never goes through
  // `computeAssignments`/`runnableUnits` itself (see the module doc), so it
  // applies the shared comparator/rank helpers directly. The ORDER and
  // MEMBERSHIP of `readyOrder` are frozen from a snapshot taken once up
  // front — a batch that becomes `ready` mid-pass waits for the next tick;
  // only the per-batch `slotFor`/`status` re-check inside the loop reads
  // fresh state (one `store.load()` per iteration, in case an earlier claim
  // in this same pass changed things).
  // #629: dispatch-health pause (#505, and now the confirmed-api-error
  // streak) stops NEW per-issue assignments via `computeAssignments` — but
  // nothing in this function ever read `paused` before #629, so claiming a
  // `ready` batch here (a provider dispatch, `batch-setup`, the most literal
  // "new assignment" there is) or a respawn wedge in the second loop below
  // would keep happening every tick regardless, making the pause cosmetic
  // for the exact incident (a batch tail respawning against a spend wall)
  // that motivated it. Read once — every use below in this same tick must
  // agree, and re-reading per iteration only risks a pause landing mid-loop
  // and gating some batches but not others in one pass.
  const paused = deps.store.load().paused;
  const readyOrder = paused
    ? []
    : [...deps.store.load().batches]
        .filter((b) => b.status === 'ready')
        .sort((a, b) => compareByPriority(batchRank(a), batchRank(b)))
        .map((b) => b.id);
  for (const batchId of readyOrder) {
    if (deps.stopRequested?.()) break; // #1301: no new claim once stopping
    const state = deps.store.load();
    const batch = findBatch(state, batchId);
    if (batch && batch.status === 'ready' && slotFor(state, batchId) === undefined) {
      try {
        // #707: batch-setup dispatches through the batch's own profile too — it
        // is the batch's first agent, not an engine-internal step.
        const batchDispatch = dispatchFor(batch);
        if (batchDispatch !== null) {
          claimAndSetup(deps, config, batchDispatch, batchId, now, result);
        }
      } catch (err) {
        containFailure(batchId, err);
      }
    }
  }

  for (const batch of deps.store.load().batches) {
    const slot = slotFor(deps.store.load(), batch.id);
    // #809: a terminal batch may also leak parallel member slots.
    const heldSlots = slotsForBatch(deps.store.load(), batch.id);
    // #609: a TERMINAL batch (`done`/`dissolved`) still holding a slot matches
    // none of the status arms below and would fall through their `continue`,
    // so nothing ever looks at that slot again — not even the orphaned-pid
    // rail that would otherwise notice its dead process. It leaked for the
    // life of the state file, with no CLI lever to recover it.
    //
    // This arm is the safety net, deliberately independent of the fix in
    // `abandonBatch` that stops one from being created: it also REPAIRS state
    // files that already carry a leaked slot, which is the only way an
    // operator gets those three hours of held capacity back.
    if (TERMINAL_BATCH_STATUSES.has(batch.status)) {
      // #809: `sched stop`/`abandon` end a batch without a teardown — give
      // back every member tree (and stop any agent still running in one).
      // #855: except a KEPT batch's trees (`worktree_kept`, the members-closed
      // reconcile's decision — the same one `worktree`/`member_worktree`
      // get) and a run whose teardown already failed: `teardownParallelRuns`
      // leaves both on disk with `torn_down: false`, and marks a run torn
      // down only after a teardown that verifiably landed. Such a batch
      // re-enters here every tick by design — cheap (a state read per run),
      // and it stops any agent that is somehow still running in a kept tree.
      if (batch.member_runs.some((r) => !r.torn_down)) {
        try {
          teardownParallelRuns(deps, batch.id, null, now);
        } catch (err) {
          journalEvent(deps, 'teardown-failed', unit(batch.id), {
            detail: `member teardown: ${(err as Error).message}`,
          });
        }
      }
      if (heldSlots.length > 0) {
        deps.store.withLock((s) => ({
          state: releaseAllBatchSlots(s, batch.id, now),
          result: undefined,
        }));
        for (const held of heldSlots) {
          journalEvent(deps, 'slot-released', unit(batch.id), {
            slot: held.id,
            detail: `terminal batch (${batch.status}) held slot ${held.id}${held.unit === unit(batch.id) ? '' : ` (${held.unit})`}`,
          });
        }
      }
      continue;
    }
    // #1301: no further batch arm once stopping — the next engine resumes here.
    if (deps.stopRequested?.()) break;
    try {
      // #707: resolve this batch's profile once per pass — or dissolve/fall
      // back loudly when it no longer resolves (see `dispatchFor` above).
      // Terminal batches are skipped before this call so a removed profile does
      // not generate a missing-profile event on every later tick.
      const batchDispatch = dispatchFor(batch);
      if (batchDispatch === null) continue;
      // #809: a parallel batch's members hold their OWN slots — its whole
      // `executing` phase is one arm.
      if (batch.status === 'executing' && isParallelBatch(batch)) {
        reconcileParallelBatch(deps, config, batchDispatch, batch.id, now, result, paused);
        continue;
      }
      if (
        batch.status === 'executing' &&
        !isParallelBatch(batch) &&
        slot?.status === 'assigned' &&
        slot.pid === null
      ) {
        recoverAssignedMemberSlot(deps, config, batchDispatch, batch.id, slot, now, result);
        continue;
      }
      if (slot && (slot.status === 'running' || slot.status === 'assigned')) {
        if (batch.status === 'executing') {
          reconcileMemberSlot(deps, config, batchDispatch, batch.id, slot, now, result);
        } else if (batch.status === 'fixing') {
          reconcileFixSlot(deps, config, batch.id, slot, now, result);
        } else if (batch.status === 'reviewing' || batch.status === 'shipping') {
          reconcileTailSlot(deps, config, batch.id, slot, now, result);
        } else if (batch.status === 'deployed') {
          reconcileReportSlot(deps, config, batch.id, slot, now, result);
        }
        continue;
      }
      if (slot) continue; // live but neither running/assigned (e.g. mid-verify) — next tick
      if (batch.status === 'validating') {
        // A local suite run, not a provider dispatch — unaffected by `paused`.
        runValidate(deps, config, batchDispatch, batch.id, now, result);
        continue;
      }
      // #629: every branch below spawns a provider agent — hold the wedge
      // until `sched resume` (see the top of this function for why `paused`
      // is read once, up front, rather than per iteration).
      if (paused) continue;
      if (batch.status === 'deployed') {
        spawnReportAgent(deps, config, batchDispatch, batch.id, now, result);
      } else if (batch.status === 'executing') {
        // A prior spawn threw, or `claimAndSpawn` found zero free capacity —
        // either way the batch is stuck mid-member with no slot and nothing
        // else will ever retry it (Conformance review AC5 caveat; Supportability
        // review #12). Retrying every tick is cheap-by-contract (#677 review):
        // `spawnMemberContinuation` runs the free-capacity and member-identity
        // pre-checks BEFORE any pool/git work, so a full scheduler (or stale
        // member context) exits here without exec'ing, and `claimAndSpawn`
        // remains the authoritative capacity gate.
        spawnMemberContinuation(deps, config, batchDispatch, batch.id, now, result);
      } else if (batch.status === 'reviewing' || batch.status === 'shipping') {
        // Same wedge, for a dead-or-never-claimed tail agent.
        spawnTailAgent(deps, config, batchDispatch, batch.id, now, result);
      } else if (batch.status === 'fixing') {
        // `beginFixAttempt` already recorded this member's ONE attempt as
        // `dispatched` before `claimAndSpawn` could find capacity — retrying the
        // exact same dispatch isn't reconstructible from persisted state (only
        // the outcome is persisted, not the command/prompt), so resolve it
        // `red` (conservatively: the member loses its one attempt and evicts on
        // the next validate pass, which is safe — never a permanent wedge).
        const state = deps.store.load();
        const b = findBatch(state, batch.id);
        const offenderRecord = b
          ? [...b.fix_attempts].reverse().find((a) => a.outcome === 'dispatched')
          : undefined;
        if (b && offenderRecord) {
          const rDeps = recoveryDeps(deps, config, b, now);
          const { state: resolved } = resolveFixAttempt(
            state,
            batch.id,
            offenderRecord.issue,
            'red',
            rDeps,
            fixAttemptCommits(deps, b, offenderRecord)
          );
          deps.store.withLock((s) => ({
            state: applyBatchAndIssues(s, resolved, batch.id, []),
            result: undefined,
          }));
        }
      }
    } catch (err) {
      containFailure(batch.id, err);
    }
  }

  reconcilePrWatch(deps, config, now, result);
  const anchorCtx = anchorTickContext(deps);
  reconcileStaleBlockedBatches(deps, now, result, anchorCtx);
  reconcileAnchorClosure(deps, now, anchorCtx);
  reconcileKeptWorktrees(deps, now);
  return result;
}
