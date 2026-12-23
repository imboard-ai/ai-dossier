/**
 * The scheduler engine (#464): dispatch, completion verification, and the
 * stall/escalation ladder (RFC-0001 §C.1) — the deterministic organs that
 * replace fleet-cycle's LLM supervision. Since #468 it also owns the
 * detached-ship tail: the PR watcher, script-based teardown, and the
 * cheap-tier report dispatch.
 *
 * One `tick()` is a full reconcile+refill cycle:
 *
 * 1. **Poll** ground truth for every live unit and every parked PR OUTSIDE
 *    the state lock (gh/git subprocesses are slow; the lock must never wait
 *    on a network call). Parked PRs poll on their own cadence
 *    (`pr_poll_interval_ms`, persisted `last_pr_poll_at`) — every 2–3 min.
 *    Hard-block labels (#544) are re-read in the same outside-the-lock phase,
 *    every tick that has work and at most every 10 min on a tick that does
 *    not (persisted `last_label_poll_at`).
 * 2. **Apply** under `SchedStore.withLock`:
 *    - `assigned` slots (crash between assign and spawn) are spawned/re-attached
 *    - `running` slots: dead pid → exit rail; ground truth says complete →
 *      external advance (kill the leftover agent, complete); new milestone or
 *      pushed commit → progress; no progress for the in-flight phase's
 *      stall timeout (`stall_timeout_ms`, or a per-phase override —
 *      `implement` defaults to 90 min, #495) → retry at the same tier
 *      (cap 2, then failed)
 *    - `exited`/`verifying` slots: the agent exited — completion is verified
 *      against ground truth, never assumed (AC2); an exit whose milestone is
 *      the ship phase's `awaiting-merge` (with `pr=`) is a VERIFIED park:
 *      entry → parked, slot released (a parked unit holds no slot — AC5); an
 *      unverified exit within `SUSPECT_DISPATCH_WINDOW_MS` of the slot's last
 *      progress is also `suspect-dispatch` (#505) — a quota/auth wall kills
 *      every unit near-instantly with zero progress, indistinguishable from a
 *      genuine crash except by this timing; `DISPATCH_UNHEALTHY_THRESHOLD`
 *      consecutive suspects from DIFFERENT units pauses new assignments
 *      (`dispatch-unhealthy`, cleared only by an operator's `sched resume`)
 *      without touching the per-unit ladder or any already-live slot
 *    - `parked` entries: the watcher applies the PR truth — merge accepted
 *      only when state MERGED AND mergedAt non-null AND the issue is closed
 *      (AC1) → shipped (gating on MERGE, never the park — AC4);
 *      CONFLICTING / closed-unmerged / auto-merge-blocked → failed + transitive
 *      dependents blocked (AC3)
 *    - failures block their TRANSITIVE dependents (AC4)
 *    - report agents are dispatched for merged units whose teardown is
 *      already recorded (before queue refill — cheap reports don't queue
 *      behind long runs)
 *    - **Refill** in the SAME lock pass: `computeAssignments` fills every
 *      freed slot — a runnable unit never waits while a slot is idle (AC5)
 * 3. **Teardown** (outside the lock — pool/git subprocesses are slow): for
 *    every freshly-merged unit, recover the setup milestone's worktree info
 *    and run pool return / worktree remove, VERIFIED before claimed
 *    (`cleanup=failed-<step>` on mismatch, AC2). Results land in a second
 *    short lock pass together with the report dispatch.
 * 4. **Batch pass** (#523, only when `batchExec`/`runBatchSuite` are both
 *    configured): `batch-dispatch.ts`'s `runBatchTick` — a self-contained
 *    reconcile+refill for every `batch:<id>` unit, run after steps 1-3. Step
 *    2's refill already reserved capacity for any ready batch that outranks
 *    a competing issue in `runnableUnits`' priority order (#565) — this pass
 *    never takes a slot an issue actually won.
 *

 * Everything that touches the world (processes, GitHub, git) is injected;
 * the state machine is pure. This file dispatches `issue:<n>` units only —
 * since #523, `tick()` also runs a second pass (`batch-dispatch.ts`'s
 * `runBatchTick`) that drives every `batch:<id>` unit (member-cycle members in
 * their own worktrees (#677) — serially, or in parallel in their own
 * `batch:<id>#<issue>` slots (#809) — the aggregate suite, the tail
 * agent, the PR watch, the report
 * agent), merging its result into this tick's `TickResult`. That pass runs
 * only when `EngineDeps.batchExec`/`runBatchSuite` are both supplied — an
 * engine missing either never dispatches a `ready` batch (it stays queued).
 */

import * as path from 'node:path';
import {
  type AnnouncedWaitEvidence,
  type DispatchApiError,
  parseAnnouncedWait,
  parseDispatchApiError,
  parseLastToolUse,
} from '@ai-dossier/core';
import type { BatchDispatchDeps, BatchTickResult } from './batch-dispatch';
import { runBatchTick } from './batch-dispatch';
import {
  buildPrompt,
  buildReportPrompt,
  dispatchLogPath,
  escalateTier,
  fileSizeOrZero,
  journalCmdModelFields,
  killSlotAgent,
  priorWorkBranch,
  priorWorkInstruction,
  type ResolvedDispatch,
  reportTierFor,
  resolveDispatch,
  resolveProfiledDispatch,
  resolveTierSpawn,
  type SpawnDeps,
  STOP_POLL_MAX_MS,
  STOP_POLL_MIN_MS,
  stallTimeoutForSlot,
  type TierSpawn,
} from './dispatch';
import {
  dispatchApiErrorDetail,
  dispatchApiErrorFields,
  recordDispatchApiError,
  resetDispatchApiErrorStreak,
} from './dispatch-health';
import { worktreesDirFor } from './dossier-root';
import type { RunFenceBinder, RunFenceReleaser, RunFencer } from './fence';
import { takeoverLabelFor } from './fence';
import {
  BASE_WAIT_EXPIRED_REASON,
  BASE_WAIT_REASON,
  type BaseWaitCheck,
  type GroundTruth,
  type GroundTruthMilestone,
  isBaseWaitMilestone,
  isParkedMilestone,
  isVerifiedComplete,
  type PrTruth,
  prOfMilestone,
} from './groundtruth';
import { inFlightDir, waitingOnLiveGate } from './in-flight';
import { issueOfUnit, type Journal, unitEvent } from './journal';
import {
  DECISION_PENDING_LABEL,
  labelBlockReason,
  labelOfBlockReason,
  pickHardBlockLabel,
} from './labels';
import {
  advanceNoMergeMechanism,
  type MergeMechanism,
  NO_MERGE_MECHANISM_REASON,
  parkedWithoutMerger,
} from './merge-mechanism';
import type { SchedStore } from './persist';
import {
  firstOccurrence,
  type PreservedWork,
  preservedWorkInstruction,
  preserveWork,
  pruneRescueRefs,
  skippedSummary,
  takeoverWorktreeRefusal,
} from './preserve';
import type { ExecFn } from './project';
import { DISPATCHABLE_ISSUE_STATUSES, runnableUnits } from './readiness';
import type { MemberResumeSeeder } from './resume-seed';
import {
  buildSchedRunLogEntry,
  type FenceAbortEvidence,
  finalizeRunLogEntry,
  hasTokenUsage,
  parseFenceAbort,
  readDispatchLog,
  usageParserFor,
} from './run-log';
import { assignToIdleSlot, computeAssignments, freeCapacity, setPaused } from './scheduler';
import { latestWork } from './stall-progress';
import {
  advanceStreak,
  CLEARED_ENTRY_DEDUP_MARKERS,
  findBatch,
  findEntry,
  isReportSlot,
  patchEntry,
  patchSlot,
  transitionIssue,
  transitionSlot,
} from './state';
import { runTeardown, type TeardownResult } from './teardown';
import {
  BASE_WAIT_CHECK_INTERVAL_MS,
  BASE_WAIT_GIVE_UP_MS,
  BASE_WAIT_TELL_MS,
  DISPATCH_UNHEALTHY_THRESHOLD,
  ESCALATION_CAP,
  JOURNAL_DEDUP_REANNOUNCE_TICKS,
  type JournalEventName,
  type ModelTier,
  type QueueEntry,
  type SchedConfig,
  type SchedState,
  type SlotEntry,
  type SlotReleaseReason,
  type SlotStatus,
  SUSPECT_DISPATCH_WINDOW_MS,
  TERMINAL_ISSUE_STATUSES,
} from './types';

export interface EngineDeps {
  /**
   * #1301: the engine was asked to stop while this tick runs (the off-thread
   * tick's view of the main thread's stop flag). A stopping tick still
   * reconciles what it already owns, but starts no NEW work: no issue or
   * report-agent dispatch, no batch pass (claims, warm-ups, verification
   * gates). Absent → never stopping (the inline tick, tests).
   */
  stopRequested?: () => boolean;
  store: SchedStore;
  journal: Journal;
  groundTruth: GroundTruth;
  spawnDeps: SpawnDeps;
  now: () => Date;
  /** Repo working directory — cwd for teardown subprocesses (#468). */
  repoDir: string;
  /** Exec for teardown scripts (#468); injectable so tests never touch git/npx. */
  teardownExec: ExecFn;
  /**
   * Exec for `preserveWork` (#945) — git commit-tree + push from a dead
   * agent's worktree. Takeover preservation is ON only when this is supplied
   * (the CLI wires a bounded-timeout one); without it a takeover respawns
   * exactly as before. It runs OUTSIDE the state lock: see `rescueBeforeTakeover`.
   */
  rescueExec?: ExecFn;
  /**
   * Writes the takeover record before a redispatch respawns (#504). Optional: an
   * engine constructed without one redispatches exactly as it did before fencing
   * existed, journaling `fence-failed` so the gap is visible rather than silent.
   */
  fencer?: RunFencer;
  /**
   * Binds a just-written fence to the takeover's spawned process (#683 AC2) — pid +
   * `/proc` start-time, so every later reader of the trail can tell a live owner from a
   * ghost whose release was missed. Optional like `fencer`: an engine without one
   * leaves its fences unbound, which reads fail-closed (an unbound fence still fences),
   * and journals `fence-bind-failed` so the gap is visible.
   */
  fenceBinder?: RunFenceBinder;
  /**
   * Releases a run's fences when the engine detects the owning dispatch's exit
   * (#683 AC1) — the `exit-detected` hook. Optional like `fencer`: an engine without
   * one never releases, and successors then rely on the bind-based stale-on-read
   * backstop; failures journal `fence-release-failed`.
   */
  fenceReleaser?: RunFenceReleaser;
  /**
   * Seeds a requeued batch member's full-cycle RESUME trail (#840) — a `setup
   * done` milestone on its recorded member branch, posted before its first
   * dispatch so the run's gate resumes at plan on that branch. Optional like
   * `fencer`: an engine without one falls back to the #810 prompt
   * instruction alone; a failed seed journals `resume-seed-failed`.
   */
  resumeSeeder?: MemberResumeSeeder;
  /**
   * Home directory `runs.jsonl` telemetry (#524) is written under —
   * `<homeDir>/.dossier/runs.jsonl`, the same file `cli`'s `ai-dossier run`
   * writes to. Optional and defaults to `os.homedir()` (via
   * `appendSchedRunLog`'s own default) when absent — override ONLY for
   * tests, so they never touch the real machine's `~/.dossier`.
   */
  homeDir?: string;
  /**
   * Exec for batch git/milestone-CLI operations (#523) — worktree claim, member
   * commit-range recording, milestone posting, PR watch. Optional, and required
   * TOGETHER with `runBatchSuite`: the batch pass (`runBatchTick`) runs only
   * when BOTH are supplied — an engine missing either never dispatches a
   * `ready` batch at all (it stays queued, visible in `sched status`), rather
   * than half-driving a batch it could not validate.
   */
  batchExec?: BatchDispatchDeps['exec'];
  /**
   * Exec for batch-setup's cold-path warm-up install/build (#561), on its own
   * (longer) budget than `batchExec` — falls back to `batchExec` when not
   * supplied. Optional independently of `batchExec`/`runBatchSuite`.
   */
  batchWarmExec?: BatchDispatchDeps['warmExec'];
  /** #768: the verified `owner/name` of this project's issues — see `BatchDispatchDeps.anchorRepo`. */
  anchorRepo?: string;
  /**
   * Runs the aggregate suite inside a batch worktree (#523) — the deterministic
   * gate between `executing` and `reviewing`. Optional; see `batchExec`'s doc
   * for the paired-requirement contract.
   */
  runBatchSuite?: BatchDispatchDeps['runSuite'];
  /**
   * Runs one `ai-dossier cap run <id>` in a batch worktree for the per-member
   * incremental gate (#523 AC2). Fully optional — independently of
   * `batchExec`/`runBatchSuite` — since it is itself a "when available" fast
   * path: without it the gate is simply skipped, exactly as if the repo had no
   * `.dossier/automation/` manifest.
   */
  runBatchCapability?: BatchDispatchDeps['runCapability'];
}

/** What one tick did — surfaced by `sched start`. */
export interface TickResult {
  /** Units spawned this tick (first dispatch or redispatch). */
  spawned: string[];
  /** Units completed by external ground truth while their agent was still alive. */
  externalAdvances: string[];
  /** Units verified complete after an observed exit. */
  completed: string[];
  /** Units whose agent exited having parked its PR (#468) — now watcher-owned. */
  parked: string[];
  /** Parked units whose merge was accepted this tick (#468). */
  mergeAccepted: string[];
  /** `failed reason=auto-merge-blocked` units reconciled to `shipped` this tick after a later merge (#501). */
  staleReconciled: string[];
  /** Dependents released from `blocked reason=dep-failed:<n>` this tick because `<n>` reconciled to `shipped` (#501). */
  dependentsUnblocked: string[];
  /** Report agents dispatched for merged units this tick (#468). */
  reportDispatched: string[];
  /** Merged units whose report could not dispatch — waiting for a free slot (#468). */
  reportWaiting: number;
  /** Units whose teardown was verified this tick (#468). */
  teardownDone: string[];
  /** Units whose teardown failed a step this tick (#468) — degradation, not unit failure. */
  teardownFailed: string[];
  /** Units redispatched after recovery, including same-tier retries. */
  redispatched: string[];
  /**
   * Units that hit a failure rail. Full-cycle units end `failed`; MERGED
   * units also land here on merged-aware REPORT failures
   * (`report-escalation-cap` / report spawn-error), where the unit actually
   * completes (`done`, reason recorded) — the report failed, not the work.
   */
  failed: string[];
  /** Issues blocked transitively by a failure. */
  blocked: number[];
  /** Units returned to `queued` this tick because their hard-block label was removed (#544). */
  labelCleared: string[];
  /**
   * Units moved to `blocked` this tick by a hard-block label the engine
   * re-read (#544) — a dispatchable entry that gained one mid-wave, or a
   * blocked entry whose label changed under it.
   */
  labelBlocked: string[];
  /**
   * Units whose hard-block label read was UNREACHABLE this tick (#544). Not
   * cosmetic: an unverified dispatchable unit is deferred rather than
   * dispatched, so without this an operator sees a tick that did nothing and
   * no reason for it.
   */
  labelCheckFailed: string[];
}

function emptyResult(): TickResult {
  return {
    spawned: [],
    externalAdvances: [],
    completed: [],
    parked: [],
    mergeAccepted: [],
    staleReconciled: [],
    dependentsUnblocked: [],
    reportDispatched: [],
    reportWaiting: 0,
    teardownDone: [],
    teardownFailed: [],
    redispatched: [],
    failed: [],
    blocked: [],
    labelCleared: [],
    labelBlocked: [],
    labelCheckFailed: [],
  };
}

/** Ground-truth snapshot for one unit, gathered outside the lock. */
interface UnitTruth {
  rejectedRun?: string;
  /** False when the milestone poll FAILED (unreachable) — decisions that need truth pause (decision 2, option A). */
  reachable: boolean;
  milestone: GroundTruthMilestone | null;
  closed: boolean;
  head: string | null;
  /**
   * The unit's effective working branch — the slot's own when it captured one
   * from a milestone, else the branch recovered from the issue's setup
   * milestone while the slot's is still unknown (#684). Null when neither
   * source answered, which is also "no head was polled this tick".
   */
  branch: string | null;
}

/** Parked-PR truths gathered outside the lock (#468). */
interface PrPoll {
  /** Whether a poll actually ran this tick (cadence due AND parked entries exist). */
  ran: boolean;
  /** PR truth per parked issue; `undefined` value = poll FAILED (unreachable). */
  truths: Map<number, PrTruth | undefined>;
  /** Issue-closed signal per parked issue (the merge-acceptance gate, AC1). */
  closed: Map<number, boolean>;
}

/**
 * Hard-block label truths gathered outside the lock (#544) — what
 * `reconcileLabelBlocks` decides on.
 */
interface LabelPoll {
  /** Whether a label read actually ran this tick (watch set non-empty AND not throttled). */
  ran: boolean;
  /**
   * Per watched issue: the label names it currently carries (`[]` = verifiably
   * none), or `undefined` when the read FAILED (unreachable). The `[]`/
   * `undefined` split is the whole safety property — `[]` can unblock a unit,
   * `undefined` must decide nothing.
   *
   * The raw names are carried rather than a pre-picked hard-block label
   * because the two questions the reconcile asks are different: "does this
   * entry's OWN block label still exist on the issue?" (any label name —
   * `enqueue`'s `blocked_label` accepts more than the four) versus "has a
   * dispatchable entry gained one of the four?".
   */
  labels: Map<number, string[] | undefined>;
}

interface TickCtx {
  deps: EngineDeps;
  config: SchedConfig;
  dispatch: ResolvedDispatch;
  result: TickResult;
  /**
   * The repo's merge mechanism (#887), fetched ONCE per tick before the state lock — a
   * cache miss runs `gh api`, which must never happen under `store.withLock`.
   */
  mechanism: MergeMechanism | undefined;
  /**
   * #945: takeover rescues computed OUTSIDE the lock (`rescueBeforeTakeover`),
   * keyed by unit; `null` = nothing to preserve. Undefined when preservation is
   * off. A takeover whose unit is not here yet (it entered recovery during this
   * very pass) is held until the next tick — never rescued under the lock.
   */
  rescued?: Map<string, PreservedWork | null>;
}

function journal(
  ctx: TickCtx,
  event: JournalEventName,
  unit: string,
  extra: Record<string, unknown> = {}
): void {
  ctx.deps.journal.append(unitEvent(event, unit, extra), ctx.deps.now());
}

function slotOf(state: SchedState, unit: string): SlotEntry | undefined {
  return state.slots.find((s) => s.unit === unit);
}

/**
 * Milliseconds since a slot's last known progress, for both the stall timer
 * (AC4) and the suspect-dispatch check (#505) — a single fallback
 * convention for the whole file: a null `last_progress_at` reads as
 * maximally stale (epoch 0), never as "just now", so an unreachable-in-
 * practice null (see `spawnAndRecord`/`assignToIdleSlot`, which always
 * stamp it) degrades toward "recover/not-suspect" rather than silently
 * forcing the opposite verdict.
 */
function msSinceLastProgress(slot: SlotEntry, now: Date): number {
  return now.getTime() - (slot.last_progress_at ? Date.parse(slot.last_progress_at) : 0);
}

/**
 * Walk a slot to `idle` one declared edge per iteration; `step` picks the
 * next status. Returns the released slot id — non-null only when the walk
 * actually emptied a held slot, never for a slot that was already idle or
 * held no unit. Journals nothing itself (#525): each caller journals its own
 * cause event first, then `slot-released`, so the trail reads cause-then-
 * release rather than the reverse.
 *
 * Bounded at 8 iterations — mirroring `batch-dispatch.ts`'s `releaseSlot` —
 * though the longest real walk (`running` → `exited` → `verifying` →
 * `complete` → `idle`, or `recovering` → `failed` → `idle`) is 4 hops. A
 * non-converging `step` leaves the slot on whatever status it last reached
 * rather than spinning forever inside the state lock; `releasedSlotId` stays
 * null in that case, so no `slot-released` is journaled for a release that
 * did not actually happen.
 */
function walkSlotToIdle(
  state: SchedState,
  unit: string,
  now: Date,
  step: (status: SlotStatus) => SlotStatus
): { state: SchedState; releasedSlotId: number | null } {
  let next = state;
  let slot = slotOf(next, unit);
  if (!slot || slot.status === 'idle') return { state: next, releasedSlotId: null };
  const slotId = slot.id;
  // Look the slot back up by id, not by `unit`, on every iteration: the
  // `idle` transition clears `unit` (CLEARED_SLOT_FIELDS), so `slotOf(next,
  // unit)` can no longer find it the instant it actually empties.
  for (let i = 0; i < 8 && slot && slot.status !== 'idle'; i++) {
    next = transitionSlot(next, slot.id, step(slot.status), {}, now);
    slot = next.slots.find((s) => s.id === slotId);
  }
  return { state: next, releasedSlotId: slot?.status === 'idle' ? slotId : null };
}

/**
 * Journal `slot-released` (#525) when `walkSlotToIdle` actually freed a
 * slot. Callers invoke this AFTER journaling their own cause event, so the
 * trail reads cause-then-release, never the reverse.
 */
function journalSlotReleased(
  ctx: TickCtx,
  unit: string,
  releasedSlotId: number | null,
  reason: SlotReleaseReason
): void {
  if (releasedSlotId !== null) {
    journal(ctx, 'slot-released', unit, { slot: releasedSlotId, reason });
  }
}

/** Kill the agent holding `unit`'s slot, if it is alive. */
function killUnitAgent(ctx: TickCtx, state: SchedState, unit: string): void {
  const slot = slotOf(state, unit);
  if (slot) killSlotAgent(ctx.deps.spawnDeps, slot);
}

// --- Poll (outside the lock) ---

/**
 * #1418: the engine posts a release fence when an agent exits. If it could not decide that exit
 * in the same tick, the fence is now the latest milestone and hides the base wait behind it;
 * the unit would then spend a retry on a run that had stopped correctly.
 */
function behindReleaseFence(
  deps: EngineDeps,
  slot: SlotEntry,
  issue: number,
  latest: GroundTruthMilestone | null | undefined
): GroundTruthMilestone | null | undefined {
  if (latest?.status !== 'superseded' || latest.keys.released !== 'true') return latest;
  if (slot.spawned_at === null) return latest;
  const own = deps.groundTruth.milestonesSince?.(issue, slot.spawned_at);
  const last = own?.filter((m) => m.status !== 'superseded').pop();
  return last && isBaseWaitMilestone(last, slot.spawned_at) ? last : latest;
}

function pollUnits(deps: EngineDeps, state: SchedState): Map<string, UnitTruth> {
  const out = new Map<string, UnitTruth>();
  for (const slot of state.slots) {
    if (slot.unit === null) continue;
    if (slot.status === 'recovering') {
      // #776: the recovery rail respawns without re-reading ground truth, so
      // a unit whose issue was closed (shipped elsewhere, or abandoned) while
      // its slot sat in `recovering` was re-dispatched on the next tick. One
      // `issueClosed` read per recovering cycle slot closes that gap; report
      // slots are excluded (their issue is closed AT MERGE, by design), and
      // an already-flagged entry needs no further reads (the flag is sticky).
      const issue = issueOfUnit(slot.unit);
      if (issue === null || out.has(slot.unit) || isReportSlot(slot)) continue;
      if ((findEntry(state, issue)?.stale_closed_at ?? null) !== null) continue;
      out.set(slot.unit, {
        reachable: true,
        milestone: null,
        closed: deps.groundTruth.issueClosed(issue),
        head: null,
        branch: slot.branch,
      });
      continue;
    }
    if (slot.status === 'assigned') {
      // #778: a crash-left `assigned` slot is spawned fresh by
      // `reconcileAssigned` — the same "resume after days" shape as
      // `recovering`. A live pid is re-attached, never re-spawned, so it needs
      // no read; report slots close their issue at merge, by design.
      const issue = issueOfUnit(slot.unit);
      if (issue === null || out.has(slot.unit) || isReportSlot(slot)) continue;
      if (slot.pid !== null && deps.spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined)) {
        continue;
      }
      if ((findEntry(state, issue)?.stale_closed_at ?? null) !== null) continue;
      out.set(slot.unit, {
        reachable: true,
        milestone: null,
        closed: deps.groundTruth.issueClosed(issue),
        head: null,
        branch: slot.branch,
      });
      continue;
    }
    if (slot.status !== 'running' && slot.status !== 'verifying' && slot.status !== 'exited') {
      continue;
    }
    const issue = issueOfUnit(slot.unit);
    if (issue === null || out.has(slot.unit)) continue;
    const milestone = behindReleaseFence(
      deps,
      slot,
      issue,
      deps.groundTruth.latestMilestone(issue)
    );
    // #684: a slot whose branch no milestone ever named — every redispatch,
    // since `CLEARED_SLOT_FIELDS` nulls `branch` on release and only the
    // setup milestone carries `branch=`, which is never the LATEST milestone
    // again — recovers the branch from the issue's setup milestone here, so
    // the pushed-commit stall signal has a ref to watch. Consulted only while
    // the slot's own is unknown (one successful read persists it below), and
    // only for running slots — exited/verifying slots never consume a head.
    const branch =
      slot.branch ??
      (slot.status === 'running' ? (deps.groundTruth.setupInfo(issue)?.branch ?? null) : null);
    out.set(slot.unit, {
      reachable: milestone !== undefined,
      milestone: milestone ?? null,
      closed: deps.groundTruth.issueClosed(issue),
      head: branch !== null ? deps.groundTruth.branchHead(branch) : null,
      branch,
    });
  }
  return out;
}

/**
 * The `QueueEntry.reason` written when the watcher sees the `auto-merge-blocked`
 * label (#468 AC3) — historically the ONLY reason #501's stale-failure
 * reconcile was eligible for, until #686 widened the gate to any stale
 * verdict (ground truth beats the ledger). Still written in `reconcileParked`
 * and matched in `groundtruth.ts`'s `parsePrViewJson`; conceptually distinct
 * from (but happens to share the string with) the GitHub label name.
 */
const AUTO_MERGE_BLOCKED_REASON = 'auto-merge-blocked';

/**
 * #501: how long after a unit fails `auto-merge-blocked` its PR stays
 * watched for a late operator re-queue + merge. `failed` entries are never
 * pruned from `state.entries`, and each watched entry costs its own
 * `gh pr view` + `gh issue view` per poll — past this window an abandoned
 * entry is left as a plain terminal failure rather than polled forever.
 */
const STALE_RECONCILE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * #501: a `failed` entry a later merge can still reconcile — the single
 * definition shared by the poll set (`pollParkedPrs`) and the reconcile set
 * (`reconcileStaleFailedParks`, including its mid-loop re-check). Duplicating
 * this predicate is exactly how a poll set and a reconcile set can silently
 * drift out of sync.
 *
 * #686: the reason gate is GONE — the reconciler's principle is *ground truth
 * beats the ledger* for ANY stale verdict, not just `auto-merge-blocked`
 * (a `pr-conflicting` failure whose PR later merges is exactly as stale).
 * What still bounds eligibility: the entry carries a PR to check, and the
 * failure is inside `STALE_RECONCILE_WINDOW_MS` so an abandoned entry is not
 * polled forever.
 */
function isStaleFailedPark(e: QueueEntry, nowMs: number): e is QueueEntry & { pr: number } {
  return (
    e.status === 'failed' &&
    e.pr !== null &&
    nowMs - Date.parse(e.updated_at) < STALE_RECONCILE_WINDOW_MS
  );
}

/**
 * RFC-0001 §E.4 / #468 AC1's merged half: MERGED with a real merge
 * timestamp. The issue-closed half is checked separately by callers that
 * need to distinguish "merged, not yet closed" (journaled as
 * `pr-watch-waiting`) from "not merged at all".
 */
function isPrMerged(truth: PrTruth): truth is PrTruth & { mergedAt: string } {
  return truth.state === 'MERGED' && truth.mergedAt !== null;
}

/**
 * Poll parked PRs on their own cadence (#468 AC1 — every 2–3 min, persisted
 * `last_pr_poll_at` so a restart honors it). Runs only when parked entries
 * exist AND the interval elapsed; every subprocess stays outside the lock.
 * The issue-closed signal rides along — it is the second half of the
 * merge-acceptance gate and must not be re-queried under the lock.
 *
 * #501: also polls `failed reason=auto-merge-blocked` entries — a unit an
 * operator may have manually re-queued and merged after the engine already
 * marked it terminal. Piggybacking this poll (rather than a second cadence)
 * means `reconcileStaleFailedParks` needs no separate scheduling — it still
 * costs the usual `gh pr view`/`gh issue view` pair per watched entry.
 */
function pollParkedPrs(deps: EngineDeps, state: SchedState, dispatch: ResolvedDispatch): PrPoll {
  const nowMs = deps.now().getTime();
  const watchable = state.entries.filter(
    (e): e is QueueEntry & { pr: number } =>
      (e.status === 'parked' && e.pr !== null) || isStaleFailedPark(e, nowMs)
  );
  if (watchable.length === 0) return { ran: false, truths: new Map(), closed: new Map() };

  const last = state.last_pr_poll_at !== null ? Date.parse(state.last_pr_poll_at) : 0;
  if (Number.isFinite(last) && nowMs - last < dispatch.prPollIntervalMs) {
    return { ran: false, truths: new Map(), closed: new Map() };
  }

  const truths = new Map<number, PrTruth | undefined>();
  const closed = new Map<number, boolean>();
  for (const entry of watchable) {
    truths.set(entry.issue, deps.groundTruth.prState(entry.pr));
    closed.set(entry.issue, deps.groundTruth.issueClosed(entry.issue));
  }
  return { ran: true, truths, closed };
}

/** Whether a parked entry is waiting for its base branch, not for its own merge (#1418). */
function isBaseWaiting(e: QueueEntry): e is QueueEntry & { base_wait_checked_at: string } {
  return e.status === 'parked' && (e.base_wait_checked_at ?? null) !== null;
}

interface BaseWaitPoll {
  issue: number;
  check: BaseWaitCheck | undefined;
  /** The wait is past the engine's own limit, and whether the issue was told. */
  overdue: false | 'told' | 'not-told';
}

/**
 * Ask whether ONE unit waiting for its base branch can resume (#1418), outside the lock: the
 * one checked longest ago, once its interval has passed. A check makes dozens of GitHub reads,
 * so there is one per tick, and the interval grows once more than three units wait.
 */
function pollBaseWait(deps: EngineDeps, state: SchedState): BaseWaitPoll | null {
  // A check may take longer than a stopping engine has left (#1301); the next one asks.
  if (!deps.groundTruth.baseWait || deps.stopRequested?.()) return null;
  const waiting = state.entries
    .filter(isBaseWaiting)
    .sort((a, b) => Date.parse(a.base_wait_checked_at) - Date.parse(b.base_wait_checked_at));
  const interval = BASE_WAIT_CHECK_INTERVAL_MS * Math.ceil(waiting.length / 3);
  const [entry] = waiting;
  if (!entry || deps.now().getTime() - Date.parse(entry.base_wait_checked_at) < interval) {
    return null;
  }
  const { issue } = entry;
  const check = deps.groundTruth.baseWait(issue);
  // `updated_at` is when the unit parked: re-checking and the PR watch do not touch it.
  const waited = deps.now().getTime() - Date.parse(entry.updated_at);
  const decided =
    check !== undefined && ['ready', 'expired', 'merged', 'closed'].includes(check.verdict);
  if (decided || waited <= BASE_WAIT_GIVE_UP_MS) return { issue, check, overdue: false };
  const hours = Math.floor(waited / 3_600_000);
  const told = deps.groundTruth.handToPerson?.(
    issue,
    `**The scheduler stopped waiting for this run's base branch.** PR #${entry.pr} was blocked by a failure on its base (\`${entry.reason}\`), and after ${hours} hours the scheduler's check has still not decided that the run can resume (last answer: ${check?.verdict ?? 'none, the check itself failed'}). Its dependents are now blocked.\n\nTo continue: see whether the base branch is fixed, remove the \`${DECISION_PENDING_LABEL}\` label, and run the issue again. It resumes at ship.`
  );
  return { issue, check, overdue: told ? 'told' : 'not-told' };
}

/**
 * Re-read hard-block labels outside the lock (#544), mirroring
 * `pollParkedPrs`' shape (cadence check, `ran: false` early return, every
 * subprocess outside the lock).
 *
 * The watch set is deliberately two-sided, because the bug is two-sided:
 *
 * - Entries `blocked` with a `label:<name>` reason — #507's enqueue screen
 *   ran ONCE, in the CLI, so without this read a decision resolved by a human
 *   never reaches the queue and `sched status` keeps printing a stale reason.
 * - The runnable ISSUE units a dispatch could actually place this tick, which
 *   is where AC2's "a fresh human hand-off is never dispatched over" bites.
 *
 * The second half is capped at `max_slots` — the hard ceiling on how many
 * units `computeAssignments` can place in one tick — so the per-tick `gh`
 * cost is bounded by the SLOT count, not by the backlog. Capping is only safe
 * because `dispatchAssignments` refuses to place an issue this poll did not
 * confirm clean: without that gate, blocking the first candidate would slide
 * an unread one into range. `state.paused` short-circuits the half entirely —
 * a paused fleet dispatches nothing, so reading its backlog every tick would
 * burn quota to learn nothing (and dispatch-health pauses fire precisely when
 * `gh` is already walled).
 */
function pollLabels(
  deps: EngineDeps,
  state: SchedState,
  config: SchedConfig,
  dispatch: ResolvedDispatch
): LabelPoll {
  const watched = new Set<number>();
  for (const entry of state.entries) {
    if (entry.status === 'blocked' && labelOfBlockReason(entry.reason) !== null) {
      watched.add(entry.issue);
    }
  }
  const held = new Set(state.slots.map((slot) => slot.unit).filter((u): u is string => u !== null));
  const dispatchable = state.paused
    ? []
    : runnableUnits(state)
        .filter((unit): unit is { kind: 'issue'; issue: number } => unit.kind === 'issue')
        .filter((unit) => !held.has(`issue:${unit.issue}`))
        .slice(0, config.max_slots);
  for (const unit of dispatchable) watched.add(unit.issue);
  if (watched.size === 0) return { ran: false, labels: new Map() };

  // "Nothing else to do" (AC3) = no live slot to reconcile AND nothing to
  // dispatch. A fleet in that shape is waiting on a human, so a re-read every
  // `label_poll_interval_ms` (10 min default) is responsive enough; anything
  // busier re-reads every tick.
  const nowMs = deps.now().getTime();
  const idle = !state.slots.some((slot) => slot.status !== 'idle') && dispatchable.length === 0;
  if (idle) {
    const last = state.last_label_poll_at !== null ? Date.parse(state.last_label_poll_at) : 0;
    if (Number.isFinite(last) && nowMs - last < dispatch.labelPollIntervalMs) {
      return { ran: false, labels: new Map() };
    }
  }

  const labels = new Map<number, string[] | undefined>();
  for (const issue of watched) labels.set(issue, deps.groundTruth.issueLabels(issue));
  return { ran: true, labels };
}

/**
 * #778: one `issueClosed` read per issue unit the dispatch pass could place
 * this tick (the first `max_slots` runnable, unheld, unflagged issue units —
 * the same ceiling as `pollLabels`) plus orphaned `dispatched` entries that
 * `requeueOrphanedDispatches` is about to put back in that queue. A paused
 * fleet dispatches nothing, so it reads nothing. `issueClosed` is false when
 * gh is unreachable: an unreadable issue is never treated as closed.
 */
function pollClosed(
  deps: EngineDeps,
  state: SchedState,
  config: SchedConfig
): Map<number, boolean> {
  const out = new Map<number, boolean>();
  if (state.paused) return out;
  const held = new Set(state.slots.map((slot) => slot.unit).filter((u): u is string => u !== null));
  const unflagged = (issue: number) => findEntry(state, issue)?.stale_closed_at === null;
  const candidates: number[] = state.entries
    .filter((e) => e.status === 'dispatched' && !held.has(`issue:${e.issue}`))
    .map((e) => e.issue);
  for (const unit of runnableUnits(state)) {
    if (unit.kind === 'issue' && !held.has(`issue:${unit.issue}`)) candidates.push(unit.issue);
  }
  for (const issue of candidates) {
    if (out.size >= config.max_slots) break;
    if (out.has(issue) || !unflagged(issue)) continue;
    out.set(issue, deps.groundTruth.issueClosed(issue));
  }
  return out;
}

/**
 * Issues this tick's read CONFIRMED carry no hard-block label (#544) — the
 * only issues `dispatchAssignments` may place. A failed read is absent here,
 * as is an issue that was never watched: both mean "not confirmed", and
 * confirmation is the gate.
 */
function labelVerified(poll: LabelPoll): Set<number> {
  const verified = new Set<number>();
  for (const [issue, labels] of poll.labels) {
    if (labels !== undefined && pickHardBlockLabel(labels) === null) verified.add(issue);
  }
  return verified;
}

/**
 * Apply this tick's label read (#544) — the reconcile half of the fix, run
 * immediately before `dispatchAssignments` so both directions land in the
 * SAME tick they were observed in:
 *
 * - blocked by a label that is now gone from the issue → `queued`, `reason`
 *   cleared, `label-cleared` journaled; normal dependency gating takes over
 *   from there, and a free slot picks it up later this same tick. The test is
 *   the entry's OWN label name against the fetched list, not
 *   `pickHardBlockLabel`: `enqueue` accepts any GitHub label name as
 *   `blocked_label`, so a list-based test would report "label cleared" — an
 *   affirmative "a human resolved this" signal — for a block whose label is
 *   still sitting on the issue, merely outside the four.
 * - blocked by a label that CHANGED (`decision-pending` → `epic`) → reason
 *   refreshed in place, old value preserved as `previous_reason`. `sched
 *   status` printing a reason that no longer matches the issue is the same
 *   defect as never unblocking at all.
 * - dispatchable and now carrying a hard-block label → `blocked`, so the
 *   dispatch pass below can no longer see it (`runnableUnits` gates on
 *   `DISPATCHABLE_ISSUE_STATUSES`, which excludes `blocked`).
 * - unreachable read → `label-check-failed` and NOTHING else. An unreachable
 *   poll can never be evidence that a hand-off was resolved. It is surfaced in
 *   `TickResult.labelCheckFailed` rather than left journal-only, because the
 *   failure is silent in the other direction too: an unread dispatchable entry
 *   is simply not verified, so it defers instead of dispatching, and an
 *   operator watching `sched start` needs to see why nothing moved.
 */
function reconcileLabelBlocks(ctx: TickCtx, state: SchedState, poll: LabelPoll): SchedState {
  if (!poll.ran) return state;
  const now = ctx.deps.now();
  // Only stamp the cadence when something was actually LEARNED. Stamping on a
  // total failure would make `sched status` report "labels last checked 30s
  // ago" during a gh outage — asserting the very thing the timestamp exists to
  // distinguish — and would burn a full throttle window on an idle fleet.
  const learned = [...poll.labels.values()].some((labels) => labels !== undefined);
  let next: SchedState = learned ? { ...state, last_label_poll_at: now.toISOString() } : state;

  /** Block `issue` on `label`, journaling and recording it exactly once. */
  const blockOn = (
    from: SchedState,
    issue: number,
    unit: string,
    label: string,
    previous: string | null
  ): SchedState => {
    const reason = labelBlockReason(label);
    journal(ctx, 'label-blocked', unit, {
      reason,
      ...(previous !== null ? { previous_reason: labelBlockReason(previous) } : {}),
    });
    ctx.result.labelBlocked.push(unit);
    return transitionIssue(from, issue, 'blocked', { reason }, now);
  };

  for (const [issue, labels] of poll.labels) {
    const entry = findEntry(next, issue);
    if (entry === undefined) continue; // left the queue between the poll and the lock
    const unit = `issue:${issue}`;

    if (labels === undefined) {
      journal(ctx, 'label-check-failed', unit, { reason: 'unreachable' });
      ctx.result.labelCheckFailed.push(unit);
      continue;
    }

    const blockedBy = entry.status === 'blocked' ? labelOfBlockReason(entry.reason) : null;
    if (blockedBy !== null) {
      // Two questions, deliberately separate. "Is this entry's OWN block label
      // still on the issue?" is answered against the fetched names, because
      // `enqueue` accepts any GitHub label name as `blocked_label` — a
      // policy-list test would report "label cleared" (an affirmative "a human
      // resolved this") for a block whose label is still sitting on the issue,
      // merely outside the four. "Is the issue blocked AT ALL?" is the policy
      // question, and it is what decides whether clearing is safe: dropping the
      // block because `decision-pending` went away, while `epic` remains, would
      // dispatch over the second hand-off.
      const ownStillPresent = labels.some((name) => name.toLowerCase() === blockedBy.toLowerCase());
      const current = pickHardBlockLabel(labels);
      if (!ownStillPresent && current === null) {
        // #633: an unblocked entry is a fresh attempt too — see
        // `requeueOrphanedDispatches`.
        next = transitionIssue(
          next,
          issue,
          'queued',
          { reason: null, ...CLEARED_ENTRY_DEDUP_MARKERS },
          now
        );
        journal(ctx, 'label-cleared', unit, { reason: labelBlockReason(blockedBy) });
        ctx.result.labelCleared.push(unit);
      } else if (current !== null && current !== blockedBy) {
        // Still blocked, but by a different label than the reason records —
        // relabelled, or a higher-priority label added. A `sched status`
        // reason that no longer matches the issue is the same defect as never
        // unblocking at all.
        next = blockOn(next, issue, unit, current, blockedBy);
      }
      continue;
    }

    // Not label-blocked today. Only a dispatchable entry can be blocked from
    // here: a `dispatched`/`parked`/`shipped` unit is already past the point
    // where a hand-off label could stop it, and blocking it mid-flight would
    // abandon a live agent's work. Defence in depth rather than a hot path —
    // the watch set holds only label-blocked and runnable entries — but the
    // poll runs outside the lock, so any of them can have moved on by now.
    const gained = pickHardBlockLabel(labels);
    if (gained !== null && DISPATCHABLE_ISSUE_STATUSES.has(entry.status)) {
      next = blockOn(next, issue, unit, gained, null);
    }
  }

  return next;
}

// --- Spawn / fail / complete / park ---

/**
 * The shared spawn-and-record tail of every agent dispatch (#464 full-cycle,
 * #468 report): log file, try-spawn (a throw fails the unit through the
 * declared failure rail — visible in `sched status`, never a tick abort),
 * pid/phase/progress patch, the `assigned|recovering → running` transition,
 * and the `spawned` journal event. `spawnUnit`/`spawnReportAgent` differ only
 * in tier, prompt, phase, and failure opts.
 */
function spawnAndRecord(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  slot: SlotEntry,
  opts: {
    tier: ModelTier;
    spawn: TierSpawn;
    prompt: string;
    phase: string;
    failOpts?: { merged?: boolean };
    journalExtra?: Record<string, unknown>;
  }
): SchedState {
  const logFile = dispatchLogPath(ctx.deps.store.runsDir, unit);
  // #524: the log is per-unit and opened in append mode (createSpawnDeps), so
  // a redispatch's output lands after any prior dispatch's in the SAME file.
  // Captured BEFORE spawning — the size at this instant is exactly where
  // THIS dispatch's own output will start.
  let logOffset = 0;

  let pid: number;
  try {
    logOffset = ctx.deps.spawnDeps.prepareLog?.(logFile) ?? fileSizeOrZero(logFile);
    pid = ctx.deps.spawnDeps.spawn(opts.spawn.cmd, opts.prompt, logFile);
  } catch (err) {
    return failUnit(ctx, state, unit, `spawn-error: ${(err as Error).message}`, opts.failOpts);
  }

  const now = ctx.deps.now();
  const pidStart = ctx.deps.spawnDeps.processStart(pid);
  // #683 AC2: the takeover owns a fence from the moment it was fenced in — bind the
  // fence to this process so later reads can verify the owner is real. Runs BEFORE the
  // patch/transition below (which don't touch run_id/fence_phase), against the
  // PRE-spawn slot snapshot that already carries this dispatch's fence coordinates.
  bindFenceToSpawn(ctx, unit, issueOfUnit(unit) ?? 0, slot, pid, pidStart);
  const patch = {
    pid,
    pid_start: pidStart,
    phase: opts.phase,
    last_progress_at: now.toISOString(),
    // #524: distinct from last_progress_at, which later progress signals
    // overwrite — this is the one field that answers "when did THIS dispatch
    // start", the anchor `runs.jsonl`'s duration_ms is measured from.
    spawned_at: now.toISOString(),
    log_offset_at_spawn: logOffset,
    work_counts: undefined,
    stall_pending: undefined,
  };
  const next =
    slot.status === 'assigned' || slot.status === 'recovering'
      ? transitionSlot(state, slot.id, 'running', patch, now)
      : patchSlot(state, slot.id, patch, now);

  journal(ctx, 'spawned', unit, {
    pid,
    tier: opts.tier,
    slot: slot.id,
    ...journalCmdModelFields(opts.spawn),
    log: logFile,
    // #524: which byte of the append-mode per-unit log this dispatch starts
    // at — without it, mapping a log slice to this dispatch needs state.json,
    // and `CLEARED_SLOT_FIELDS` nulls the field when the slot is released.
    log_offset: logOffset,
    ...(opts.journalExtra ?? {}),
  });
  ctx.result.spawned.push(unit);
  return next;
}

/** Spawn (or respawn) the agent for `unit` and move its slot to `running`. */
function spawnUnit(ctx: TickCtx, state: SchedState, unit: string): SchedState {
  const issue = issueOfUnit(unit);
  if (issue === null) return state;
  const entry = findEntry(state, issue);
  const slot = slotOf(state, unit);
  if (
    !entry ||
    !slot ||
    slot.status === 'idle' ||
    slot.status === 'complete' ||
    slot.status === 'failed'
  ) {
    return state;
  }
  // Report slots (crash recovery, ladder redispatch) respawn as report agents
  // — keyed off `role`, not `phase` (#500: `phase` can drift back to the
  // issue's pre-report milestone while the slot is still a report agent).
  if (isReportSlot(slot)) {
    return spawnReportAgent(ctx, state, unit);
  }

  let dispatch: ResolvedDispatch;
  try {
    dispatch = resolveProfiledDispatch(ctx.config, entry.dispatch_profile);
  } catch (err) {
    return failUnit(ctx, state, unit, `dispatch-profile-error: ${(err as Error).message}`);
  }

  // #840: a requeued parked member's FIRST dispatch seeds its resume trail
  // on its member branch — the engine, not prompt text, decides the base.
  const seeded = slot.gen === 0 ? seedResumeTrail(ctx, state, issue) : { state, run: null };
  const seededState = seeded.state;
  const evidence = findEntry(seededState, issue)?.failure_evidence ?? null;
  // #945: a takeover (gen > 0) lands on whatever the dead run left in its
  // worktree — preserve it first and tell the respawn to resume from it.
  let preserved: PreservedWork | null = null;
  if (slot.gen > 0 && ctx.rescued !== undefined) {
    if (!ctx.rescued.has(unit)) {
      // Held: the rescue (git + gh) runs outside the lock before the NEXT tick's
      // respawn. The slot stays `recovering`; `reconcileRecovering` retries it.
      return state;
    }
    preserved = ctx.rescued.get(unit) ?? null;
  }

  return spawnAndRecord(ctx, seededState, unit, slot, {
    tier: entry.tier,
    spawn: resolveTierSpawn(dispatch, entry.tier, issue),
    // The slot's generation reaches the agent here (#504): a takeover is told which
    // generation it owns, so its own `runstate post --gen` is accepted while the run it
    // replaced is refused. A first dispatch is generation 0 and reads as it always did.
    // The tier's own resolved prompt (#527) — falls back to the global
    // dispatch.prompt when the tier has no override.
    prompt:
      withPriorWork(
        buildPrompt(
          dispatch.tiers[entry.tier].prompt,
          issue,
          slot.gen,
          // #683 AC6: the takeover is told its slot identity alongside the generation —
          // the same label the fence announced and the bind names (one spelling,
          // `takeoverLabelFor`). Descriptive only: ownership is decided by run id +
          // generation, never by matching this label (AC7).
          slot.gen > 0
            ? takeoverLabelFor(slot.id, slot.fence_attempt ?? recoveryAttempts(slot))
            : undefined,
          // #887: the repo's detected merge mechanism decides detached vs attached ship.
          ctx.mechanism
        ),
        // #810: a requeued parked batch member continues from its member branch —
        // on the FIRST generation only: a takeover resumes its own run's pushed
        // branch (the takeover instruction), which may already carry newer work.
        slot.gen === 0 ? priorWorkInstruction(issue, evidence, evidence?.resume_run ?? null) : null
      ) + (preserved === null ? '' : `\n\n${preservedWorkInstruction(preserved)}`),
    phase: 'gate',
    ...(slot.gen > 0 ? { journalExtra: { detail: `takeover gen=${slot.gen}` } } : {}),
  });
}

/**
 * #945: preserve what a superseded run left in its worktree before its takeover
 * is spawned — for every slot ALREADY awaiting a takeover respawn, computed
 * OUTSIDE the state lock (`gh` issue read, `git worktree list`, the rescue
 * script and its push are all subprocesses). The worktree comes from the run's
 * setup milestone (an issue COMMENT), so it is acted on only when it passes
 * `takeoverWorktreeRefusal` (registered worktree of THIS repo, under the
 * sanctioned roots, not the main checkout, not held by a batch or another live issue). Journals
 * `work-preserved` / `work-preserve-failed`; a refusal is journaled once per
 * (unit, reason) and yields `null`. Nothing here ever blocks the respawn.
 */
function rescueBeforeTakeover(
  deps: EngineDeps,
  state: SchedState
): Map<string, PreservedWork | null> | undefined {
  const exec = deps.rescueExec;
  // A paused scheduler dispatches nothing: no gh/git calls for slots that cannot respawn.
  if (exec === undefined) return undefined;
  // Held slots: nothing to rescue for now — and nothing may respawn without a rescue either.
  if (state.paused) return new Map();
  const rescued = new Map<string, PreservedWork | null>();
  for (const slot of state.slots) {
    if (slot.unit === null || slot.gen <= 0) continue;
    const awaiting =
      slot.status === 'recovering' || (slot.status === 'assigned' && slot.pid === null);
    const issue = slot.unit.startsWith('issue:') ? Number(slot.unit.slice('issue:'.length)) : NaN;
    if (!awaiting || !Number.isInteger(issue)) continue;
    rescued.set(slot.unit, preserveForTakeover(deps, exec, state, slot.unit, issue));
  }
  return rescued;
}

const RESCUE_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const lastRescuePrune = new WeakMap<object, number>();

/**
 * #945: rescue refs are disposable (14-day TTL) — prune once a day, OUTSIDE the state
 * lock (it talks to origin), not only at `sched start`. The first tick only sets the
 * baseline: the CLI already pruned at start. Never throws.
 */
function pruneRescueRefsDaily(deps: EngineDeps): void {
  const exec = deps.rescueExec;
  if (exec === undefined) return;
  const now = deps.now();
  const last = lastRescuePrune.get(deps.journal);
  if (last === undefined) {
    lastRescuePrune.set(deps.journal, now.getTime());
    return;
  }
  if (now.getTime() - last < RESCUE_PRUNE_INTERVAL_MS) return;
  lastRescuePrune.set(deps.journal, now.getTime());
  try {
    const pruned = pruneRescueRefs(exec, deps.repoDir, now);
    if (pruned.length > 0) {
      deps.journal.append(
        {
          event: 'rescue-pruned',
          detail: `pruned ${pruned.length} expired rescue ref(s): ${pruned.join(', ')}`,
        },
        now
      );
    }
  } catch {
    // housekeeping only
  }
}

function preserveForTakeover(
  deps: EngineDeps,
  exec: ExecFn,
  state: SchedState,
  unit: string,
  issue: number
): PreservedWork | null {
  let info: ReturnType<EngineDeps['groundTruth']['setupInfo']>;
  try {
    info = deps.groundTruth.setupInfo(issue);
  } catch {
    return null;
  }
  if (info === null || info === undefined) return null;
  const refusal = takeoverWorktreeRefusal(exec, {
    repoDir: deps.repoDir,
    worktree: info.worktree,
    state,
    unit,
    truth: deps.groundTruth,
    reload: () => deps.store.load(),
    ...(info.branch ? { branch: info.branch } : {}),
  });
  if (refusal !== null) {
    if (firstOccurrence(deps.journal, `${unit}|${refusal}`)) {
      deps.journal.append(
        unitEvent('work-preserve-failed', unit, {
          worktree: info.worktree,
          detail: `takeover rescue skipped: ${refusal} — the worktree is not touched`,
        }),
        deps.now()
      );
    }
    return null;
  }
  const outcome = preserveWork(exec, { worktree: info.worktree, unit, now: deps.now() });
  if (outcome.kind === 'preserved') {
    const w = outcome.work;
    if (!w.reused) {
      const skipped = skippedSummary(w.skipped);
      deps.journal.append(
        unitEvent('work-preserved', unit, {
          branch: w.ref,
          worktree: info.worktree,
          detail: `${w.dirty_files} uncommitted file(s) + ${w.unpushed_commits} unpushed commit(s) on head ${w.head} preserved as ${w.sha} at ${w.ref} (${w.pushed ? 'pushed' : w.local_only ? 'local only — includes untracked files, never pushed' : 'NOT pushed — local ref only'})${skipped ? `; ${skipped}` : ''}; the takeover is told to resume from it`,
        }),
        deps.now()
      );
    }
    return w;
  }
  if (outcome.kind === 'failed' && firstOccurrence(deps.journal, `${unit}|${outcome.reason}`)) {
    deps.journal.append(
      unitEvent('work-preserve-failed', unit, {
        worktree: info.worktree,
        detail: `${outcome.reason} — ${outcome.probe.dirty_files} uncommitted file(s), ${outcome.probe.unpushed_commits} unpushed commit(s) left in place in the worktree`,
      }),
      deps.now()
    );
  }
  return null;
}

/**
 * #840: seed the full-cycle RESUME trail of a requeued parked member before
 * its first dispatch (see `resume-seed.ts`): a `setup done` milestone naming
 * its recorded member branch and its batch's base, so the dispatched gate
 * resumes at plan ON that branch. Runs once per requeue — the seeded run is
 * stamped on `failure_evidence.resume_run`, and an entry carrying one is
 * never seeded again (a respawn resumes its own, possibly later, progress).
 * A missing seeder, batch or base is not an error: the dispatch goes out with
 * the #810 prompt instruction alone. Runs under the tick's lock, like the
 * fencer's write on the redispatch rail.
 */
function seedResumeTrail(
  ctx: TickCtx,
  state: SchedState,
  issue: number
): { state: SchedState; run: string | null } {
  const entry = findEntry(state, issue);
  const evidence = entry?.failure_evidence ?? null;
  const branch = priorWorkBranch(evidence);
  if (
    evidence === null ||
    branch === null ||
    evidence.resume_run !== undefined ||
    ctx.deps.resumeSeeder === undefined
  ) {
    return { state, run: null };
  }
  const unit = `issue:${issue}`;
  const baseBranch = findBatch(state, evidence.batch)?.base_branch ?? null;
  if (baseBranch === null) {
    journal(ctx, 'resume-seed-failed', unit, {
      detail: `batch ${evidence.batch} is not in state — no base branch to resume ${branch} against; prompt fallback only`,
    });
    return { state, run: null };
  }
  const outcome = ctx.deps.resumeSeeder(issue, {
    branch,
    baseBranch,
    batch: evidence.batch,
    // #890: the same project-root resolution batch worktrees use, so a nested
    // layout (`.dossier/` above the checkout) lands slot + batch trees in one root.
    worktree: path.join(worktreesDirFor(ctx.deps.repoDir), branch.replaceAll('/', '-')),
    revertedCommits: evidence.reverted_commits,
  });
  if (!outcome.ok) {
    journal(ctx, 'resume-seed-failed', unit, {
      detail: `${outcome.reason} — prompt fallback only`,
    });
    return { state, run: null };
  }
  journal(ctx, 'resume-seeded', unit, {
    detail: `run=${outcome.run} branch=${branch} base=${baseBranch}`,
  });
  return {
    state: patchEntry(
      state,
      issue,
      { failure_evidence: { ...evidence, resume_run: outcome.run } },
      ctx.deps.now()
    ),
    run: outcome.run,
  };
}

/** Append the #810 prior-work instruction to a cycle prompt, when there is one. */
function withPriorWork(prompt: string, instruction: string | null): string {
  return instruction === null ? prompt : `${prompt}\n\n${instruction}`;
}

/**
 * Spawn the report agent for a merged unit (#468 AC2 — "a cheap-tier report
 * agent is dispatched", never a full-cycle tail run). The tier climbs the
 * ladder from mechanical across redispatches (`reportTierFor`).
 */
function spawnReportAgent(ctx: TickCtx, state: SchedState, unit: string): SchedState {
  const issue = issueOfUnit(unit);
  if (issue === null) return state;
  const entry = findEntry(state, issue);
  const slot = slotOf(state, unit);
  if (!entry || !slot || entry.pr === null || entry.cleanup === null) return state;
  const tier = reportTierFor(slot.recoveries);
  if (tier === null) return state;
  let dispatch: ResolvedDispatch;
  try {
    dispatch = resolveProfiledDispatch(ctx.config, entry.dispatch_profile);
  } catch (err) {
    return failUnit(ctx, state, unit, `dispatch-profile-error: ${(err as Error).message}`, {
      merged: true,
    });
  }

  return spawnAndRecord(ctx, state, unit, slot, {
    tier,
    spawn: resolveTierSpawn(dispatch, tier, issue),
    // Report agents use the dedicated report-prompt template (`{pr}`/`{cleanup}`
    // placeholders), never a tier's `prompt` override — that override's fallback
    // chain is the cycle-agent prompt (a different template family), so wiring
    // it here would silently substitute the wrong placeholders.
    // The generation reaches the report agent exactly as it reaches a cycle agent
    // (#504): a report slot is fenced by the same ladder, and a report agent that did
    // not know its generation would have its `report done` milestone refused by the
    // CLI — recovering forever on a PR that already merged.
    prompt: buildReportPrompt(
      dispatch.reportPrompt,
      issue,
      entry.pr,
      entry.cleanup,
      slot.gen,
      // #683 AC6, same rule as the cycle-agent prompt above.
      slot.gen > 0
        ? takeoverLabelFor(slot.id, slot.fence_attempt ?? recoveryAttempts(slot))
        : undefined
    ),
    phase: 'report',
    // Merged-aware: the PR is merged — a report spawn failure never blocks
    // dependents (gating already released at `shipped`).
    failOpts: { merged: true },
    journalExtra: {
      detail: slot.gen > 0 ? `report agent, takeover gen=${slot.gen}` : 'report agent',
    },
  });
}

/**
 * Fail a unit: entry → failed, slot released, transitive dependents blocked
 * (AC4). `merged: true` (report-agent failures on a merged unit, #468) is the
 * merged-aware rail: the PR is merged, so the unit COMPLETES (done, reason
 * recorded) instead of failing — a failed report never fails shipped work and
 * never blocks dependents whose dependency actually merged.
 */
function failUnit(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  reason: string,
  opts: { merged?: boolean; extra?: Record<string, unknown> } = {}
): SchedState {
  const issue = issueOfUnit(unit);
  if (issue === null) return state;
  const now = ctx.deps.now();

  killUnitAgent(ctx, state, unit);
  const released = releaseSlotViaFailure(state, unit, now);
  let next = released.state;
  let releaseReason: SlotReleaseReason = 'unit-failed';

  const entry = findEntry(next, issue);
  if (entry && !TERMINAL_ISSUE_STATUSES.has(entry.status)) {
    ctx.result.failed.push(unit);
    if (opts.merged === true && entry.status === 'shipped') {
      next = transitionIssue(next, issue, 'done', { reason }, now);
      journal(ctx, 'report-failed', unit, { reason, ...opts.extra });
      releaseReason = 'report-failed';
    } else {
      next = transitionIssue(next, issue, 'failed', { reason }, now);
      journal(ctx, 'unit-failed', unit, { reason, ...opts.extra });
      const blocked = blockTransitiveDependents(ctx, next, issue);
      next = blocked.state;
      ctx.result.blocked.push(...blocked.issues);
    }
  }
  journalSlotReleased(ctx, unit, released.releasedSlotId, releaseReason);
  return next;
}

/** Release a unit's slot to idle through the failure rail (failed → idle). */
function releaseSlotViaFailure(
  state: SchedState,
  unit: string,
  now: Date
): { state: SchedState; releasedSlotId: number | null } {
  return walkSlotToIdle(state, unit, now, (status) =>
    status === 'complete' || status === 'failed' ? 'idle' : 'failed'
  );
}

/** Block every entry that transitively depends on `failedIssue` (AC4). */
function blockTransitiveDependents(
  ctx: TickCtx,
  state: SchedState,
  failedIssue: number
): { state: SchedState; issues: number[] } {
  const now = ctx.deps.now();
  const reason = `dep-failed:${failedIssue}`;

  // BFS over reversed dependency edges: who depends on the failed issue,
  // directly or through another to-be-blocked entry?
  const queue: number[] = [failedIssue];
  const seen = new Set<number>([failedIssue]);
  const dependents: number[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as number;
    for (const entry of state.entries) {
      if (seen.has(entry.issue) || !entry.deps.includes(current)) continue;
      seen.add(entry.issue);
      queue.push(entry.issue);
      dependents.push(entry.issue);
    }
  }

  const blockedIssues: number[] = [];
  let next = state;
  for (const issue of dependents) {
    const entry = findEntry(next, issue);
    if (!entry) continue;
    // Terminal/satisfied entries keep their outcome; already-blocked entries
    // keep their (possibly more specific) reason.
    if (
      TERMINAL_ISSUE_STATUSES.has(entry.status) ||
      entry.status === 'blocked' ||
      entry.status === 'shipped' ||
      entry.status === 'shipped-in-batch'
    ) {
      continue;
    }

    // A dependent mid-run is working toward a doomed merge — release its slot.
    const unit = `issue:${issue}`;
    const slot = slotOf(next, unit);
    killUnitAgent(ctx, next, unit);
    // #524: this agent was live and never recorded — same reasoning as the
    // stall/external-advance kills. Runs BEFORE the release, since
    // `recordDispatchRunLog`'s guard requires the slot still be `running`.
    if (slot) recordDispatchRunLog(ctx, next, slot, unit);
    const released = releaseSlotViaFailure(next, unit, now);
    next = released.state;

    next = transitionIssue(next, issue, 'blocked', { reason }, now);
    journal(ctx, 'dependents-blocked', unit, { reason });
    journalSlotReleased(ctx, unit, released.releasedSlotId, 'dependents-blocked');
    blockedIssues.push(issue);
  }
  return { state: next, issues: blockedIssues };
}

/**
 * A run id, and the issue it must belong to.
 *
 * The run id comes off the milestone trail — issue comments, i.e. network data — so a
 * forged comment could otherwise aim the fence at a well-formed run id for some other
 * issue. That is WORSE than not fencing: the CLI would accept it, the engine would
 * journal `fence-written`, and the real zombie would stay free to write.
 */
const RUN_ID_FOR_ISSUE_RE = /^r-(\d+)-[0-9a-f]{4,}$/;

export function recoveryAttempts(slot: SlotEntry): number {
  return slot.recoveries + (slot.process_retries ?? 0);
}

// GroundTruth reads only the trusted trail. A gate's mechanical next=setup
// can contradict the remote checks runstate resume just performed (#1390).
function effectivePhase(slot: SlotEntry, m: GroundTruthMilestone | null, unit: string, now: Date) {
  const ordinary = m?.keys.next ?? slot.phase;
  if (
    !m ||
    m.phase !== 'gate' ||
    m.status !== 'done' ||
    ordinary !== 'setup' ||
    isReportSlot(slot) ||
    slot.spawned_at === null ||
    !(Date.parse(m.at) >= Date.parse(slot.spawned_at) && Date.parse(m.at) <= now.getTime()) ||
    Number(RUN_ID_FOR_ISSUE_RE.exec(m.run)?.[1]) !== issueOfUnit(unit) ||
    (slot.run_id && slot.run_id !== m.run)
  )
    return ordinary;
  const { resumed_from, verified } = m.keys;
  if (verified === 'branch' && resumed_from === 'plan') return 'plan';
  if (
    verified === 'pr' &&
    (resumed_from === 'ship-wait' || resumed_from === 'ship-teardown' || resumed_from === 'ship')
  )
    return 'ship';
  if (
    (verified === 'branch,head' || verified === 'head,branch') &&
    (resumed_from === 'implement' || resumed_from === 'review' || resumed_from === 'ship')
  )
    return resumed_from;
  return ordinary;
}

/** A phase name safe to hand to the CLI, matching the milestone grammar's shape. */
const PHASE_TOKEN_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A fence that actually landed (#683): the generation it installed AND the trail
 * coordinates it was written under. The slot records all four (gen was already there;
 * `run_id`/`fence_phase` are new) so the spawn-path bind and the exit-path release can
 * name the same record without a ground-truth read.
 */
interface WrittenFence {
  gen: number;
  run: string;
  phase: string;
  takeover: string;
}

/**
 * Post the takeover record for a unit about to be redispatched (#504 AC1), returning the
 * fence it installed — or null when no fence could be written.
 *
 * Every null is journaled as `fence-failed` WITH its cause, and every one is DEGRADED
 * rather than fatal:
 *
 * - **No fencer configured.** An engine built before #504, or misconfigured.
 * - **No usable run id.** The run id lives on the trail, so a unit that has posted no
 *   milestone has nothing to fence — and an agent that has written nothing has also
 *   written nothing to race over. A run id that does not belong to THIS issue is
 *   rejected for the reason above.
 * - **The post failed.** gh auth, a missing binary, a network wall — the fencer's own
 *   reason says which.
 *
 * The redispatch proceeds either way. Refusing to redispatch would strand a stalled unit
 * forever, which is a worse and more common failure than the race a fence prevents; the
 * journal line is what makes the unprotected redispatch visible afterwards.
 */
function writeFence(
  ctx: TickCtx,
  unit: string,
  issue: number,
  slot: SlotEntry,
  truth: UnitTruth
): WrittenFence | null {
  const failed = (detail: string): null => {
    journal(ctx, 'fence-failed', unit, { slot: slot.id, detail });
    return null;
  };

  if (ctx.deps.fencer === undefined) {
    return failed('no fencer configured — redispatching unfenced');
  }

  if (truth.rejectedRun)
    return failed(
      `trail run id '${truth.rejectedRun}' belongs to another issue — redispatching unfenced`
    );
  const run = truth.milestone?.run ?? '';
  if (run === '') {
    return failed('no run id on the trail to fence — redispatching unfenced');
  }
  const owner = RUN_ID_FOR_ISSUE_RE.exec(run);
  if (owner === null || Number(owner[1]) !== issue) {
    return failed(
      `trail run id '${run}' is not a run id for issue #${issue} — redispatching unfenced`
    );
  }

  // The phase the superseded agent was IN, as its own last milestone recorded it — the
  // fence names where the work was taken over, not where it will resume. A value that is
  // not a plain phase token would just be rejected by the CLI, so the slot's own record
  // is preferred over spending the attempt on it.
  const claimed = truth.milestone?.phase ?? '';
  const phase = PHASE_TOKEN_RE.test(claimed) ? claimed : (slot.phase ?? 'gate');
  // Keep the advertised number on the slot. Exempt retries do not bump the budget.
  const takeover = takeoverLabelFor(slot.id, recoveryAttempts(slot) + 1);

  const outcome = ctx.deps.fencer(issue, run, phase, takeover);
  if (!outcome.ok) {
    return failed(`${outcome.reason} — redispatching at gen=${slot.gen}`);
  }

  journal(ctx, 'fence-written', unit, {
    slot: slot.id,
    detail: `${run} gen=${outcome.gen} takeover=${takeover}`,
  });
  return { gen: outcome.gen, run, phase, takeover };
}

/**
 * Bind the slot's fence to the process just spawned for its takeover (#683 AC2).
 *
 * Called from `spawnAndRecord` right after the spawn resolved, while pid and
 * `/proc` start-time are in hand: the bind is what lets every later READER of the trail
 * (`runstate check`, `post`'s guard) tell a live owner from a ghost whose release was
 * missed. Best-effort by design — no binder configured (an older engine), no fence on
 * this slot (`gen === 0`), or a failed post all degrade to an UNBOUND fence, which
 * reads fail-closed (still fences) exactly as fences did before #683; a failure
 * journals `fence-bind-failed` so the gap is visible.
 */
function bindFenceToSpawn(
  ctx: TickCtx,
  unit: string,
  issue: number,
  slot: SlotEntry,
  pid: number,
  pidStart: number | null
): void {
  const binder = ctx.deps.fenceBinder;
  if (binder === undefined || slot.gen <= 0 || slot.run_id === null) return;
  const phase = slot.fence_phase ?? slot.phase ?? 'gate';
  const takeover = takeoverLabelFor(slot.id, slot.fence_attempt ?? recoveryAttempts(slot));
  const outcome = binder(issue, slot.run_id, phase, takeover, slot.gen, pid, pidStart);
  journal(ctx, outcome.ok ? 'fence-bound' : 'fence-bind-failed', unit, {
    slot: slot.id,
    pid,
    fence_gen: slot.gen,
    detail: outcome.ok
      ? `${slot.run_id} gen=${slot.gen} owner pid=${pid}${pidStart !== null ? ` pid_start=${pidStart}` : ''}`
      : outcome.reason,
  });
}

/**
 * Release the slot's fence because its owning dispatch ENDED (#683 AC1) — the
 * `exit-detected` hook, called only from `reconcileRunning`'s dead-pid branch, the one
 * place the engine already learns "this run's owner just ended", abnormally or not.
 *
 * Best-effort like the bind: no releaser configured, no fence on the slot, or a failed
 * post all leave the fence on the trail, and successors then fall back to the
 * bind-based stale-on-read check — the belt-and-suspenders the issue asks for. A
 * failure journals `fence-release-failed`; a success journals the release so the trail
 * reads "owner ended, fence lifted" without diffing comments.
 */
function releaseFenceOnExit(ctx: TickCtx, unit: string, issue: number, slot: SlotEntry): void {
  const releaser = ctx.deps.fenceReleaser;
  if (releaser === undefined || slot.gen <= 0 || slot.run_id === null) return;
  const phase = slot.fence_phase ?? slot.phase ?? 'gate';
  const takeover = takeoverLabelFor(slot.id, slot.fence_attempt ?? recoveryAttempts(slot));
  const outcome = releaser(issue, slot.run_id, phase, takeover, slot.gen);
  journal(ctx, outcome.ok ? 'fence-released' : 'fence-release-failed', unit, {
    slot: slot.id,
    fence_gen: slot.gen,
    detail: outcome.ok
      ? `${slot.run_id} gen=${slot.gen} released — owner exit detected`
      : outcome.reason,
  });
}

/**
 * The end of the ladder: the unit has no stronger tier left, so it fails —
 * UNLESS ground truth says its branch already carries an open PR the
 * milestone trail never recorded (#596), in which case it parks and the
 * watcher owns it. Extracted from `enterRecovery` so the terminal decision,
 * which now has four distinct outcomes, is readable on its own.
 *
 * Fails closed (AC5): a report slot (no branch of its own — AC7), a stall
 * (a hung agent never had the chance to open anything), an unknown branch,
 * or an unreachable lookup all take the terminal path. Only a confirmed open
 * PR number parks (AC4). Which of those four it was is journaled as
 * `pr_check`, because "we checked and there was none" and "`gh` was down and
 * we failed a unit whose PR may have been mergeable" are the same
 * `unit-failed` line otherwise — and that indistinguishability is exactly
 * what cost imboard-monorepo#3999 (docs/agent-traps.md).
 */
function failOrAdoptOpenPr(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  slot: SlotEntry,
  report: boolean,
  // #629: never `'dispatch-failure'` in practice — `enterRecovery` only
  // reaches the bounded retry limit. A `dispatch-failure` cause always passes
  // `escalate: false`. Kept as the two-member union `enterRecovery` uses
  // before its escalate check, so a maintainer reading this signature does
  // not read "a spend wall can terminally fail a unit" as a live path.
  causeEvent: 'stalled' | 'verify-incomplete',
  cause: string,
  evidence: Record<string, unknown>
): SchedState {
  let prCheck: 'skipped' | 'no-branch' | 'unreachable' | 'none' = 'skipped';
  if (!report && causeEvent === 'verify-incomplete') {
    if (slot.branch === null) {
      prCheck = 'no-branch';
    } else {
      const openPr = ctx.deps.groundTruth.openPrForBranch(slot.branch);
      if (typeof openPr === 'number') {
        // A unit that demonstrably opened a PR is proof this dispatch was
        // healthy, whatever its exit looked like — reset the suspect streak
        // exactly like the milestone-verified park in `completeUnitOrRecover`
        // (#505), or a rescued unit still counts toward a false-positive
        // `dispatch-unhealthy` pause. `completeUnitOrRecover` has already
        // journaled this tick's `suspect-dispatch`; the reset following it is
        // the correct record of a classification made on incomplete evidence
        // and then retracted.
        return parkUnit(ctx, recordDispatchOutcome(ctx, state, unit, slot, false), unit, openPr, {
          detail: 'unverified-exit-recovered-open-pr',
          branch: slot.branch,
        });
      }
      prCheck = openPr === undefined ? 'unreachable' : 'none';
      // #632: confirmed NOT one of the per-tick re-emit sites — this
      // function always ends by either parking the unit (the branch above)
      // or falling through to the unconditional `failUnit` below, so the
      // unit is terminal (or parked) by the time this call returns. There is
      // no "next tick" on which the SAME dispatch reaches this check again,
      // so no dedup marker is needed here; the line fires exactly once, on
      // the one terminal decision it accompanies.
      if (prCheck === 'unreachable') {
        journal(ctx, 'ground-truth-unreachable', unit, {
          slot: slot.id,
          detail: `open-PR check for branch ${slot.branch} unreachable — failing closed; re-check with \`gh pr list --head ${slot.branch} --state open\` before writing this unit off`,
        });
      }
    }
  }

  // Cap reached (2 escalations) or already at the strongest tier — the
  // designed signal that a human, not a stronger model, is next.
  const reason = report
    ? slot.process_retries
      ? 'report-recovery-cap'
      : 'report-escalation-cap'
    : recoveryAttempts(slot) >= ESCALATION_CAP && slot.process_retries
      ? 'recovery-cap'
      : slot.recoveries >= ESCALATION_CAP
        ? 'escalation-cap'
        : `${cause}-at-strongest-tier`;
  // #591/#620: surface `last_tool` on the terminal `unit-failed` journal
  // entry too — the `evidence` object already carries it for the non-terminal
  // `verify-incomplete` journal event, because BOTH rails that reach here
  // with `causeEvent === 'verify-incomplete'` thread it through
  // `completeUnitOrRecover`: `reconcileRunning`'s dead-pid rail, from
  // `recordDispatchRunLog`'s own read, and (since #620) `reconcileSlots`'
  // `exited`/`verifying` rail, from `readDispatchSignalsForSlot`. The two agree —
  // the dispatch log is static once the agent has exited — so the tool name
  // survives regardless of which tick reaches this decision. It stays
  // OPTIONAL: a slice with no parseable `tool_use` yields null, hence the
  // guard below.
  const extra = { ...evidence, ...(prCheck !== 'skipped' ? { pr_check: prCheck } : {}) };
  return failUnit(ctx, state, unit, reason, {
    merged: report,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
  });
}

/**
 * Stalls and silent exits retry at the same tier. Only an evidenced
 * unverified exit advances the model ladder. Both share the retry limit. Report agents (#468) climb their own
 * mechanical-starting ladder and fail MERGED-AWARE at the cap: the PR is
 * already merged, so dependents stay released.
 */
function enterRecovery(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  causeEvent:
    | 'stalled'
    | 'verify-incomplete'
    | 'dispatch-failure'
    | 'deferred-to-owner'
    | 'announced-wait',
  cause: string,
  truth: UnitTruth,
  evidence: Record<string, unknown> = {},
  // #629: `escalate: false` for a CONFIRMED provider API error — it must
  // never consume the per-unit escalation ladder or the ESCALATION_CAP
  // (a spend/rate wall is not the issue's fault), so the respawn keeps the
  // slot's CURRENT tier and `recoveries` count unchanged. #683/#685: the
  // `deferred-to-owner` and `announced-wait` causes pass it too — both are
  // known-recoverable conditions, not capability signals. Escalation requires an explicit request.
  options: { escalate?: boolean } = {}
): SchedState {
  const escalate = causeEvent === 'verify-incomplete' && options.escalate === true;
  const processRetry =
    causeEvent === 'stalled' || (causeEvent === 'verify-incomplete' && !escalate);
  const issue = issueOfUnit(unit);
  if (issue === null) return state;
  const now = ctx.deps.now();
  const entry = findEntry(state, issue);
  const slot = slotOf(state, unit);
  if (!entry || !slot) return state;

  // #683 AC3: a `deferred-to-owner` cause arrives AFTER the agent's exit was
  // already detected and recorded by the dead-pid branch of `reconcileRunning`
  // — same contract as `verify-incomplete` (#524), never re-recorded here.
  if (causeEvent === 'stalled' && !slot.stall_pending)
    ctx.deps.store.save(patchSlot(state, slot.id, { stall_pending: true }, now));
  killUnitAgent(ctx, state, unit);
  // #524: only the STALL path kills a still-live, not-yet-recorded agent —
  // `causeEvent === 'verify-incomplete'`/`'dispatch-failure'` arrive from
  // `completeUnitOrRecover` AFTER the agent's exit was already detected and
  // recorded by the dead-pid branch of `reconcileRunning`; recording again
  // here would double-count that same dispatch. #591: a stall kill still has
  // a fresh log slice worth reading for `last_tool` — a hung agent's last
  // tool is exactly what tells an operator what it hung in.
  if (causeEvent === 'stalled' && slot.stall_pending !== 'recorded') {
    // At-most-once telemetry across a crash in fencing or dispatch.
    ctx.deps.store.save(patchSlot(state, slot.id, { stall_pending: 'recorded' }, now));
    const stallLastTool = recordDispatchRunLog(ctx, state, slot, unit).lastTool;
    if (stallLastTool !== null) evidence = { ...evidence, last_tool: stallLastTool };
  }

  const report = isReportSlot(slot);
  const currentTier = report ? (reportTierFor(slot.recoveries) ?? entry.tier) : entry.tier;
  const resolvedTier = escalate
    ? report
      ? reportTierFor(slot.recoveries + 1)
      : escalateTier(entry.tier)
    : currentTier;
  const capped = (escalate || processRetry) && recoveryAttempts(slot) >= ESCALATION_CAP;
  evidence = {
    ...evidence,
    tier: capped ? currentTier : (resolvedTier ?? currentTier),
    recovery_reason: cause,
    tier_decision: capped || !resolvedTier ? 'stop' : escalate ? 'escalate' : 'same-tier',
    ...(slot.last_progress_at ? { last_progress_at: slot.last_progress_at } : {}),
  };
  if (
    (causeEvent === 'stalled' || causeEvent === 'verify-incomplete') &&
    (capped || resolvedTier === null)
  ) {
    return failOrAdoptOpenPr(ctx, state, unit, slot, report, causeEvent, cause, evidence);
  }
  if (resolvedTier === null) throw new Error('Missing recovery tier');

  // Fence BEFORE the respawn (#504 AC1/AC4): `killUnitAgent` above only reaches a pid
  // this process can see and signal, and #472 proved that is not the same as a dead
  // agent. The takeover record is what stops the survivor from writing to the trail —
  // and it is written first precisely so it survives the takeover dying too.
  const fenced = writeFence(ctx, unit, issue, slot, truth);

  let next = transitionSlot(
    state,
    slot.id,
    'recovering',
    {
      pid: null,
      ...(processRetry ? { process_retries: (slot.process_retries ?? 0) + 1 } : {}),
      recoveries: escalate ? slot.recoveries + 1 : slot.recoveries,
      gen: fenced !== null ? fenced.gen : slot.gen,
      // Only a fence that actually landed starts the short takeover watch: an
      // unfenced redispatch is already degraded, and cutting its allowance down
      // would compound one failure with another.
      fenced_at: fenced === null ? null : now.toISOString(),
      // #683: record the fence's trail coordinates so the spawn-path bind and the
      // exit-path release can name the same record without a trail read. A degraded
      // fence keeps whatever the slot already recorded (the same run's earlier fence,
      // if any — the coordinates are per-dispatch, and the spawn that follows an
      // unfenced recovery is not bound to anything).
      ...(fenced !== null
        ? {
            run_id: fenced.run,
            fence_phase: fenced.phase,
            fence_attempt: recoveryAttempts(slot) + 1,
          }
        : {}),
    },
    now
  );
  if (!report && escalate) {
    next = {
      ...next,
      entries: next.entries.map((e) =>
        e.issue === issue ? { ...e, tier: resolvedTier, updated_at: now.toISOString() } : e
      ),
    };
  }
  if (causeEvent === 'stalled') ctx.deps.store.save(next);
  journal(ctx, causeEvent, unit, {
    detail: cause,
    slot: slot.id,
    ...(slot.last_progress_at !== null ? { last_progress_at: slot.last_progress_at } : {}),
    ...evidence,
  });

  // #629: an UNESCALATED redispatch (a confirmed provider API error) has no
  // natural bound — `recoveries`/`ESCALATION_CAP` never advance for it — so
  // once the dispatch-health pause has fired, respawning it every tick would
  // reproduce the exact incident this fix exists to stop, just on the
  // per-issue rail instead of the batch one (`runBatchTick` gets the
  // equivalent gate below). Hold the slot in `recovering`, unspawned, until
  // `sched resume`: `reconcileRecovering` (below) is what retries it once the
  // pause clears — no separate re-classification happens while parked, since
  // this function is reached exactly once per dead dispatch.
  if (next.paused || ctx.deps.stopRequested?.()) return next;

  let dispatch: ResolvedDispatch;
  try {
    dispatch = resolveProfiledDispatch(ctx.config, entry.dispatch_profile);
  } catch (err) {
    return failUnit(ctx, next, unit, `dispatch-profile-error: ${(err as Error).message}`);
  }
  journal(ctx, 'redispatched', unit, {
    tier: resolvedTier,
    slot: slot.id,
    ...journalCmdModelFields(resolveTierSpawn(dispatch, resolvedTier, issue)),
  });
  ctx.result.redispatched.push(unit);
  // Respawn immediately on the recovering rail — recovering → running. A
  // report-role slot (`role`, never `phase` — #500) routes to the report
  // agent with its escalated tier.
  const spawned = spawnUnit(ctx, next, unit);
  if (causeEvent === 'stalled') ctx.deps.store.save(spawned);
  return spawned;
}

/**
 * Verified-exit walk to idle: `complete` is reachable only via
 * exited → verifying → complete → idle; the fallback keeps the walk from
 * ever wedging (assigned/recovering have nothing verified yet).
 */
function stepVerifiedExitToIdle(status: SlotStatus): SlotStatus {
  if (status === 'complete' || status === 'failed') return 'idle';
  if (status === 'running') return 'exited';
  if (status === 'exited') return 'verifying';
  if (status === 'verifying') return 'complete';
  return 'failed';
}

/** Complete a unit whose ground truth is verified (AC2). */
function completeUnit(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  via: 'verify-complete' | 'external-advance'
): SchedState {
  const issue = issueOfUnit(unit);
  if (issue === null) return state;
  const now = ctx.deps.now();

  const { state: next, releasedSlotId } = walkSlotToIdle(state, unit, now, stepVerifiedExitToIdle);

  let withEntry = next;
  const entry = findEntry(next, issue);
  if (entry && entry.status === 'dispatched') {
    withEntry = transitionIssue(next, issue, 'shipped', {}, now);
    withEntry = transitionIssue(withEntry, issue, 'done', {}, now);
  } else if (entry && entry.status === 'shipped') {
    // A report agent completing its run (#468): shipped → done.
    withEntry = transitionIssue(next, issue, 'done', {}, now);
  }

  journal(ctx, via, unit);
  if (via === 'external-advance') ctx.result.externalAdvances.push(unit);
  else ctx.result.completed.push(unit);
  journalSlotReleased(ctx, unit, releasedSlotId, via);
  return withEntry;
}

/**
 * Park a unit whose agent exited having already produced an open PR — the
 * ship phase's `awaiting-merge` milestone with `pr=` (#468), or (#596) a
 * terminal unverified exit whose branch ground truth found one the milestone
 * trail never recorded, or (#1418) a ship phase waiting for its base branch
 * (`baseCheck`): entry → parked (pr recorded), slot released — a
 * waiting unit consumes zero slots (AC5) and the watcher owns it from here.
 * `extra.detail` names WHICH path adopted the PR, so an operator reading
 * `pr-parked` alone can tell a milestone-verified park from a
 * recovery-adopted one (#596 AC3); `extra.branch` names the ref the PR was
 * found on, without which "why is this unit parked on PR N?" has nothing to
 * correlate against — `slot.branch` is captured from whichever milestone
 * first carried one and is not re-derived between recovery redispatches.
 *
 * Typed rather than a `Record<string, unknown>` bag: both keys are declared
 * `JournalEvent` fields, and routing them through an open record would
 * discard the excess-property check they exist to get.
 */
function parkUnit(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  pr: number,
  extra: { detail?: string; branch?: string } = {},
  /** #1418: the check that fails on the base branch, when that is what the unit waits for. */
  baseCheck: string | null = null
): SchedState {
  const issue = issueOfUnit(unit);
  if (issue === null) return state;
  const now = ctx.deps.now();

  const walked = walkSlotToIdle(state, unit, now, stepVerifiedExitToIdle);
  let next = walked.state;

  next = transitionIssue(
    next,
    issue,
    'parked',
    {
      pr,
      base_wait_checked_at: baseCheck === null ? null : now.toISOString(),
      ...(baseCheck === null ? {} : { reason: `${BASE_WAIT_REASON}:${baseCheck}` }),
    },
    now
  );
  journal(ctx, 'pr-parked', unit, { pr, ...extra });
  ctx.result.parked.push(unit);
  journalSlotReleased(ctx, unit, walked.releasedSlotId, 'parked');
  return next;
}

// --- Per-slot reconciliation ---

/** Apply the polled milestone/branch/head signals; returns whether progress happened. */
function applyProgressSignals(
  ctx: TickCtx,
  state: SchedState,
  slot: SlotEntry,
  truth: UnitTruth,
  unit: string
): { state: SchedState; progressed: boolean } {
  const now = ctx.deps.now();
  let next = state;
  let progressed = false;
  let milestoneAdvanced = false;

  // #684: persist the branch recovered at poll time (the issue's setup
  // milestone), so the recovery runs once per slot-life instead of every
  // tick and `last_head` starts flowing for a slot no milestone ever named —
  // INCLUDING a tick with no milestone at all, which is the long-review
  // window the pushed-commit signal exists to cover. With the branch known,
  // the head comparison below is the unchanged pushed-commit signal — a slot
  // whose branch advanced on the remote within the window is not stalled.
  if (slot.branch === null && truth.branch !== null) {
    next = patchSlot(next, slot.id, { branch: truth.branch }, now);
  }

  if (truth.milestone !== null) {
    // Live phase per unit (AC6).
    if (truth.milestone.phase !== slot.phase) {
      next = patchSlot(next, slot.id, { phase: truth.milestone.phase }, now);
      journal(ctx, 'phase-updated', unit, { phase: truth.milestone.phase, slot: slot.id });
    }
    // The setup milestone carries the branch name — capture it once so the
    // pushed-commit stall signal can watch the remote head.
    if (slot.branch === null && typeof truth.milestone.keys.branch === 'string') {
      next = patchSlot(next, slot.id, { branch: truth.milestone.keys.branch }, now);
    }
    if (
      Date.parse(truth.milestone.at) <= now.getTime() &&
      Date.parse(truth.milestone.at) > Date.parse(slot.last_progress_at ?? '')
    ) {
      progressed = true;
      milestoneAdvanced = true;
    }
  }

  if (truth.head !== null && truth.head !== slot.last_head) {
    progressed = true;
    next = patchSlot(next, slot.id, { last_head: truth.head }, now);
  }

  if (progressed) {
    // The takeover is demonstrably alive, so the short fence watch has done its job and
    // the phase's ordinary stall allowance takes over from here (#504 AC4).
    next = patchSlot(
      next,
      slot.id,
      {
        last_progress_at: now.toISOString(),
        ...(slot.fenced_at !== null ? { fenced_at: null } : {}),
      },
      now
    );
    // The journal entry names the TRIGGER, not whichever truth happened to be
    // present (#682): before, a push-driven signal was labelled with the
    // unchanged milestone whenever one existed — 30% of all `progress`
    // entries read as a re-journal of a milestone that had not moved, and a
    // repeated `progress` is indistinguishable from real forward motion at a
    // glance. A milestone advance and a push in the same tick journal once,
    // as the milestone (the stronger signal); the push is still visible in
    // `last_head` and any later push re-fires with its own sha.
    if (milestoneAdvanced && truth.milestone !== null) {
      next = journalMilestoneProgressIfDue(ctx, next, slot.id, truth.milestone, unit, now, true);
    } else {
      journal(ctx, 'progress', unit, {
        slot: slot.id,
        detail: 'new pushed commit',
        // Same `at` contract as the milestone-driven branch: the decision
        // clock, not a truth's own timestamp (#610's one-event-one-meaning
        // rule for the `at` field).
        at: now.toISOString(),
        ...(truth.head !== null ? { head: truth.head } : {}),
      });
    }
  }
  // Persistence counting (#682): every tick the unit is still seen at the SAME
  // milestone advances the streak — silent unless the re-announce window
  // elapses — so "still at implement/done after 40 min" is legible from one
  // line without a journal entry per tick. It runs even when nothing
  // progressed; it never STARTS a streak (that happens only on a real
  // milestone advance above) and never journals one.
  if (truth.milestone !== null && !milestoneAdvanced) {
    next = journalMilestoneProgressIfDue(ctx, next, slot.id, truth.milestone, unit, now, false);
  }
  return { state: next, progressed };
}

/**
 * Journal (or silently count, AC3) the milestone-driven `progress` signal for
 * `slotId` under the shared dedup idiom (#682): once per distinct milestone
 * per unit — keyed on `` `${run}:${phase}/${status}` ``, so a NEW milestone
 * (different phase/status, or the same one re-reached under a NEW run id by a
 * resumed or redispatched run) always journals, while an unchanged one stays
 * silent — and then re-announced only every `JOURNAL_DEDUP_REANNOUNCE_TICKS`
 * ticks while it persists, carrying `since` + `ticks_persisted` so "still at
 * implement/done after 40 min" is legible from one line. Mirrors #630's
 * `pr_watch_failed_*` triple scoped to the slot rail (#610's
 * `stale_milestone_ignored_for` precedent) and #632's
 * `journalConditionIfDue` cadence — no third mechanism.
 *
 * `advanced=false` is a persistence tick: the streak is only counted (and
 * re-announced on the window), never started — a streak begins exclusively
 * on a real milestone advance, so a unit seen carrying a milestone that
 * predates its own dispatch (a redispatch's stale `implement/done`) journals
 * nothing.
 *
 * The streak is keyed on the milestone, not the dispatch: pushes during a
 * milestone ("new pushed commit" entries) are real motion and journal
 * freely, but they do not reset the "still at X" clock — a unit that pushed
 * four times during `implement/done` is still legibly AT `implement/done`.
 *
 * Returns the patched state — callers must thread it, or the marker is lost
 * and the event re-fires next tick as if nothing had been recorded.
 */
function journalMilestoneProgressIfDue(
  ctx: TickCtx,
  state: SchedState,
  slotId: number,
  milestone: NonNullable<UnitTruth['milestone']>,
  unit: string,
  now: Date,
  advanced: boolean
): SchedState {
  const key = `${milestone.run}:${milestone.phase}/${milestone.status}`;
  // Read the CURRENT marker from `state`, not a captured slot — the caller
  // may have patched the slot earlier in the same tick (last_head,
  // last_progress_at) and the persisted marker is what the streak continues.
  const cur = state.slots.find((s) => s.id === slotId);
  if (cur === undefined) return state;
  let ticks: number;
  let since: string;
  let journalNow: boolean;
  if (advanced) {
    const isNewStreak = cur.progress_milestone_for !== key;
    ticks = isNewStreak ? 1 : cur.progress_milestone_ticks + 1;
    since = isNewStreak ? now.toISOString() : (cur.progress_milestone_since ?? now.toISOString());
    journalNow = isNewStreak || ticks % JOURNAL_DEDUP_REANNOUNCE_TICKS === 0;
  } else {
    // A persistence tick never STARTS a streak: a unit seen carrying a
    // milestone it did not advance (a redispatch's stale milestone) counts
    // nothing and journals nothing.
    if (cur.progress_milestone_for !== key || cur.progress_milestone_since === null) return state;
    ticks = cur.progress_milestone_ticks + 1;
    since = cur.progress_milestone_since;
    journalNow = ticks % JOURNAL_DEDUP_REANNOUNCE_TICKS === 0;
  }
  if (journalNow) {
    // `at` is the decision clock; `since` is the streak's onset. Both are
    // needed: `ticks_persisted` is a TICK count, which maps to no fixed
    // wall-clock across operator-tunable tick intervals.
    const active = effectivePhase(cur, milestone, unit, now);
    journal(ctx, 'progress', unit, {
      active_phase: active,
      stall_timeout_ms: stallTimeoutForSlot(ctx.dispatch, active, cur.fenced_at),
      ...(cur.last_progress_at ? { last_progress_at: cur.last_progress_at } : {}),
      slot: slotId,
      detail: `milestone ${milestone.phase}/${milestone.status}`,
      run: milestone.run,
      at: now.toISOString(),
      since,
      ticks_persisted: ticks,
    });
  }
  return patchSlot(
    state,
    slotId,
    advanced
      ? {
          progress_milestone_for: key,
          progress_milestone_since: since,
          progress_milestone_ticks: ticks,
        }
      : { progress_milestone_ticks: ticks },
    now
  );
}

/**
 * The issue-closed completion signal for a live unit (#468): a report agent's
 * issue is already closed (closed AT MERGE), so for report agents the closed
 * signal is suppressed — only the report milestone can complete them. Keyed
 * off `slot.role`, set when the slot is assigned, never `slot.phase` (#500):
 * `phase` is resynced from the issue's latest polled milestone on every
 * reconcile tick (`applyProgressSignals`), and a report agent's issue keeps
 * reporting its PRE-report milestone (e.g. `ship`) until the report
 * milestone itself lands — so a phase-keyed check silently re-enables the
 * closed signal mid-run and completes the unit before any report milestone
 * was ever posted.
 */
function effectiveClosedSignal(slot: SlotEntry, truth: UnitTruth): boolean {
  return isReportSlot(slot) ? false : truth.closed;
}

/**
 * The `QueueEntry` fields backing each entry-rail dedup event (#638): one
 * descriptor per event instead of accessor lambdas, so `journalConditionIfDue`
 * and `clearCondition` are single bodies. `condition` names the streak
 * discriminator field (#637), or `null` for a presence-only streak.
 */
const ENTRY_DEDUP_MARKERS = {
  'ground-truth-unreachable': {
    since: 'ground_truth_unreachable_since',
    ticks: 'ground_truth_unreachable_ticks',
    condition: 'ground_truth_unreachable_condition',
  },
  'pr-watch-waiting': {
    since: 'pr_watch_waiting_since',
    ticks: 'pr_watch_waiting_ticks',
    condition: null,
  },
} as const;
type EntryDedupEvent = keyof typeof ENTRY_DEDUP_MARKERS;

/**
 * Journal `event` for `unit` on the first tick of a new streak, then again
 * only every `JOURNAL_DEDUP_REANNOUNCE_TICKS` ticks while it persists (#632).
 * That window is a TICK count, not a duration: the sites reached every
 * reconcile re-announce at ~20 min on the default 60 s interval, while
 * `reconcileParked`/`reconcileStaleFailedParks` are gated on `prPoll.ran` and
 * so advance once per 150 s PR poll, ~50 min. Both intervals are
 * operator-tunable — which is why each entry also carries `since`
 * — `ground-truth-unreachable` and `pr-watch-waiting` were previously
 * journaled every tick the condition held, for as long as it lasted (an
 * outage produced one entry every reconcile interval, per affected unit, for
 * up to `max_slots` units at once).
 *
 * `sinceOf`/`ticksOf` read the entry's marker for THIS event family and
 * `withMarker` writes it back — `ground-truth-unreachable` and
 * `pr-watch-waiting` dedup independently via two separate marker pairs on
 * `QueueEntry` (mirrors #630's `pr_watch_failed_*` on `BatchEntry`, scoped
 * to the issue instead of the batch: these sites span both slot-held units
 * and parked/stale-failed ones with no live slot, and `QueueEntry` is the
 * one record every unit has either way).
 *
 * A caller with no `QueueEntry` to key on (should not happen for a real
 * issue-dispatch unit) journals unconditionally rather than silently drop
 * the line — the pre-#632 behavior, and safe: it can only make the journal
 * more verbose, never hide a real condition.
 *
 * Returns the patched state — callers must thread it, or the marker is lost
 * and the event re-fires next tick as if nothing had been recorded.
 */
function journalConditionIfDue(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  event: EntryDedupEvent,
  condition: string | null,
  extra: Record<string, unknown>
): SchedState {
  const issue = issueOfUnit(unit);
  const entry = issue === null ? undefined : findEntry(state, issue);
  if (issue === null || entry === undefined) {
    journal(ctx, event, unit, extra);
    return state;
  }
  const marker = ENTRY_DEDUP_MARKERS[event];
  const now = ctx.deps.now();
  // #637: identity is the condition key + presence — a different key on the
  // same unit starts a new streak. Events without a discriminator
  // (`pr-watch-waiting`) are presence-only.
  const changed = marker.condition !== null && entry[marker.condition] !== condition;
  const { since, ticks, announce } = advanceStreak(
    { since: entry[marker.since], ticks: entry[marker.ticks] },
    changed,
    now
  );
  if (announce) {
    // `at` is the decision clock (AC3); `since` is the streak's onset. Both
    // are needed: `ticks_persisted` is a TICK count, and the two rails tick at
    // different, operator-tunable rates, so it maps to no fixed wall-clock.
    journal(ctx, event, unit, {
      ...extra,
      ...(condition !== null ? { condition } : {}),
      at: now.toISOString(),
      since,
      ticks_persisted: ticks,
    });
  }
  // `touchUpdatedAt: false` — this marker is dedup bookkeeping, not a
  // substantive change to the entry; `QueueEntry.updated_at` is relied on
  // elsewhere (`isStaleFailedPark`'s window, `status.ts`'s "since" display,
  // `readiness.ts`'s dispatch tiebreak) as a clock that must not reset on a
  // silent tick.
  return patchEntry(
    state,
    issue,
    {
      [marker.since]: since,
      [marker.ticks]: ticks,
      ...(marker.condition !== null ? { [marker.condition]: condition } : {}),
    },
    now,
    false
  );
}

/**
 * Clear a `QueueEntry`'s `event` dedup marker once the condition resolves
 * (#632) — a no-op when nothing was set, so callers can call this
 * unconditionally on every tick the condition is healthy without churning
 * `updated_at` for entries that were never in a streak.
 */
function clearCondition(
  state: SchedState,
  unit: string,
  event: EntryDedupEvent,
  now: Date
): SchedState {
  const issue = issueOfUnit(unit);
  const entry = issue === null ? undefined : findEntry(state, issue);
  const marker = ENTRY_DEDUP_MARKERS[event];
  if (issue === null || entry === undefined || entry[marker.since] === null) return state;
  return patchEntry(
    state,
    issue,
    {
      [marker.since]: null,
      [marker.ticks]: 0,
      ...(marker.condition !== null ? { [marker.condition]: null } : {}),
    },
    now,
    false
  );
}

/**
 * #575: journal the ignored stale milestone — shared by `reconcileRunning`'s
 * external-advance check and `completeUnitOrRecover`'s verify-complete check,
 * the two call sites `isVerifiedComplete`'s dispatch fence guards. Fires only
 * when the raw milestone WOULD have completed the unit under the old,
 * unfenced rule (`isVerifiedComplete(milestone, false)`, `dispatchedAt`
 * omitted) but the fenced check just rejected it — i.e. a `report/done`
 * milestone that predates this dispatch's `spawned_at`.
 *
 * #610 fixed this event on the batch member rail (`reconcileMemberSlot`,
 * `batch-dispatch.ts`) and the same two defects were live here, on the rail
 * that fires far more often:
 *
 *  - CADENCE. It was journaled per-tick while the condition held, so a unit
 *    carrying one stale milestone emitted an identical line every reconcile
 *    interval for its whole run — roughly twenty for a 40-minute unit, which
 *    `tick.sh` then forwards to Telegram one by one. It is now gated on the
 *    same `SlotEntry.stale_milestone_ignored_for` marker: at most once per
 *    DISPATCH. The marker holds the `spawned_at` it was decided for, so a
 *    redispatch's new `spawned_at` re-arms it with no reset site.
 *  - PAYLOAD. `at` was the MILESTONE's timestamp here and the engine's
 *    decision time on the batch rail — one event name, two meanings, and
 *    nothing in the line to say which. Both rails now agree: `at` is the
 *    decision time, `milestone_at` is how old the ignored milestone is.
 *
 * Returns the patched state (the marker is persisted) — callers must thread
 * it, or the event re-fires next tick as if nothing had been recorded.
 */
function journalStaleMilestoneIfIgnored(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  slot: SlotEntry,
  truth: UnitTruth,
  verifiedComplete: boolean,
  closedSignal: boolean
): SchedState {
  const { milestone } = truth;
  if (verifiedComplete || closedSignal || milestone === null) return state;
  if (!isVerifiedComplete(milestone, false)) return state;
  if (slot.stale_milestone_ignored_for === slot.spawned_at) return state;
  const now = ctx.deps.now();
  journal(ctx, 'stale-milestone-ignored', unit, {
    slot: slot.id,
    run: milestone.run,
    at: now.toISOString(),
    milestone_at: milestone.at,
    detail: `predates dispatch spawned_at=${slot.spawned_at}`,
  });
  return patchSlot(state, slot.id, { stale_milestone_ignored_for: slot.spawned_at }, now);
}

/**
 * Both signals a completed dispatch's log can yield — the last tool called
 * (#591) and, since #629, whether the exit was a confirmed provider API
 * error rather than an agent that ran. Read together from the SAME log slice
 * so `completeUnitOrRecover`'s two branches can never derive them from
 * different content.
 */
interface DispatchSignals {
  lastTool: string | null;
  /** Whether this dispatch emitted parseable model usage. */
  hasUsage: boolean;
  /** A readable log slice contains output from the agent, not only scheduler preambles. */
  hasAgentOutput: boolean;
  apiError: DispatchApiError | null;
  /**
   * Evidence this dispatch ended because a fence told it to (#683 AC3) — the deciding
   * input for the `deferred-to-owner` classification. Null when the log slice carries
   * no fence-abort marker for this unit's trail run id.
   */
  fenceAbort: FenceAbortEvidence | null;
  /**
   * Evidence this dispatch ended with the announce-then-exit signature (#685) — a CLEAN
   * exit whose final message announces a wait on background work. The deciding input
   * for the `announced-wait` classification. Null when the log slice carries no clean
   * exit or no wait announcement in its final assistant text.
   */
  announcedWait: AnnouncedWaitEvidence | null;
}

const NO_DISPATCH_SIGNALS: DispatchSignals = {
  lastTool: null,
  hasUsage: false,
  hasAgentOutput: false,
  apiError: null,
  fenceAbort: null,
  announcedWait: null,
};

/**
 * Read THIS dispatch's last tool call, API-error classification (#591,
 * #620, #629), and fence-abort evidence (#683 AC3) from its log slice — a
 * pure, side-effect-free parse, safe to
 * call from any slot status and any number of times: unlike
 * `recordDispatchRunLog` below, it writes nothing to `runs.jsonl`, so it
 * carries no exactly-once constraint. Exists because a `verify-incomplete`/
 * `dispatch-failure` decision can land on a LATER tick than the one that
 * detected the dead pid (e.g. ground truth was unreachable in between) — by
 * then the slot has moved past `running` and `recordDispatchRunLog`'s guard
 * refuses to re-read, but the dispatch's log file is static once the agent
 * has exited, so re-parsing it here yields the same answer every time.
 *
 * `run` is the trail run id the fence check must name to count as THIS
 * dispatch's checkpoint: the slot's own `run_id` when it holds one, else the
 * trail's current run (a gen-0 dispatch fenced out by a recovery's fence —
 * the #4153 shape). Doc text quoting HISTORICAL run ids never matches, which
 * is what keeps the defer classification from being faked by an agent that
 * merely read `docs/agent-traps.md`.
 */
function readDispatchSignalsForSlot(
  ctx: TickCtx,
  state: SchedState,
  slot: SlotEntry,
  unit: string,
  run: string
): DispatchSignals {
  if (slot.spawned_at === null) return NO_DISPATCH_SIGNALS;
  const { content } = dispatchLogSlice(ctx, slot, unit);
  const issue = issueOfUnit(unit);
  const entry = issue === null ? undefined : findEntry(state, issue);
  const cmd0 =
    entry === undefined || issue === null
      ? undefined
      : resolveTierSpawn(
          resolveProfiledDispatch(ctx.config, entry.dispatch_profile),
          isReportSlot(slot) ? (reportTierFor(slot.recoveries) ?? entry.tier) : entry.tier,
          issue
        ).cmd[0];
  const usage = cmd0 === undefined ? null : usageParserFor(cmd0)(content);
  const hasAgentOutput =
    content
      ?.split('\n')
      .some((line) => line.trim() !== '' && !line.includes('"type":"sched-dispatch"')) ?? false;
  return {
    lastTool: parseLastToolUse(content),
    hasUsage: hasTokenUsage(usage),
    hasAgentOutput,
    apiError: parseDispatchApiError(content),
    fenceAbort: parseFenceAbort(content, run),
    announcedWait: parseAnnouncedWait(content),
  };
}

/**
 * THIS dispatch's slice of the per-unit log: path, start offset, contents.
 *
 * #524: the log is per-unit and append-mode, so reading from byte 0 would
 * include every PRIOR dispatch's output too (claude: unparseable JSON
 * concatenation; opencode: summed tokens double-counted). One reader so the
 * `?? 0` legacy default (a pre-1.7.0 slot has no recorded offset) cannot
 * drift between the two callers — `readLastToolForSlot`'s "always agrees
 * with whatever `reconcileRunning` saw" guarantee is exactly the claim that
 * a second copy of this derivation would quietly break.
 */
function dispatchLogSlice(
  ctx: TickCtx,
  slot: SlotEntry,
  unit: string,
  limit?: number
): { logFile: string; offset: number; content: string | null } {
  const logFile = dispatchLogPath(ctx.deps.store.runsDir, unit);
  const offset = slot.log_offset_at_spawn ?? 0;
  return { logFile, offset, content: readDispatchLog(logFile, offset, limit) };
}

/**
 * Append this dispatch's `runs.jsonl` entry (#524) — one per completed
 * spawn, not per unit: a redispatch/takeover produces another entry, each
 * with its own tokens/duration, never an update to the first. Called from
 * every place a dispatch ends: `reconcileRunning`'s dead-pid branch (the
 * agent exited on its own), its external-advance branch (ground truth says
 * done while the agent was still alive and had to be killed), the
 * stall-timeout kill in `enterRecovery`, and the dependents-blocked kill in
 * `blockTransitiveDependents`.
 *
 * Exactly-once per dispatch is enforced by the guard below (slot still
 * `running` and actually spawned), not by the call sites' ordering — two of
 * the four reach slots in any non-idle status.
 */
function recordDispatchRunLog(
  ctx: TickCtx,
  state: SchedState,
  slot: SlotEntry,
  unit: string,
  // #683 AC3: the trail run id a fence-abort marker in THIS dispatch's log slice must
  // name to count as evidence (callers with a polled truth pass its run; a kill whose
  // signals are discarded passes ''). Doc text quotes historical run ids, so without
  // this match an agent that merely READ docs could be classified as having deferred.
  run = ''
): DispatchSignals {
  // Enforce the once-per-dispatch invariant HERE rather than restating it in
  // prose at four call sites (#524 review). `blockTransitiveDependents` and
  // `enterRecovery` reach slots in any non-idle status: a slot already moved
  // to `exited`/`verifying` was recorded on the way out, and re-recording it
  // would append a SECOND entry over the same log slice — doubling that
  // issue's tokens in `sched stats`, the exact number-fabrication this work
  // exists to eliminate. A slot that never spawned (`assigned`/`starting`,
  // `spawned_at` still null) is worse: it would read from offset 0 and
  // re-attribute every prior dispatch's tokens to a phantom run.
  if (slot.status !== 'running' || slot.spawned_at === null) {
    journal(ctx, 'run-log-skipped', unit, {
      reason: slot.spawned_at === null ? 'never-spawned' : `already-recorded-${slot.status}`,
      slot: slot.id,
    });
    return NO_DISPATCH_SIGNALS;
  }

  const issue = issueOfUnit(unit);
  const entry = issue === null ? undefined : findEntry(state, issue);
  if (issue === null || !entry) {
    // Left the queue already, or a batch unit (#464 non-goal: only issue:<n>
    // units are dispatched) — nothing to attribute the run to. Journaled so
    // an operator sees WHY a dispatch produced no runs.jsonl entry, rather
    // than a silent gap next to `exit-detected`.
    journal(ctx, 'run-log-skipped', unit, {
      reason: issue === null ? 'not-an-issue-unit' : 'entry-gone',
    });
    return NO_DISPATCH_SIGNALS;
  }

  // Report slots ride the same tier the cycle escalation ladder set at
  // dispatch time, EXCEPT `entry.tier` is deliberately not updated for a
  // report redispatch (`enterRecovery`'s `if (!report)` guard) — mirror the
  // spawn-side branch (`spawnReportAgent`) or a report slot's tier/model
  // here would silently disagree with what was actually spawned.
  const tier = isReportSlot(slot) ? (reportTierFor(slot.recoveries) ?? entry.tier) : entry.tier;
  // #527: the tier's OWN resolved command/model — not the global
  // dispatch.command/tierModels — so a mixed agent-CLI ladder's runs.jsonl
  // entry (AC3) matches what was actually spawned for this dispatch.
  const dispatch = resolveProfiledDispatch(ctx.config, entry.dispatch_profile);
  const { cmd, model } = resolveTierSpawn(dispatch, tier, issue);
  // #524: read only THIS dispatch's slice — see `dispatchLogSlice`.
  const { logFile, offset, content: logContent } = dispatchLogSlice(ctx, slot, unit);

  const runEntry = buildSchedRunLogEntry({
    unit,
    role: slot.role,
    cmd0: cmd[0],
    cmd,
    logContent,
    spawnedAt: slot.spawned_at,
    completedAt: ctx.deps.now(),
    configuredModel: model,
    cwd: ctx.deps.repoDir,
    tier,
  });

  finalizeRunLogEntry(
    runEntry,
    logContent,
    ctx.deps.homeDir,
    (event, extra) => journal(ctx, event, unit, extra),
    { log: logFile, offset }
  );

  // #591: the last tool this dispatch called, so an unverified exit attributes to a
  // concrete cause (e.g. `Monitor`) without opening the transcript — see `enterRecovery`.
  // #629: whether this SAME dispatch was a confirmed provider API error — see
  // `completeUnitOrRecover`. #683 AC3: whether it ended because a fence told it to —
  // `run` names the trail run id the fence check must have answered to; with no run
  // known, no fence-abort evidence can be this dispatch's own and the parse is skipped.
  // #685: whether it ended with the announce-then-exit signature (clean exit whose
  // final message announces a wait) — the `announced-wait` classification's input.
  const fenceRun = run !== '' ? run : (slot.run_id ?? '');
  return {
    lastTool: parseLastToolUse(logContent),
    hasUsage: hasTokenUsage(runEntry),
    hasAgentOutput:
      logContent
        ?.split('\n')
        .some((line) => line.trim() !== '' && !line.includes('"type":"sched-dispatch"')) ?? false,
    apiError: parseDispatchApiError(logContent),
    fenceAbort: parseFenceAbort(logContent, fenceRun),
    announcedWait: parseAnnouncedWait(logContent),
  };
}

/** Reconcile one running slot against its polled ground truth. */
function reconcileRunning(
  ctx: TickCtx,
  state: SchedState,
  slot: SlotEntry,
  truth: UnitTruth,
  unit: string
): SchedState {
  const now = ctx.deps.now();

  // An interrupted stall kill is not an ordinary agent exit. Recheck
  // reachability, completion and progress before retrying the recovery.
  // Orphaned pid after a sched restart, or a normally-exited agent: the exit
  // is DETECTED, never trusted as completion (AC2/AC3).
  if (
    !slot.stall_pending &&
    slot.pid !== null &&
    !ctx.deps.spawnDeps.isAlive(slot.pid, slot.pid_start ?? undefined)
  ) {
    journal(ctx, 'exit-detected', unit, { pid: slot.pid, slot: slot.id });
    // #683 AC1: the owning run just ended — release its fence here, BEFORE the
    // classification below decides between completion and a (re-fencing) recovery, so
    // no path can leave a dead run's fence governing the trail. A recovery re-fences
    // at gen+1 right after, which dominates the released generation as before.
    releaseFenceOnExit(ctx, unit, issueOfUnit(unit) ?? 0, slot);
    // #683 AC3: the defer classification must recognize THIS dispatch's own
    // checkpoint output. A gen>0 takeover's slot carries its fence's run_id; a
    // gen-0 dispatch (re-enqueued fresh, fenced out by an earlier recovery —
    // the #4153 shape) carries none, so the trail's current run — the run id
    // the checkpoint instruction tells every dispatch to check under — is the
    // match key. Wrong-run markers never match (docs quote historical ids),
    // which is what keeps the classification unfakeable by read text alone.
    const signals = recordDispatchRunLog(ctx, state, slot, unit, truth.milestone?.run ?? '');
    const exited = transitionSlot(state, slot.id, 'exited', {}, now);
    return completeUnitOrRecover(ctx, exited, unit, truth, 'verify-complete', signals);
  }

  // The milestone poll FAILED (gh outage, missing binary) — unreachable is NOT
  // known-absent (decision 2, option A): stall and advance decisions pause for
  // this unit until truth returns. The dead-pid rail above still ran — local
  // truth needs no network.
  if (!truth.reachable) {
    return journalConditionIfDue(ctx, state, unit, 'ground-truth-unreachable', 'poll-unreachable', {
      slot: slot.id,
      detail: 'stall/advance decisions paused until truth returns',
    });
  }
  // #632: truth answered this tick — any unreachable streak recorded against
  // a PREVIOUS tick is over.
  // Named for what it holds — a SchedState with the streak cleared — not for
  // `truth.reachable`, the boolean five lines up.
  const cleared = clearCondition(state, unit, 'ground-truth-unreachable', now);

  // Ground truth says the unit is DONE while the agent still holds the slot —
  // externally-advanced state (AC3): reclaim the slot, kill the leftover agent.
  // A parked milestone is deliberately NOT an advance: a detached run parks
  // and stops — the watcher owns the tail (#468); the exit/stall rails take
  // the agent from here.
  const closedSignal = effectiveClosedSignal(slot, truth);
  // #575: `slot.spawned_at` fences a `report/done` milestone to THIS dispatch
  // — a re-enqueued issue's PREVIOUS run's report milestone must not read as
  // "complete" the moment the fresh agent's first tick polls it.
  const verifiedComplete = isVerifiedComplete(truth.milestone, closedSignal, slot.spawned_at);
  // Threaded, not discarded: the once-per-dispatch marker lives in the state
  // this returns.
  const marked = journalStaleMilestoneIfIgnored(
    ctx,
    cleared,
    unit,
    slot,
    truth,
    verifiedComplete,
    closedSignal
  );
  if (verifiedComplete && !isParkedMilestone(truth.milestone)) {
    killUnitAgent(ctx, marked, unit);
    // The agent was still alive (that's what "externally-advanced" means) —
    // log it here too, or an external-advance dispatch would never get a
    // runs.jsonl entry at all (it never takes the dead-pid branch above).
    if (slot.stall_pending !== 'recorded') recordDispatchRunLog(ctx, marked, slot, unit);
    const exited = transitionSlot(marked, slot.id, 'exited', {}, now);
    return completeUnitOrRecover(ctx, exited, unit, truth, 'external-advance');
  }

  const progress = applyProgressSignals(ctx, marked, slot, truth, unit);
  if (progress.progressed) return progress.state;

  // No progress: the stall timer (AC4). The phase now IN FLIGHT is the last
  // milestone's `next=`, not `slot.phase` — `slot.phase` is set to
  // `truth.milestone.phase`, which names the phase that just COMPLETED, so
  // using it directly would apply a phase's timeout allowance to the phase
  // AFTER it (#495). Falls back to `slot.phase` (set to 'gate' at spawn,
  // 'report' for a report agent) for the brief window before any milestone
  // has posted.
  const activePhase = effectivePhase(slot, truth.milestone, unit, now);
  // A takeover that has posted NOTHING since it was fenced in gets the short fence
  // window instead of the phase's full allowance (#504 AC4) — a takeover can die on its
  // own first breath, and waiting out an `implement`-length timeout to notice wastes the
  // time the redispatch was meant to save.
  const stallTimeoutMs = stallTimeoutForSlot(ctx.dispatch, activePhase, slot.fenced_at);
  if (msSinceLastProgress(slot, now) >= stallTimeoutMs) {
    // Only inspect bounded dispatch output at the deadline. The actual
    // completion time, never the time of this poll, anchors any extension.
    const work =
      slot.fenced_at === null && slot.log_offset_at_spawn != null
        ? latestWork(dispatchLogSlice(ctx, slot, unit, 512 * 1024).content, activePhase, slot, now)
        : null;
    if (work) {
      const at = new Date(work.at).toISOString();
      journal(ctx, 'progress', unit, {
        slot: slot.id,
        detail: work.kind,
        active_phase: activePhase,
        stall_timeout_ms: stallTimeoutMs,
        last_progress_at: at,
      });
      progress.state = patchSlot(
        progress.state,
        slot.id,
        { last_progress_at: at, work_counts: work.counts },
        now
      );
      if (now.getTime() - work.at < stallTimeoutMs) return progress.state;
    }
    return enterRecovery(ctx, progress.state, unit, 'stalled', 'stall', truth, {
      active_phase: activePhase,
      stall_timeout_ms: stallTimeoutMs,
      // #684 AC3: record what the verdict checked, so a false stall is
      // diagnosable from the journal alone — `last_head: null` here is the
      // signature of a slot whose pushed-commit signal never had a head to
      // compare (the issue:4156 failure), distinguishable from a head that
      // was observed and simply had not moved.
      last_milestone_at: truth.milestone?.at ?? null,
      last_head: slot.last_head,
      decision_head: truth.head,
      ...(slot.fenced_at !== null ? { fenced_at: slot.fenced_at } : {}),
    });
  }
  return progress.state;
}

/**
 * Record one dispatch outcome against the cross-unit `suspect-dispatch`
 * signal (#505). `suspect === false` (a verified completion, or an
 * unverified exit that took at least `SUSPECT_DISPATCH_WINDOW_MS`) resets
 * the streak — that dispatch clearly ran for real, so whatever caused an
 * earlier suspect exit isn't an ongoing wall. `suspect === true` journals
 * `suspect-dispatch`; a repeat from the SAME unit updates bookkeeping only
 * (one flaky unit isn't cross-unit correlation), while a DIFFERENT unit
 * increments the streak and, at `DISPATCH_UNHEALTHY_THRESHOLD`, pauses new
 * assignments exactly like `sched pause` — already-live slots are untouched,
 * only `computeAssignments` stops filling idle ones. The per-unit ladder
 * this accompanies (`enterRecovery`) is never altered by this function.
 */
function recordDispatchOutcome(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  slot: SlotEntry,
  suspect: boolean
): SchedState {
  if (!suspect) {
    if (state.consecutive_suspect_dispatches === 0 && state.last_suspect_dispatch_unit === null) {
      return state;
    }
    return { ...state, consecutive_suspect_dispatches: 0, last_suspect_dispatch_unit: null };
  }

  journal(ctx, 'suspect-dispatch', unit, {
    slot: slot.id,
    detail: `exit within ${SUSPECT_DISPATCH_WINDOW_MS}ms of last progress, unverified`,
  });

  const previousUnit = state.last_suspect_dispatch_unit;
  if (previousUnit === unit) {
    return state;
  }

  const count = state.consecutive_suspect_dispatches + 1;
  let next: SchedState = {
    ...state,
    consecutive_suspect_dispatches: count,
    last_suspect_dispatch_unit: unit,
  };
  if (count >= DISPATCH_UNHEALTHY_THRESHOLD && !next.paused) {
    next = setPaused(next, true, ctx.deps.now());
    // Name both units involved — the current one and the one that carried
    // the streak into it — so an operator reading `dispatch-unhealthy` in
    // isolation (without scrolling back through prior `suspect-dispatch`
    // lines) can already see the cross-unit correlation that triggered it.
    journal(ctx, 'dispatch-unhealthy', unit, {
      detail: `${count} consecutive suspect dispatches across different units (${previousUnit ?? 'unknown'} then ${unit}) — new assignments paused; \`sched resume\` once dispatch is healthy`,
    });
  }
  return next;
}

/**
 * An exited/verifying slot: verify the claimed state against ground truth
 * (AC2). Verified → complete; a ship-phase `awaiting-merge` milestone with
 * `pr=` → parked (the detached-run exit, #468); unverified → the same
 * recovery ladder as a stall. `via` distinguishes the journal's completion
 * event.
 */
function completeUnitOrRecover(
  ctx: TickCtx,
  state: SchedState,
  unit: string,
  truth: UnitTruth,
  via: 'verify-complete' | 'external-advance',
  // #591/#629: the last tool called AND whether the exit was a confirmed
  // provider API error (from `recordDispatchRunLog`'s dead-pid reading),
  // threaded through to the unverified-exit decision below. The
  // `external-advance` caller passes none — it DOES record a run log
  // (`reconcileRunning`, #524), but ground truth already confirmed
  // completion, so this path never reaches that decision and neither signal
  // has anything to attribute.
  //
  // #620: a THUNK, not a value, for the deferred `exited`/`verifying` rail — that caller
  // has no read of its own to hand over and would otherwise have to read the dispatch log
  // eagerly on every tick, including the majority that return early (ground truth
  // unreachable) or complete the unit, discarding it. The log is bounded at
  // MAX_DISPATCH_LOG_BYTES (32 MiB) and its size is set by the spawned agent, so an
  // eager read is up to 32 MiB per slot per tick for as long as an outage holds slots in
  // `verifying`. Resolved once, only on the branch that consumes it.
  dispatchSignals: DispatchSignals | (() => DispatchSignals) = NO_DISPATCH_SIGNALS
): SchedState {
  const now = ctx.deps.now();
  let next = state;
  let slot = slotOf(next, unit);
  if (slot && slot.status === 'exited') {
    next = transitionSlot(next, slot.id, 'verifying', {}, now);
    slot = slotOf(next, unit);
  }
  if (!slot || slot.status !== 'verifying') return next;

  // The poll failed — unreachable is not "unverified" (decision 2, option A):
  // hold the exit in `verifying` until truth returns, then decide. The agent
  // is already gone; no slot work is lost by waiting.
  if (!truth.reachable) {
    return journalConditionIfDue(ctx, next, unit, 'ground-truth-unreachable', 'poll-unreachable', {
      slot: slot.id,
      detail: 'exit verification paused until truth returns',
    });
  }

  const issue = issueOfUnit(unit);
  const entry = issue !== null ? findEntry(next, issue) : undefined;
  // A verified park: the agent exited having parked its PR — the watcher
  // takes the unit (AC2's "never inferred from agent exit" cut both ways:
  // the park IS the milestone, the merge is not).
  if (entry !== undefined && entry.status === 'dispatched' && isParkedMilestone(truth.milestone)) {
    // A verified park is also proof dispatch is healthy (#505/#629) — reset
    // both streaks exactly like the sibling `completeUnit` branch below, or a
    // healthy park sandwiched between two unrelated units' suspect/api-error
    // exits would be invisible to the correlation and could still tip it
    // into a false-positive pause.
    const parked = resetDispatchApiErrorStreak(recordDispatchOutcome(ctx, next, unit, slot, false));
    const pr = prOfMilestone(truth.milestone); // non-null: isParkedMilestone guarantees it
    if (pr === null) {
      // Structurally unreachable, and deliberately not silent if it ever is:
      // the slot is already in `verifying`, so an early return with nothing
      // journaled leaves it re-deciding the same way every tick, forever,
      // against an empty trail. Return the recorded state (the pre-#596 form
      // did — `parkUnit`'s internal guard returned the state it was handed),
      // not the un-recorded `next`. #632: dedup like the sibling check above
      // — same marker, but a distinct condition key (#637): this branch is
      // reached only after `truth.reachable` held, so an unreachable-poll
      // streak from the previous tick must not swallow this line.
      return journalConditionIfDue(
        ctx,
        parked,
        unit,
        'ground-truth-unreachable',
        'parked-milestone-no-pr',
        {
          slot: slot.id,
          detail: `parked milestone (run=${truth.milestone?.run ?? 'unknown'}) carries no parseable pr= key — holding in verifying`,
        }
      );
    }
    // #632: a pr= key was found — both flavors of this unit's
    // ground-truth-unreachable streak (unreachable poll, unparseable pr=)
    // are resolved.
    return parkUnit(ctx, clearCondition(parked, unit, 'ground-truth-unreachable', now), unit, pr);
  }

  // #1418: blocked only by the base branch, proven by the CLI. Same shape as a park (healthy
  // dispatch, slot freed, no retry spent); `reconcileBaseWait` resumes it.
  const waitPr = prOfMilestone(truth.milestone);
  if (
    entry?.status === 'dispatched' &&
    waitPr !== null &&
    isBaseWaitMilestone(truth.milestone, slot.spawned_at)
  ) {
    const healthy = resetDispatchApiErrorStreak(
      recordDispatchOutcome(ctx, next, unit, slot, false)
    );
    const check = truth.milestone.keys.check ?? 'unknown';
    return parkUnit(
      ctx,
      clearCondition(healthy, unit, 'ground-truth-unreachable', now),
      unit,
      waitPr,
      { detail: `waiting for the base branch: ${check} also fails there` },
      check
    );
  }

  // #632: truth answered this tick and this unit isn't stuck on the
  // missing-pr= edge above — any streak recorded against a PREVIOUS tick
  // (either flavor) is over.
  next = clearCondition(next, unit, 'ground-truth-unreachable', now);

  // #575: fence to THIS dispatch's `spawned_at` — an agent that exited having
  // posted nothing new must not read as complete against the issue's
  // PREVIOUS run's report milestone; it falls through to the recovery ladder
  // below (`unverified-exit`) instead.
  const closedSignal = effectiveClosedSignal(slot, truth);
  const verifiedComplete = isVerifiedComplete(truth.milestone, closedSignal, slot.spawned_at);
  next = journalStaleMilestoneIfIgnored(
    ctx,
    next,
    unit,
    slot,
    truth,
    verifiedComplete,
    closedSignal
  );
  if (verifiedComplete) {
    const completed = resetDispatchApiErrorStreak(
      recordDispatchOutcome(ctx, next, unit, slot, false)
    );
    return completeUnit(ctx, completed, unit, via);
  }

  const resolved = typeof dispatchSignals === 'function' ? dispatchSignals() : dispatchSignals;

  // #629: a CONFIRMED provider API error is a dispatch failure, never an
  // unverified exit — it skips `recordDispatchOutcome`'s timing-based
  // suspect check entirely (the classification is deterministic, not a
  // heuristic) and never reaches `enterRecovery`'s escalation.
  if (resolved.apiError) {
    // `journalFailure: false` — `enterRecovery` journals its own `causeEvent`
    // (`'dispatch-failure'`) with this same evidence immediately below; without
    // the flag this rail double-journals every confirmed error (#629 review).
    const recorded = recordDispatchApiError(
      (event, u, extra) => journal(ctx, event, u, extra),
      next,
      unit,
      resolved.apiError,
      { journalFailure: false, now: ctx.deps.now() }
    );
    return enterRecovery(
      ctx,
      recorded,
      unit,
      'dispatch-failure',
      dispatchApiErrorDetail(resolved.apiError),
      truth,
      dispatchApiErrorFields(resolved.apiError),
      { escalate: false }
    );
  }

  const suspect = msSinceLastProgress(slot, now) < SUSPECT_DISPATCH_WINDOW_MS;

  // #683 AC3: the dispatch's own log carries its supersession-checkpoint
  // verdict for THIS trail run — the agent checked, found an owner, and
  // stepped aside. That is a deliberate, CORRECT no-op: never an
  // `unverified-exit`, never an escalation rung. Classified deterministically
  // off the CLI's exact output (the #629 lesson — never a heuristic on exit
  // codes), recorded as a HEALTHY dispatch (no `suspect-dispatch`), and
  // redispatched at the same tier via the #629 unescalated rail — the fence
  // `enterRecovery` writes lands at the next generation and its takeover gets
  // the pid bind, so the #4153 livelock self-heals in one step instead of
  // climbing to `unverified-exit-at-strongest-tier`. Checked AFTER
  // `recordDispatchApiError`'s branch: a confirmed provider wall (num_turns 1,
  // no check output) cannot also be a defer, and its rail owns that shape.
  if (resolved.fenceAbort !== null) {
    const recorded = recordDispatchOutcome(ctx, next, unit, slot, false);
    return enterRecovery(
      ctx,
      recorded,
      unit,
      'deferred-to-owner',
      'deferred to the fence owner — deliberate supersession-checkpoint abort, no escalation rung consumed',
      truth,
      {
        fence_gen: resolved.fenceAbort.gen,
        ...(resolved.fenceAbort.takeover !== null
          ? { fence_takeover: resolved.fenceAbort.takeover }
          : {}),
      },
      { escalate: false }
    );
  }

  // #685 AC2: the announce-then-exit signature — a CLEAN exit whose final message
  // announces a wait on background work. The issue's three incidents (~$52) all
  // believed a background notification would arrive, which is true interactively and
  // false under `-p`; a capability-tier escalation misdiagnoses a recoverable wait
  // as a model failure. Classified deterministically off the dispatch's own log
  // (clean `result` event + wait announcement in the FINAL assistant text), recorded
  // as a HEALTHY dispatch (no `suspect-dispatch`), and redispatched at the same tier
  // via the #629 unescalated rail — the re-fence gives the successor the next
  // generation, so the trail's partial work is preserved and resumed (AC3), never
  // restarted. Checked AFTER the api-error rail (a provider wall's result event
  // cannot also be a clean wait announcement) and AFTER `deferred-to-owner` (the
  // checkpoint output is exact CLI evidence; prose never outranks it), and BEFORE
  // the generic `unverified-exit` fallthrough — this class IS an unverified exit,
  // just a known-recoverable one.
  if (resolved.announcedWait !== null) {
    const recorded = recordDispatchOutcome(ctx, next, unit, slot, false);
    return enterRecovery(
      ctx,
      recorded,
      unit,
      'announced-wait',
      'exited while announcing a wait on background work — same-tier redispatch, no escalation rung consumed (#685)',
      truth,
      {
        wait_signal: resolved.announcedWait.signal,
        wait_excerpt: resolved.announcedWait.excerpt,
      },
      { escalate: false }
    );
  }

  // A process that emitted neither model usage nor a new milestone is not
  // evidence that a stronger tier is needed. Dispatch preambles and other
  // non-usage output are common when an operator stops an agent early.
  const hasMilestoneProgress =
    truth.milestone !== null &&
    slot.spawned_at !== null &&
    Date.parse(truth.milestone.at) <= ctx.deps.now().getTime() &&
    Date.parse(truth.milestone.at) > Date.parse(slot.spawned_at);
  const progressed =
    // Explicit incomplete-work policy: require evidence of work before
    // escalating. Missing logs and process death alone are not evidence.
    resolved.hasUsage || resolved.lastTool !== null || hasMilestoneProgress;
  next = recordDispatchOutcome(ctx, next, unit, slot, suspect);
  return enterRecovery(
    ctx,
    next,
    unit,
    'verify-incomplete',
    'unverified-exit',
    truth,
    {
      observed: truth.milestone
        ? `milestone ${truth.milestone.phase}/${truth.milestone.status}; closed=${truth.closed}`
        : `no milestone; closed=${truth.closed}`,
      // #591: attributes the unverified exit to a concrete cause (e.g. `Monitor`)
      // without opening the transcript. Omitted when the log yielded no tool_use.
      ...(resolved.lastTool !== null ? { last_tool: resolved.lastTool } : {}),
    },
    { escalate: progressed }
  );
}

/**
 * The stale-closed guard shared by every slot rail that would spawn a fresh
 * agent (#776 `recovering`, #778 `assigned`). Returns the state to keep (the
 * unit must NOT be spawned this tick) or `null` when the spawn may proceed.
 *
 * The flag is sticky and the slot stays held: releasing it is an operator
 * decision (`sched stop --issue N`), which `sched status` names. `truth.closed`
 * is false when gh is unreachable, so an unreachable poll never flags a unit
 * (no work is killed on a network blip) — and an already-flagged unit stays
 * held without any read, so a blip cannot un-hold it either.
 */
function holdIfIssueClosed(
  ctx: TickCtx,
  state: SchedState,
  slot: SlotEntry,
  unit: string,
  truth: UnitTruth
): SchedState | null {
  const issue = issueOfUnit(unit);
  const entry = issue === null ? undefined : findEntry(state, issue);
  if (!entry || issue === null || isReportSlot(slot)) return null;
  if (entry.stale_closed_at !== null) return state;
  if (!truth.closed) return null;
  const now = ctx.deps.now();
  journal(ctx, 'stale-closed', unit, {
    slot: slot.id,
    detail: `issue #${issue} is closed — recovery will not re-dispatch it; release the slot with \`sched stop --issue ${issue}\``,
  });
  // Not an activity bump: `updated_at` keeps meaning "last state change".
  return patchEntry(state, issue, { stale_closed_at: now.toISOString() }, now, false);
}

/** Re-attach or spawn a slot left `assigned` by a crash between assign and spawn. */
function reconcileAssigned(
  ctx: TickCtx,
  state: SchedState,
  slot: SlotEntry,
  unit: string,
  truth: UnitTruth
): SchedState {
  if (slot.pid !== null && ctx.deps.spawnDeps.isAlive(slot.pid)) {
    // Crash after spawn, before the running transition: re-attach by pid.
    journal(ctx, 'orphan-pid', unit, {
      pid: slot.pid,
      slot: slot.id,
      detail: 're-attached after restart',
    });
    return transitionSlot(state, slot.id, 'running', {}, ctx.deps.now());
  }
  // #778: never spawn fresh for an issue that is closed on GitHub. Same model
  // as `reconcileRecovering` (#776): flag, journal, hold the slot.
  const held = holdIfIssueClosed(ctx, state, slot, unit, truth);
  if (held !== null) return held;
  if (state.paused) return state;
  journal(ctx, 'assigned', unit, { slot: slot.id, detail: 'crash-recovery spawn' });
  return spawnUnit(ctx, state, unit);
}

/** Reconcile a `recovering` slot: respawn with the escalated tier. */
function reconcileRecovering(
  ctx: TickCtx,
  state: SchedState,
  slot: SlotEntry,
  truth: UnitTruth,
  unit: string
): SchedState {
  // #776: never re-dispatch a unit whose issue is closed. Checked BEFORE the
  // pause guard so a paused scheduler still flags it (the incident shape:
  // paused for days with a recovering slot on an issue shipped elsewhere —
  // `sched resume` would have re-run finished work).
  const held = holdIfIssueClosed(ctx, state, slot, unit, truth);
  if (held !== null) return held;
  // #629: while paused, do not resume a `recovering` slot's respawn — this is
  // the crash-recovery rail (a sched restart caught a slot between
  // `enterRecovery`'s transition and its own `spawnUnit` call, OR `enterRecovery`
  // itself deliberately parked an unescalated redispatch here, see its own
  // pause check). Either way, `sched resume` is what lets the tick loop reach
  // this function again and actually respawn.
  if (state.paused || ctx.deps.stopRequested?.()) return state;
  return spawnUnit(ctx, state, unit);
}

// --- Tick phases ---

/** Phase 1: reconcile every existing slot against its polled ground truth. */
function reconcileSlots(
  ctx: TickCtx,
  state: SchedState,
  polled: Map<string, UnitTruth>
): SchedState {
  let next = state;
  for (const slot of state.slots) {
    const unit = slot.unit;
    if (unit === null) continue;
    // Batch slots (#523) are reconciled entirely by `runBatchTick` — this loop
    // is issue-dispatch-specific (`pollUnits` never polls a `batch:<id>` unit,
    // since `issueOfUnit` returns null for it), and falling through to the
    // synthetic default truth below would read a batch's live agent as
    // ground-truth-unreachable and kill it out from under the batch pass.
    if (issueOfUnit(unit) === null) continue;
    // #776: `pollUnits` polls every unflagged `recovering` cycle slot, so the
    // `closed: false` default below only ever reaches one the poll snapshot
    // did not see (the single engine lease makes that a same-tick race, not a
    // steady state) — the stale-closed guard then catches it next tick.
    let truth: UnitTruth = polled.get(unit) ?? {
      reachable: true,
      milestone: null,
      closed: false,
      head: null,
      branch: null,
    };
    const owner = truth.milestone && RUN_ID_FOR_ISSUE_RE.exec(truth.milestone.run);
    if (owner && Number(owner[1]) !== issueOfUnit(unit))
      truth = { ...truth, milestone: null, rejectedRun: owner[0] };
    switch (slot.status) {
      case 'assigned':
        next = reconcileAssigned(ctx, next, slot, unit, truth);
        break;
      case 'running':
        next = reconcileRunning(ctx, next, slot, truth, unit);
        break;
      case 'exited':
      case 'verifying':
        // #620: this branch is reached on a LATER tick than the one that
        // detected the dead pid whenever the first attempt's ground truth
        // was unreachable (`completeUnitOrRecover` returns early in that
        // case, before consuming the lastTool `reconcileRunning` already
        // read). Re-read it here rather than losing it — the log itself is
        // static once the agent has exited, so this always agrees with
        // whatever `reconcileRunning` saw. Passed as a thunk so the read
        // happens only on the tick that actually reaches the unverified-exit
        // decision, not on every tick an outage holds the slot here.
        next = completeUnitOrRecover(ctx, next, unit, truth, 'verify-complete', () =>
          readDispatchSignalsForSlot(ctx, next, slot, unit, truth.milestone?.run ?? '')
        );
        break;
      case 'recovering':
        next = reconcileRecovering(ctx, next, slot, truth, unit);
        break;
      default:
        break;
    }
  }
  return next;
}

/** Phase 2: self-heal orphaned dispatches (crash between the entry and slot transitions). */
function requeueOrphanedDispatches(ctx: TickCtx, state: SchedState): SchedState {
  const held = new Set(state.slots.map((s) => s.unit).filter((u): u is string => u !== null));
  let next = state;
  for (const entry of state.entries) {
    if (entry.status !== 'dispatched' || held.has(`issue:${entry.issue}`)) continue;
    const now = ctx.deps.now();
    next = transitionIssue(next, entry.issue, 'blocked', { reason: 'orphaned-dispatch' }, now);
    // #633: same rule as `requeueMember` — a requeue is a fresh attempt, so a
    // dedup streak recorded against the PREVIOUS dispatch must not suppress
    // that condition's first occurrence on this one. Without it, a crash
    // during an outage leaves `ground_truth_unreachable_ticks` mid-streak and
    // the redispatched unit stays silent until the next re-announcement.
    next = transitionIssue(
      next,
      entry.issue,
      'queued',
      {
        reason: null,
        ...CLEARED_ENTRY_DEDUP_MARKERS,
        // #778: a stale-closed flag survives the requeue — clearing it would
        // let one unreachable-gh tick re-dispatch a shipped issue. Unflagged
        // orphans are read by `pollClosed` and flagged in the dispatch pass.
        stale_closed_at: entry.stale_closed_at,
        stale_closed_ticks: entry.stale_closed_ticks,
      },
      now
    );
    journal(ctx, 'requeued', `issue:${entry.issue}`, {
      detail: 'orphaned dispatch requeued after restart',
    });
  }
  return next;
}

/**
 * The PR watcher's decision pass (#468): apply polled PR truths to parked
 * entries. Merge acceptance (AC1) requires state MERGED AND mergedAt non-null
 * AND the issue closed — never an agent exit. Failure states (AC3) fail the
 * unit and block transitive dependents; the engine never merges anything
 * itself. `shipped` (not `parked`) is what unblocks dependents (AC4).
 *
 * Entries are re-read fresh each iteration: a mid-loop failure blocks OTHER
 * parked entries (transitive dependents), and acting on a stale snapshot
 * would drive an already-blocked entry through `parked → shipped`.
 */
function reconcileParked(ctx: TickCtx, state: SchedState, prPoll: PrPoll): SchedState {
  if (!prPoll.ran) return state;
  let next: SchedState = { ...state, last_pr_poll_at: ctx.deps.now().toISOString() };

  const parkedIssues = state.entries
    .filter((e) => e.status === 'parked' && e.pr !== null)
    .map((e) => e.issue);

  for (const issue of parkedIssues) {
    const entry = findEntry(next, issue);
    if (!entry || entry.status !== 'parked' || entry.pr === null) continue; // blocked mid-loop
    const unit = `issue:${issue}`;
    const truth = prPoll.truths.get(issue);
    if (truth === undefined) {
      if (!prPoll.truths.has(issue)) {
        continue; // parked AFTER the poll ran (this tick) — next cadence picks it up
      }
      next = journalConditionIfDue(ctx, next, unit, 'ground-truth-unreachable', 'pr-watch-paused', {
        detail: 'pr watch paused until truth returns',
      });
      continue;
    }
    // #632: truth answered this tick — any unreachable streak recorded
    // against a PREVIOUS tick is over.
    next = clearCondition(next, unit, 'ground-truth-unreachable', ctx.deps.now());

    const failWatch = (reason: string): SchedState => {
      journal(ctx, 'pr-watch-failed', unit, { reason, pr: entry.pr });
      // #632: the watch is ending (terminal failure) — no more "waiting".
      return clearCondition(
        failUnit(ctx, next, unit, reason),
        unit,
        'pr-watch-waiting',
        ctx.deps.now()
      );
    };

    // #501: MERGED is checked FIRST, before any failure rail. A PR that is
    // genuinely merged is merged regardless of a leftover `auto-merge-blocked`
    // label (GitHub does not clear labels on merge) or a `mergeable` snapshot
    // that hasn't caught up yet — checking `blocked`/`CONFLICTING` first would
    // fail a unit whose work already shipped, only to have
    // `reconcileStaleFailedParks` immediately re-reconcile it later that same
    // tick, after `blockTransitiveDependents` had already wedged its
    // dependents on a "failure" that was never real.
    if (isPrMerged(truth)) {
      // AC1: the issue must ALSO be closed (a merged PR auto-closes it) —
      // until GitHub propagates, the unit stays parked and keeps watching.
      if (prPoll.closed.get(issue) !== true) {
        next = journalConditionIfDue(ctx, next, unit, 'pr-watch-waiting', null, {
          pr: entry.pr,
          mergedAt: truth.mergedAt,
          detail: 'merge seen but issue not closed — keep watching',
        });
        continue;
      }
      next = transitionIssue(next, issue, 'shipped', { reason: null }, ctx.deps.now());
      next = clearCondition(next, unit, 'pr-watch-waiting', ctx.deps.now());
      journal(ctx, 'merge-accepted', unit, { pr: entry.pr, mergedAt: truth.mergedAt });
      ctx.result.mergeAccepted.push(unit);
      continue;
    }
    // #1418: a PR waiting for its base is expected to be red, conflicting or without a merger;
    // resuming it is what deals with those. Only its end (merged above, closed below) counts.
    if (isBaseWaiting(entry) && truth.state !== 'CLOSED') {
      next = clearCondition(next, unit, 'pr-watch-waiting', ctx.deps.now());
      continue;
    }
    if (truth.blocked) {
      next = failWatch(AUTO_MERGE_BLOCKED_REASON);
      continue;
    }
    if (truth.mergeable === 'CONFLICTING') {
      next = failWatch('pr-conflicting');
      continue;
    }
    if (truth.state === 'CLOSED' && truth.mergedAt === null) {
      next = failWatch('pr-closed-unmerged');
    } else if (parkedWithoutMerger(truth, ctx.mechanism)) {
      // #887: parked on a label nothing acts on — GitHub holds no auto-merge request and no
      // watcher exists. sched's watch only waits, so once this has persisted past the grace
      // window (marker keyed by PR number, so a re-park on another PR starts fresh), block.
      const now = ctx.deps.now();
      const step = advanceNoMergeMechanism(entry.no_merge_mechanism_since, entry.pr, now);
      if (step.due) {
        next = failWatch(NO_MERGE_MECHANISM_REASON);
      } else if (step.arm !== null) {
        next = patchEntry(next, issue, { no_merge_mechanism_since: step.arm }, now, false);
      }
    } else {
      if (entry.no_merge_mechanism_since != null) {
        next = patchEntry(next, issue, { no_merge_mechanism_since: null }, ctx.deps.now(), false);
      }
      // OPEN (or mergeable UNKNOWN) — keep watching. #632: this tick's truth
      // is NOT "merge seen but not closed", so a waiting streak from an
      // earlier tick's merge-then-reverted flicker is over.
      next = clearCondition(next, unit, 'pr-watch-waiting', ctx.deps.now());
    }
  }
  return next;
}

/**
 * Act on one base-wait check (#1418). `ready` puts the unit back in the queue, so it resumes
 * through the ordinary dispatch, hard-block label gate included. A merged or closed PR is left
 * to `reconcileParked`, which owns those outcomes. `none` (someone is running it by hand)
 * keeps the wait: the PR watch sees a merge, and a new base failure is noticed.
 */
function reconcileBaseWait(ctx: TickCtx, state: SchedState, poll: BaseWaitPoll | null): SchedState {
  if (poll === null) return state;
  const entry = findEntry(state, poll.issue);
  if (!entry || !isBaseWaiting(entry)) return state; // changed since the poll
  const unit = `issue:${poll.issue}`;
  const now = ctx.deps.now();
  const { check } = poll;
  const pr = entry.pr ?? undefined;

  if (check?.verdict === 'ready') {
    journal(ctx, 'requeued', unit, {
      detail: `base branch recovered, resuming at ship: ${check.reason}`,
      pr,
    });
    return transitionIssue(
      state,
      poll.issue,
      'queued',
      { reason: null, ...CLEARED_ENTRY_DEDUP_MARKERS },
      now
    );
  }
  const answered = check !== undefined && check.verdict !== 'unknown';
  const why = check?.reason ?? 'the check failed or timed out; see the engine log';
  const giveUp = BASE_WAIT_GIVE_UP_MS + BASE_WAIT_TELL_MS;
  const over =
    check?.verdict === 'expired' ||
    poll.overdue === 'told' ||
    (poll.overdue === 'not-told' && now.getTime() - Date.parse(entry.updated_at) > giveUp);
  if (over) {
    const untold = poll.overdue === 'not-told' ? '; the issue could not be told' : '';
    journal(ctx, 'pr-watch-failed', unit, {
      reason: BASE_WAIT_EXPIRED_REASON,
      detail: `${why}${untold}`,
      pr,
    });
    return failUnit(ctx, state, unit, BASE_WAIT_EXPIRED_REASON);
  }
  const unanswered = answered ? 0 : (entry.base_wait_unanswered ?? 0) + 1;
  // Its own streak: the PR watch clears the shared `ground-truth-unreachable` marker whenever
  // it gets an answer, which would journal every one of these.
  if (unanswered % JOURNAL_DEDUP_REANNOUNCE_TICKS === 1) {
    journal(ctx, 'ground-truth-unreachable', unit, {
      condition: 'base-wait-unanswered',
      detail: `base-wait check gave no answer (${unanswered} in a row): ${why}`,
    });
  }
  return patchEntry(
    state,
    poll.issue,
    { base_wait_checked_at: now.toISOString(), base_wait_unanswered: unanswered },
    now,
    false
  );
}

/**
 * #501: reconcile `failed` entries whose PR later merged after an operator
 * manually re-queued it (removed `auto-merge-blocked`, re-added
 * `auto-merge`) — outside the engine's own watch, since `reconcileParked`
 * stops watching an entry the instant it leaves `parked`, including into
 * `failed`. Flips it to `shipped` so `sched status` and `dispatchReportAgents`
 * treat it exactly like a normally-watched merge, and unblocks dependents
 * wedged on the original (now-reversed) failure; ground truth comes from
 * `pollParkedPrs`, which this piggybacks — no separate poll pass, though each
 * watched entry still costs its own `gh pr view`/`gh issue view`.
 *
 * #686: deliberately reason-AGNOSTIC (see `isStaleFailedPark`) — ground truth
 * beats the ledger for any stale verdict. Only the entry set
 * `isStaleFailedPark` returns is eligible: a `failed` entry without a PR, or
 * one whose failure sat past `STALE_RECONCILE_WINDOW_MS`, is never touched.
 */
function reconcileStaleFailedParks(ctx: TickCtx, state: SchedState, prPoll: PrPoll): SchedState {
  if (!prPoll.ran) return state;
  let next: SchedState = state;
  const nowMs = ctx.deps.now().getTime();

  const staleFailed = state.entries.filter((e) => isStaleFailedPark(e, nowMs)).map((e) => e.issue);

  for (const issue of staleFailed) {
    const entry = findEntry(next, issue);
    if (!entry || !isStaleFailedPark(entry, nowMs)) continue; // reconciled or expired mid-loop
    const unit = `issue:${issue}`;
    const truth = prPoll.truths.get(issue);
    if (truth === undefined) {
      if (!prPoll.truths.has(issue)) {
        continue; // failed AFTER the poll ran this tick — next cadence picks it up
      }
      next = journalConditionIfDue(
        ctx,
        next,
        unit,
        'ground-truth-unreachable',
        'stale-failure-paused',
        {
          detail: 'stale-failure reconcile paused until truth returns',
        }
      );
      continue;
    }
    // #632: truth answered this tick — any unreachable streak recorded
    // against a PREVIOUS tick is over.
    next = clearCondition(next, unit, 'ground-truth-unreachable', ctx.deps.now());

    if (!isPrMerged(truth)) {
      // Still blocked/open/conflicting — stays failed. #632: not "merge seen
      // but not closed" either, so a waiting streak from an earlier tick's
      // merge-then-reverted flicker is over.
      next = clearCondition(next, unit, 'pr-watch-waiting', ctx.deps.now());
      continue;
    }

    if (prPoll.closed.get(issue) !== true) {
      next = journalConditionIfDue(ctx, next, unit, 'pr-watch-waiting', null, {
        pr: entry.pr,
        mergedAt: truth.mergedAt,
        reason: entry.reason,
        detail: 'stale-failed PR merged but the issue is still open — keep watching',
      });
      continue;
    }

    const failedAt = entry.updated_at;
    next = transitionIssue(next, issue, 'shipped', { reason: null }, ctx.deps.now());
    next = clearCondition(next, unit, 'pr-watch-waiting', ctx.deps.now());
    journal(ctx, 'stale-failure-reconciled', unit, {
      pr: entry.pr,
      mergedAt: truth.mergedAt,
      reason: entry.reason,
      failedAt,
      detail: `PR #${entry.pr} is MERGED and the issue is closed — ledger reconciled failed (reason: ${entry.reason}) to shipped (failed at ${failedAt}); teardown and report will now dispatch`,
    });
    ctx.result.staleReconciled.push(unit);

    const unblocked = unblockDependentsOf(ctx, next, issue);
    next = unblocked.state;
    ctx.result.dependentsUnblocked.push(...unblocked.units);
  }
  return next;
}

/**
 * #501: undo `blockTransitiveDependents` for a unit that turned out to have
 * shipped after all. `blockTransitiveDependents` stamps EVERY entry in the
 * transitive closure with the same `dep-failed:<issue>` reason (never a
 * more-specific one per level), so matching that one string recovers the
 * whole closure without re-walking the dependency graph. A `slot`-mode
 * dependent returns to `waiting` (its batch rail), a `full`-mode one to
 * `queued` — both are already-legal edges out of `blocked`.
 */
function unblockDependentsOf(
  ctx: TickCtx,
  state: SchedState,
  issue: number
): { state: SchedState; units: string[] } {
  const depReason = `dep-failed:${issue}`;
  const now = ctx.deps.now();
  let next = state;
  const units: string[] = [];
  for (const entry of state.entries) {
    if (entry.status !== 'blocked' || entry.reason !== depReason) continue;
    const to = entry.mode === 'slot' ? 'waiting' : 'queued';
    next = transitionIssue(next, entry.issue, to, { reason: null }, now);
    const unit = `issue:${entry.issue}`;
    journal(ctx, 'stale-failure-reconciled', unit, {
      detail: `dependency #${issue} actually merged — unblocked from ${depReason}`,
    });
    units.push(unit);
  }
  return { state: next, units };
}

/**
 * Dispatch report agents for merged units whose teardown is recorded (#468
 * AC2): shipped + pr + cleanup + no live slot + free capacity → a slot is
 * assigned (phase AND role `report` — #500) and a mechanical-tier agent
 * spawned with the report prompt. Reports run BEFORE queue refill — a cheap
 * report never queues behind long full-cycle runs. A unit waiting for
 * capacity consumes zero slots (AC5) and is surfaced via `result.reportWaiting`.
 * When `state.paused`, dispatches nothing (#505) — a report agent is a NEW
 * assignment into an idle slot exactly like a fresh full-cycle dispatch, so
 * it rides the same quota/auth wall a dispatch-health (or manual `sched
 * pause`) pause exists to stop; waiting reports still count toward
 * `reportWaiting` so the pause's effect stays visible.
 */
function dispatchReportAgents(ctx: TickCtx, state: SchedState, config: SchedConfig): SchedState {
  if (state.paused) {
    ctx.result.reportWaiting = state.entries.filter(
      (e) =>
        e.status === 'shipped' &&
        e.pr !== null &&
        e.cleanup !== null &&
        slotOf(state, `issue:${e.issue}`) === undefined
    ).length;
    return state;
  }
  let next = state;
  for (const entry of state.entries) {
    if (entry.status !== 'shipped' || entry.pr === null || entry.cleanup === null) continue;
    const unit = `issue:${entry.issue}`;
    if (slotOf(next, unit) !== undefined) continue; // a slot already holds the unit

    if (freeCapacity(next, config) === 0) {
      // Full — the report waits (zero slots consumed). Count what is waiting
      // so the wait is visible, then stop scanning.
      ctx.result.reportWaiting = state.entries.filter(
        (e) =>
          e.status === 'shipped' &&
          e.pr !== null &&
          e.cleanup !== null &&
          slotOf(next, `issue:${e.issue}`) === undefined
      ).length;
      break;
    }

    const now = ctx.deps.now();
    const assigned = assignToIdleSlot(next, unit, 'report', now, 'report');
    next = assigned.state;
    journal(ctx, 'assigned', unit, { slot: assigned.slotId, detail: 'report agent' });
    journal(ctx, 'report-dispatched', unit, {
      slot: assigned.slotId,
      pr: entry.pr,
      cleanup: entry.cleanup,
    });
    ctx.result.reportDispatched.push(unit);
    next = spawnReportAgent(ctx, next, unit);
  }
  return next;
}

/**
 * Run the teardown script for one merged unit OUTSIDE the state lock (#468
 * AC2). Returns `'unreachable'` when teardown must be retried next tick
 * (setup info unreachable — a transient outage, never a failure); the caller
 * journals it through the dedup idiom in its second lock pass (#636), since
 * this function has no `SchedState` to patch.
 */
function runTeardownFor(deps: EngineDeps, issue: number): TeardownResult | 'unreachable' {
  const info = deps.groundTruth.setupInfo(issue);
  if (info === undefined) return 'unreachable';
  if (info === null) {
    return {
      cleanup: 'failed-missing-setup-info',
      detail: 'no setup milestone with worktree= found on the issue',
    };
  }
  return runTeardown(deps.teardownExec, deps.repoDir, info);
}

/** Phase 3: refill — every freed slot is filled in THIS tick (AC5). */
function dispatchAssignments(
  ctx: TickCtx,
  state: SchedState,
  config: SchedConfig,
  labelVerifiedIssues: ReadonlySet<number>,
  closedPoll: ReadonlyMap<number, boolean>
): SchedState {
  const now = ctx.deps.now();
  // #544: `pollLabels` reads only the first `max_slots` runnable units — the
  // ceiling on what this pass can place — which keeps the per-tick `gh` cost
  // proportional to the SLOT count instead of the backlog. That cap is exact
  // while nothing is blocked: `freeCapacity <= max_slots`, and blocking
  // nothing preserves the candidate order, so every unit placed below was
  // read. The moment this tick DID block something, the cap stops being
  // exact — a unit that sat outside the read window slides into range unread
  // — so those unverified units are deferred for one tick rather than
  // dispatched on stale information. They are inside the next tick's read
  // window, so the cost is one tick of latency in the rare labelled case, and
  // nothing at all in the common one (#525 AC5's same-tick refill is
  // untouched when no label moved).
  const exclude =
    ctx.result.labelBlocked.length > 0
      ? new Set(
          state.entries
            .filter((entry) => !labelVerifiedIssues.has(entry.issue))
            .map((entry) => `issue:${entry.issue}`)
        )
      : new Set<string>();
  // #778: a stale-closed entry is never dispatched (the flag is sticky; only
  // `sched stop` / a requeue-elsewhere resolves it).
  for (const entry of state.entries) {
    if (entry.stale_closed_at !== null) exclude.add(`issue:${entry.issue}`);
  }
  // #565: decide who wins each free slot over BOTH kinds — a ready batch
  // outranking a same-readiness issue (priority desc → readiness age → issue
  // number, `runnableUnits`) must not lose its capacity to an issue dispatch
  // pass that never looked at it. This is a READ-ONLY dry run: `assigned`
  // (the mutated state) is discarded — applying its batch-kind assignment
  // would leave a slot permanently `assigned` to `batch:<id>` with no agent
  // ever spawned, since only `batch-dispatch.ts`'s own `claimAndSetup` does
  // the actual worktree/branch setup, and it skips a batch that already
  // holds a slot (`slotFor`). Only the ISSUE winners are applied below,
  // against the ORIGINAL `state` — the batch-dispatch pass later this same
  // tick claims the capacity this reservation left free (module doc: batch
  // claims never go through `computeAssignments` themselves).
  //
  // The reservation is gated on the batch pass actually running this tick
  // (`batchExec`/`runBatchSuite` both configured, mirroring the guard at the
  // batch-pass call site below): without that gate, a `ready` batch with
  // nothing ever able to claim it would reserve a slot every tick forever —
  // not a one-tick wait, a permanent one, contradicting the batch pass's own
  // documented fallback ("a `ready` batch stays queued", never "queued AND
  // blocks other work").
  const batchPassWillRun = ctx.deps.batchExec !== undefined && ctx.deps.runBatchSuite !== undefined;
  const dryRunKinds = batchPassWillRun ? (['issue', 'batch'] as const) : (['issue'] as const);
  const { assignments } = computeAssignments(state, config, now, dryRunKinds, exclude);
  let next = state;
  for (const assignment of assignments) {
    if (assignment.kind !== 'issue') continue;
    const unit = `issue:${assignment.issue}`;
    const entry = findEntry(next, assignment.issue);
    if (!entry) continue;
    // #778: queued/classified entries (and requeued orphans) whose issue was
    // closed while they waited are flagged, not dispatched.
    // Unread (unblocked mid-tick by the label pass, or slid into the window)
    // falls back to one bounded read here: assignments never exceed free
    // capacity, and a same-tick refill (#525 AC5) must not be deferred.
    const closed =
      closedPoll.get(assignment.issue) ?? ctx.deps.groundTruth.issueClosed(assignment.issue);
    if (closed) {
      journal(ctx, 'stale-closed', unit, {
        detail: `issue #${assignment.issue} is closed — will not dispatch it; drop it with \`sched stop --issue ${assignment.issue}\``,
      });
      next = patchEntry(next, assignment.issue, { stale_closed_at: now.toISOString() }, now, false);
      continue;
    }
    const { state: withSlot, slotId } = assignToIdleSlot(next, unit, null, now);
    next = withSlot;
    journal(ctx, 'assigned', unit, { slot: slotId, priority: entry.priority });
    if (entry.status === 'queued') {
      next = transitionIssue(next, assignment.issue, 'classified', {}, now);
    }
    next = transitionIssue(next, assignment.issue, 'dispatched', {}, now);
    next = spawnUnit(ctx, next, unit);
  }
  return next;
}

/** Entries freshly shipped whose teardown has not run yet (cleanup still null). */
function teardownPendingIssues(state: SchedState): number[] {
  return state.entries
    .filter((e) => e.status === 'shipped' && e.pr !== null && e.cleanup === null)
    .map((e) => e.issue);
}

/** Record teardown results on their entries + journal (the lock pass after the subprocesses). */
function recordTeardowns(
  ctx: TickCtx,
  state: SchedState,
  results: Map<number, TeardownResult>
): SchedState {
  const now = ctx.deps.now();
  let next = state;
  for (const [issue, result] of results) {
    const unit = `issue:${issue}`;
    next = {
      ...next,
      entries: next.entries.map((e) =>
        e.issue === issue ? { ...e, cleanup: result.cleanup, updated_at: now.toISOString() } : e
      ),
    };
    journal(ctx, result.cleanup === 'done' ? 'teardown-done' : 'teardown-failed', unit, {
      cleanup: result.cleanup,
      detail: result.detail,
    });
    if (result.cleanup === 'done') ctx.result.teardownDone.push(unit);
    else ctx.result.teardownFailed.push(unit);
  }
  return next;
}

/**
 * One full reconcile+refill cycle. Ground truth is polled WITHOUT the lock
 * (live units AND parked PRs); every state mutation happens under
 * `store.withLock`; refills are computed in the same pass, so a freed slot
 * is reused within this tick (AC5). Teardown subprocesses run between two
 * short lock passes — a slow `npx`/`git` call never holds the lock.
 */
export function tick(deps: EngineDeps, config: SchedConfig): TickResult {
  const dispatch = resolveDispatch(config);
  let containedFailure: string | null = null;
  const state0 = deps.store.load();
  // #1418: first, because it can take over a minute. After `pollUnits` it would leave the lock
  // pass deciding other units' exits on milestones read before it.
  const baseWaitPoll = pollBaseWait(deps, state0);
  const polled = pollUnits(deps, state0);
  const prPoll = pollParkedPrs(deps, state0, dispatch);
  const labelPoll = pollLabels(deps, state0, config, dispatch);
  const labelVerifiedIssues = labelVerified(labelPoll);
  const closedPoll = pollClosed(deps, state0, config);
  const mechanism = deps.groundTruth.mergeMechanism?.();
  // #945: takeover rescues (git/gh/push) — outside the lock, like every poll above.
  const rescued = rescueBeforeTakeover(deps, state0);
  pruneRescueRefsDaily(deps);

  // #1301: a stopping tick (the engine got SIGTERM/SIGINT while this tick ran
  // off-thread) still reconciles what it owns but STARTS nothing: no report
  // or issue dispatch, no batch pass (claims, warm-ups, verification gates,
  // member spawns — `runBatchTick` also re-checks between batches). Any new
  // step that starts work must check `stopping()`. The first skip in a tick is
  // journaled (`engine-stop-deferred`) so a deferral is not mistaken for idle.
  let deferralJournaled = false;
  const stopping = (step: string): boolean => {
    if (!(deps.stopRequested?.() ?? false)) return false;
    if (!deferralJournaled) {
      deferralJournaled = true;
      deps.journal.append(
        {
          event: 'engine-stop-deferred',
          detail: `stop requested: skipped ${step} (and anything later this tick) — the next engine does it`,
        },
        deps.now()
      );
    }
    return true;
  };

  const pass1 = deps.store.withLock((state) => {
    const ctx: TickCtx = { deps, config, dispatch, result: emptyResult(), mechanism, rescued };
    let next = reconcileSlots(ctx, state, polled);
    next = reconcileParked(ctx, next, prPoll);
    next = reconcileStaleFailedParks(ctx, next, prPoll);
    next = requeueOrphanedDispatches(ctx, next);
    if (!stopping('report-agent dispatch')) next = dispatchReportAgents(ctx, next, config);
    // #544: immediately before the dispatch pass, so a cleared label can be
    // dispatched this same tick and a fresh one can never be dispatched over.
    next = reconcileLabelBlocks(ctx, next, labelPoll);
    if (!stopping('issue dispatch')) {
      next = dispatchAssignments(ctx, next, config, labelVerifiedIssues, closedPoll);
    }
    // #1418: after the dispatch pass on purpose. This tick read no labels for a parked unit, so
    // one that resumes is dispatched next tick, once its hold labels have been read.
    next = reconcileBaseWait(ctx, next, baseWaitPoll);
    return {
      state: next,
      result: { tick: ctx.result, teardownPending: teardownPendingIssues(next) },
    };
  });

  let result = pass1.tick;

  if (pass1.teardownPending.length > 0) {
    // Teardown subprocesses (pool return / worktree remove) run OUTSIDE the
    // lock; results land in a second short lock pass together with the report
    // dispatch (AC2: teardown, THEN the cheap-tier report agent).
    const results = new Map<number, TeardownResult>();
    const unreachable: number[] = [];
    for (const issue of pass1.teardownPending) {
      const teardownResult = runTeardownFor(deps, issue);
      if (teardownResult === 'unreachable') unreachable.push(issue);
      else results.set(issue, teardownResult);
    }
    if (results.size > 0 || unreachable.length > 0) {
      result = deps.store.withLock((state) => {
        const ctx: TickCtx = { deps, config, dispatch, result, mechanism, rescued };
        let next = state;
        // #636: `setupInfo` answered for these — any unreachable streak is over.
        for (const issue of results.keys()) {
          next = clearCondition(next, `issue:${issue}`, 'ground-truth-unreachable', deps.now());
        }
        for (const issue of unreachable) {
          next = journalConditionIfDue(
            ctx,
            next,
            `issue:${issue}`,
            'ground-truth-unreachable',
            'teardown-paused',
            { detail: 'teardown paused until truth returns' }
          );
        }
        next = recordTeardowns(ctx, next, results);
        const withReport = stopping('report-agent dispatch')
          ? next
          : dispatchReportAgents(ctx, next, config);
        return { state: withReport, result: ctx.result };
      });
    }
  }

  // Batch dispatch (#523) — a separate pass, deliberately after issue dispatch:
  // `runBatchTick` never goes through `computeAssignments`/`runnableUnits` for
  // its OWN claim (batch-dispatch.ts's own bespoke free-capacity-gated claim,
  // mirroring `dispatchReportAgents`) — a batch's worktree/branch setup has
  // no per-issue equivalent, so its claim stays a distinct code path. The
  // capacity split between the two passes is no longer pure PASS ORDERING,
  // though (#565): `dispatchAssignments` above already consulted
  // `computeAssignments` over BOTH kinds and applied only the issue winners,
  // reserving a free slot here for any ready batch that outranked a
  // same-readiness issue in that ordering — so a higher-priority batch is
  // NOT starved by issue dispatch this same tick, closing the gap
  // `docs/reports/batch-pilot-2-execution.md` §13.4 found. What IS still
  // true: this pass never claims a slot `dispatchAssignments` already gave to
  // an issue — the reservation is the only coupling between the two passes.
  // Only runs when the operator configured batch exec deps; without them a
  // `ready` batch stays queued (visible in `sched status`) rather than
  // crashing.
  if (
    deps.batchExec !== undefined &&
    deps.runBatchSuite !== undefined &&
    !stopping('the batch pass')
  ) {
    const batchDeps: BatchDispatchDeps = {
      ...(deps.stopRequested !== undefined ? { stopRequested: deps.stopRequested } : {}),
      store: deps.store,
      journal: deps.journal,
      groundTruth: deps.groundTruth,
      spawnDeps: deps.spawnDeps,
      now: deps.now,
      repoDir: deps.repoDir,
      exec: deps.batchExec,
      runSuite: deps.runBatchSuite,
      homeDir: deps.homeDir,
      ...(deps.runBatchCapability !== undefined ? { runCapability: deps.runBatchCapability } : {}),
      ...(deps.batchWarmExec !== undefined ? { warmExec: deps.batchWarmExec } : {}),
      ...(deps.anchorRepo !== undefined ? { anchorRepo: deps.anchorRepo } : {}),
    };
    const batchResult = runBatchTick(batchDeps, config, dispatch);
    result = mergeBatchResult(result, batchResult);
    if (batchResult.reconciliation_errors.length > 0) {
      containedFailure = batchResult.reconciliation_errors.join('; ');
    }
  }

  deps.store.withLock((state) => ({
    state:
      containedFailure !== null
        ? {
            ...state,
            last_tick_failure: { at: deps.now().toISOString(), detail: containedFailure },
          }
        : state.last_tick_failure === null
          ? state
          : { ...state, last_tick_failure: null },
    result: undefined,
  }));
  return result;
}

/** Persist a scheduler-wide failure so `sched status` exposes a wedge without log access. */
export function recordTickFailure(
  deps: Pick<EngineDeps, 'store' | 'journal' | 'now'>,
  err: unknown
): void {
  const detail = `${(err as Error).name}: ${(err as Error).message}`;
  deps.store.withLock((state) => ({
    state: { ...state, last_tick_failure: { at: deps.now().toISOString(), detail } },
    result: undefined,
  }));
  deps.journal.append({ event: 'tick-failed', detail }, deps.now());
}

/** Fold a `BatchTickResult` into the issue-oriented `TickResult` — same unit-id-shaped arrays, one extra source. */
function mergeBatchResult(result: TickResult, batch: BatchTickResult): TickResult {
  return {
    ...result,
    spawned: [...result.spawned, ...batch.spawned],
    completed: [...result.completed, ...batch.completed],
    parked: [...result.parked, ...batch.parked],
    mergeAccepted: [...result.mergeAccepted, ...batch.mergeAccepted],
    failed: [...result.failed, ...batch.failed],
    blocked: [...result.blocked, ...batch.blocked],
  };
}

/** Default cadence of the in-tick heartbeat (#1233). */
export const TICK_HEARTBEAT_MS = 30_000;
/**
 * Hard ceiling on how long one tick may keep heartbeating (#1233) — an
 * operational backstop, not a derived budget: the heartbeat already runs only
 * while this engine waits on a live gate within that gate's own deadline
 * (`waitingOnLiveGate`), so a tick stuck anywhere else goes stale on the usual
 * `engine-hung` schedule (#945).
 */
export const MAX_TICK_HEARTBEAT_MS = 4 * 60 * 60 * 1000;

export interface RunLoopOptions {
  /**
   * Run one tick off this thread (#1233: a worker thread) and resolve with its
   * result. While it is pending the loop heartbeats the engine lease every
   * {@link heartbeatMs} — but only while {@link shouldHeartbeat} says the tick
   * is waiting on a live gate. Omitted → the tick runs inline (synchronously).
   */
  runTick?: (config: SchedConfig) => Promise<TickResult>;
  /** In-tick heartbeat cadence (default {@link TICK_HEARTBEAT_MS}). */
  heartbeatMs?: number;
  /** Stop heartbeating a tick older than this (default {@link MAX_TICK_HEARTBEAT_MS}). */
  maxTickHeartbeatMs?: number;
  /**
   * Whether the pending tick is making legitimate progress worth a heartbeat.
   * Default: this engine launched (or is waiting on) a live gate still within
   * its own deadline — `waitingOnLiveGate(<state>/in-flight)`.
   */
  shouldHeartbeat?: () => boolean;
}

async function withTickHeartbeat<T>(
  deps: EngineDeps,
  opts: RunLoopOptions,
  work: () => Promise<T>
): Promise<T> {
  const started = Date.now();
  const maxMs = opts.maxTickHeartbeatMs ?? MAX_TICK_HEARTBEAT_MS;
  const shouldHeartbeat =
    opts.shouldHeartbeat ??
    (() => {
      const dir = (deps.store as { dir?: string }).dir;
      return dir !== undefined && waitingOnLiveGate(inFlightDir(dir), process.pid, deps.now());
    });
  const timer = setInterval(() => {
    if (Date.now() - started > maxMs) {
      clearInterval(timer);
      return;
    }
    try {
      if (shouldHeartbeat()) deps.store.touchEngineLease?.(deps.now());
    } catch {
      // the heartbeat is advisory — never fail the loop over it
    }
  }, opts.heartbeatMs ?? TICK_HEARTBEAT_MS);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

/**
 * The long-running loop behind `sched start`: tick, sleep, repeat. Returns
 * when `shouldStop()` says so (the CLI wires SIGINT/SIGTERM via
 * `installEngineExitLogging`). With `opts.runTick` the tick runs off this
 * thread and the lease is heartbeated while it waits on a gate (#1233). A failed tick is
 * journaled (`tick-failed`, with the error name — `LockTimeoutError` and
 * `CorruptStateError` demand different operator actions) and reported on
 * stderr, and the loop continues — one bad tick (e.g. a transient gh
 * failure) never stops the scheduler. The post-tick callback may be async; it
 * runs after the tick has fully persisted and can return `true` to stop before
 * the next tick (used for a supervised CLI upgrade handoff). #1301: the CLI may
 * also exit the process from a parked tick worker without this promise ever
 * settling (`exitAfterPark` in the CLI's `sched-tick-runner.ts`).
 */
export function runLoop(
  deps: EngineDeps,
  configSource: SchedConfig | (() => SchedConfig),
  shouldStop: () => boolean,
  onTick?: (result: TickResult) => void,
  opts?: RunLoopOptions
): Promise<void>;
export function runLoop(
  deps: EngineDeps,
  configSource: SchedConfig | (() => SchedConfig),
  shouldStop: () => boolean,
  onTick: (result: TickResult) => Promise<void>,
  opts?: RunLoopOptions
): Promise<void>;
export async function runLoop(
  deps: EngineDeps,
  configSource: SchedConfig | (() => SchedConfig),
  shouldStop: () => boolean,
  onTick?: (result: TickResult) => unknown,
  opts: RunLoopOptions = {}
): Promise<void> {
  // #883: a function source is consulted at the top of EVERY tick, so a config
  // edit applies from the next tick on. The sleep interval is fixed at start.
  const resolveConfig = typeof configSource === 'function' ? configSource : () => configSource;
  const interval = resolveDispatch(resolveConfig()).reconcileIntervalMs;
  const runTick = opts.runTick;
  while (!shouldStop()) {
    // #945: heartbeat every tick, before the work — a wedged tick then shows as
    // a stale `updated_at` on a live pid, and an idle one as a fresh one. An
    // off-thread tick (#1233) is also heartbeated while it waits on a live gate.
    deps.store.touchEngineLease?.(deps.now());
    try {
      // #1233: an off-thread tick (`runTick`) leaves this event loop free, so
      // the lease keeps its heartbeat — and SIGTERM/SIGINT handlers keep
      // running — through a 25–55 min batch gate.
      const result =
        runTick === undefined
          ? tick(deps, resolveConfig())
          : await withTickHeartbeat(deps, opts, () => runTick(resolveConfig()));
      await onTick?.(result);
    } catch (err) {
      const detail = `${(err as Error).name}: ${(err as Error).message}`;
      process.stderr.write(`⚠ sched tick failed: ${detail}\n`);
      recordTickFailure(deps, err);
    }
    if (shouldStop()) break;
    await sleep(interval, shouldStop);
  }
}

function sleep(ms: number, shouldStop: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      clearInterval(stopCheck);
      resolve();
    }, ms);
    const stopCheck = setInterval(
      () => {
        if (shouldStop()) {
          clearTimeout(timer);
          clearInterval(stopCheck);
          resolve();
        }
      },
      Math.min(STOP_POLL_MAX_MS, Math.max(STOP_POLL_MIN_MS, Math.floor(ms / 10)))
    );
    // NEVER unref these handles (#679). They are what holds the event loop
    // open between ticks: spawned agents are detached and unref'd on purpose
    // (dispatch.ts), so if the sleep timers are unref'd too, nothing keeps
    // the process alive once a tick's async work settles — the loop drains
    // and `sched start` exits cleanly after its first tick, silently
    // behaving like `--once`. Ref'd timers cost nothing here: SIGINT still
    // stops the engine promptly, because the ref'd stop-check polls
    // shouldStop() and resolves this sleep early.
  });
}
