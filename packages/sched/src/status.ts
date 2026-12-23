/**
 * `sched status` report (AC4): queue, slots, batches, parked PRs, and the
 * blocked/failed sets as a machine-readable report. Text rendering lives in
 * the CLI (`cli/src/commands/sched.ts`, on top of the CLI's shared
 * `renderTable`) — the package deliberately has no dependency on CLI
 * utilities.
 */

import * as fs from 'node:fs';
import {
  type AnchorReportItem,
  type CommitInBase,
  type IssueCloseReader,
  type OpenAnchorLister,
  type OrphanAnchorReportItem,
  sweepAnchors,
  sweepOrphanAnchors,
} from './anchor-close';
import {
  resolveDispatch,
  resolveProfiledDispatch,
  type TierExecutor,
  tierExecutors,
} from './dispatch';
import { batchOfUnit } from './journal';
import type { EngineLeaseStatus } from './persist';
import type { ExecFn } from './project';
import {
  batchBlockers,
  DISPATCHABLE_ISSUE_STATUSES,
  dependencyBlockers,
  runnableUnits,
} from './readiness';
import { DISSOLVE_REFUSED_PREFIX, SUITE_UNREADABLE_REASON } from './recovery';
import { isLandedResumableBlock } from './scheduler';
import {
  distinctEvictions,
  isLeftoverMemberRun,
  PARKED_MEMBER_STATUSES,
  UNREVERTED_COMMITS_PREFIX,
  UNREVERTED_MEMBER_PREFIX,
  validatedMembersOf,
} from './state';
import { defaultFsExists, type FsExists, POOL_ARGS_PREFIX, POOL_BIN } from './teardown';
import type {
  BatchEntry,
  DispatchProfileSource,
  MemberExitKind,
  ModelTier,
  QueueEntry,
  SchedConfig,
  SchedState,
  SlotEntry,
} from './types';
import { LIVE_SLOT_STATUSES, SATISFIED_ISSUE_STATUSES, TERMINAL_ISSUE_STATUSES } from './types';

/** Batch statuses that no longer wait on their members (#900). */
const BATCH_HOLD_EXEMPT_STATUSES: ReadonlySet<string> = new Set([
  'merged',
  'deployed',
  'reported',
  'done',
  'dissolving',
  'dissolved',
]);

/** An entry that cannot progress, with the human reason. */
export interface BlockedItem {
  issue: number;
  status: string;
  reason: string;
}

/** A parked unit awaiting its PR merge (#468). */
export interface ParkedItem {
  issue: number;
  pr: number;
  /** When the unit parked (entry `updated_at`). */
  since: string;
  /** #1418: when its base-branch wait was last re-checked; absent for an ordinary park. */
  base_wait_checked_at?: string;
}

/**
 * #810: a batch member PARKED out of its batch — `evicted` (an engine-decided
 * failure) or `handed-back` (the member's own hand-back). Parked members are
 * never auto-dispatched; `remedies` are the exact commands an operator runs
 * to decide.
 */
export interface ParkedMemberItem {
  issue: number;
  /** The batch it left (null for a pre-#810 entry that no longer names one). */
  batch: string | null;
  kind: MemberExitKind;
  reason: string;
  /** Member branch holding its un-landed work (its remote copy survives teardown), when recorded. */
  branch: string | null;
  /** Dispatch profile a requeue runs on (the batch's). */
  dispatch_profile: string | null;
  /** When it parked (entry `updated_at`). */
  since: string;
  /** What the operator should know before choosing a remedy. */
  note: string;
  /** Exact remedy commands, in order of preference. */
  remedies: string[];
}

/** The parked-member row for one entry (#810). */
function parkedMemberItem(entry: QueueEntry): ParkedMemberItem {
  const kind = entry.status as MemberExitKind;
  const reason = entry.reason ?? entry.failure_evidence?.reason ?? kind;
  const branch = entry.failure_evidence?.branch ?? null;
  const profile = entry.dispatch_profile ?? null;
  const from =
    branch !== null ? `from ${branch}` : 'from the base branch (no member branch recorded)';
  const on = profile !== null ? ` on profile ${profile}` : ' on the default profile';
  const note =
    kind === 'handed-back'
      ? `the member handed back (${reason}) — resolve what it needs (see its handover / blocked milestone on #${entry.issue}) before requeueing`
      : `evicted (${reason}) — requeue continues the work ${from}${on}`;
  return {
    issue: entry.issue,
    batch: entry.batch ?? entry.failure_evidence?.batch ?? null,
    kind,
    reason,
    branch,
    dispatch_profile: profile,
    since: entry.updated_at,
    note,
    remedies: [
      `ai-dossier sched requeue --issue ${entry.issue}`,
      `ai-dossier sched abandon --issue ${entry.issue} --reason <why>`,
    ],
  };
}

/** `resumeLandedBatch` refuses a batch with a PR; its branch may have no passing gate. */
function recordedPrNote(batch: BatchEntry): string {
  return `; PR #${batch.pr} is recorded for it, so it cannot be resumed — fix the cause and check the branch, then merge that PR and the engine finishes the batch`;
}

/**
 * #810: what an operator can do with a batch whose `full` dissolve was
 * refused over validated members (`blocked_reason: dissolve-refused:<why>`).
 * Only an unattributed failure or a broken dispatch profile leaves a branch
 * worth shipping as-is; a red suite or a partial revert does not.
 */
function dissolveRefusedNote(state: SchedState, batch: BatchEntry): string {
  const reason = batch.blocked_reason ?? '';
  if (!reason.startsWith(DISSOLVE_REFUSED_PREFIX)) return '';
  const validated = validatedMembersOf(state, batch);
  if (validated.length === 0) return '';
  if (batch.pr !== null) return recordedPrNote(batch);
  const why = reason.slice(DISSOLVE_REFUSED_PREFIX.length);
  const branch = batch.branch ?? '<integration branch>';
  const list = validated.map((m) => `#${m}`).join(',');
  const shippable =
    why === 'unattributable-suite-failure' || why.startsWith('dispatch-profile-missing');
  const resume = `\`ai-dossier sched resume --batch ${batch.id}\``;
  const profileFirst = why.startsWith('dispatch-profile-missing')
    ? `restore the dispatch profile in the config, then `
    : '';
  const salvage = shippable
    ? `ship them: ${profileFirst}${resume} re-runs the gate and the tail over them (#822), or \`gh pr create --head ${branch} --base ${batch.base_branch}\` by hand — once it merges the engine reconciles them to shipped`
    : `the branch is red or partly reverted — inspect it before shipping anything (fix on ${branch}, then ${resume} re-runs the gate and the tail over the landed members, #822)`;
  return (
    `; validated member(s) ${list} stay landed on ${branch} — ${salvage}; or ` +
    `\`ai-dossier sched abandon --batch ${batch.id}\` (requeues them full-cycle instead)`
  );
}

/** What to look at before resuming a batch blocked over landed work, by reason. */
function landedBlockEvidence(batch: BatchEntry, reason: string): string {
  if (reason === 'respawn-cap:tail') {
    return 'the tail agent exited without a verdict every time — read its log (`sched stats --batch` names it)';
  }
  if (reason === SUITE_UNREADABLE_REASON) {
    return 'the batch gate failed without a readable report — read its output in the `suite-failed` journal line; commit any fix to the integration branch';
  }
  if (reason === 'tail-dirty-worktree') {
    return `the batch worktree ${batch.worktree ?? '?'} holds uncommitted or post-gate work from the dead tail (its content is also under the \`refs/sched-rescue/batch-${batch.id}-*\` ref, see the \`work-preserved\` journal line) — commit or discard it`;
  }
  if (reason.startsWith(UNREVERTED_COMMITS_PREFIX)) {
    return `an evicted member may still have code on the branch — the \`evicted-commits-in-effect\` journal line names the commits; \`git revert\` each in ${batch.worktree ?? 'the batch worktree'}`;
  }
  return `read the blocked milestone on anchor #${batch.anchor ?? '?'}`;
}

/**
 * #832: what an operator can do with a batch whose TAIL stage blocked — the
 * tail refused (`tail-blocked:<why>`, e.g. `members-mismatch`), the engine's
 * own pre-dispatch check refused (`members-mismatch:*`, `no-landed-members`),
 * or the tail kept exiting without a verdict (`respawn-cap:tail`) — or whose
 * gate failed without a readable report (`suite-unreadable`, #1308). The
 * validated members are still landed on the integration branch, and
 * `sched resume --batch` (#822) re-runs the gate and the tail over them.
 */
function landedBlockNote(state: SchedState, batch: BatchEntry): string {
  const reason = batch.blocked_reason ?? '';
  const nothingLanded = `; nothing is landed, so there is nothing to ship — \`ai-dossier sched abandon --batch ${batch.id}\` is safe`;
  if (reason === 'no-landed-members') return nothingLanded;
  // The same list `sched resume --batch` accepts, minus the dissolve block
  // (`dissolveRefusedNote` owns that one) — one definition, no drift.
  const resumable = isLandedResumableBlock(reason) && !reason.startsWith(DISSOLVE_REFUSED_PREFIX);
  if (!resumable) return '';
  const validated = validatedMembersOf(state, batch);
  if (validated.length === 0) return nothingLanded;
  if (batch.pr !== null) return recordedPrNote(batch);
  const branch = batch.branch ?? '<integration branch>';
  const list = validated.length > 0 ? validated.map((m) => `#${m}`).join(',') : 'none';
  const byHand = `\`gh pr create --head ${branch} --base ${batch.base_branch}\` by hand (the engine reconciles the batch once it merges)`;
  // #1310: read from the eviction record, so no change to the branch clears it
  // and `resume` always refuses.
  if (reason.startsWith(UNREVERTED_MEMBER_PREFIX)) {
    return (
      `; the eviction of #${reason.slice(UNREVERTED_MEMBER_PREFIX.length)} could not be verified, so its code may still be on ${branch} with landed member(s) ${list} — ` +
      `remove it there, then ${byHand}, or \`ai-dossier sched abandon --batch ${batch.id}\` (requeues them full-cycle); \`resume\` refuses this one`
    );
  }
  const evidence = landedBlockEvidence(batch, reason);
  return (
    `; ${evidence}; landed member(s) ${list} are on ${branch} — fix the cause, then ` +
    `\`ai-dossier sched resume --batch ${batch.id}\` (re-runs the gate and the tail over them, #822) ` +
    `or ${byHand}, ` +
    `or \`ai-dossier sched abandon --batch ${batch.id}\` (requeues them full-cycle)`
  );
}

/**
 * #776: how long a pause, or a live slot without progress, may last before
 * `sched status` flags it. A day is long past every phase stall allowance
 * (30 min default, 90 min `implement`), so anything older is not "still
 * working" — it is state nobody came back to.
 */
export const STATUS_HEALTH_WARNING_AGE_MS = 24 * 60 * 60 * 1000;

/** Env override for how many reconcile intervals of silence make a live engine "hung" (#945). */
export const HUNG_INTERVALS_ENV = 'DOSSIER_SCHED_HUNG_INTERVALS';
const DEFAULT_HUNG_INTERVALS = 10;
/** Floor: a tick legitimately runs sync gh/git calls for a while. */
const MIN_HUNG_AFTER_MS = 5 * 60 * 1000;

/**
 * How stale a live engine's heartbeat may get before it counts as hung (#945):
 * N x the reconcile interval (default N=10, `$DOSSIER_SCHED_HUNG_INTERVALS`),
 * never below 5 minutes.
 */
export function resolveHungAfterMs(
  reconcileIntervalMs: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const n = Number(env[HUNG_INTERVALS_ENV]);
  const intervals = Number.isFinite(n) && n > 0 ? n : DEFAULT_HUNG_INTERVALS;
  return Math.max(MIN_HUNG_AFTER_MS, intervals * reconcileIntervalMs);
}

/**
 * Milliseconds since the last heartbeat when the pid is ALIVE but the heartbeat
 * is older than `hungAfterMs` (a wedged tick), else null. Leases without
 * `updated_at` (older engine) can never be judged hung.
 */
export function engineHungForMs(
  lease: EngineLeaseStatus | null,
  now: Date,
  hungAfterMs: number
): number | null {
  if (lease === null || !lease.alive || !lease.updated_at) return null;
  const age = now.getTime() - Date.parse(lease.updated_at);
  return Number.isFinite(age) && age > hungAfterMs ? age : null;
}

/** The kinds of health warning `sched status` raises (#776, plus #791's `kept-worktree`). */
export type StatusWarningKind =
  | 'long-pause'
  | 'stale-engine-lease'
  | 'engine-hung'
  | 'stuck-slot'
  | 'stale-closed'
  | 'kept-worktree';

/**
 * A condition an operator must act on (#776): the 2026-09-24 incident was a
 * scheduler paused for days, a dead engine lease, and a slot `recovering` an
 * issue shipped four days earlier — all visible in the raw report, none of
 * them called out. `message` states the fact; `remedy` is the exact command
 * (or step) that resolves it.
 */
export interface StatusWarning {
  kind: StatusWarningKind;
  message: string;
  remedy: string;
  /** The issue the warning is about, when it is about one. */
  issue?: number;
  /** The slot the warning is about, when it is about one. */
  slot?: number;
  /** The batch the warning is about, when it is about one (#791: batch ids are strings, unlike `issue`/`slot`). */
  batch?: string;
}

/** Machine-readable status report (`sched status --json`). */
export interface StatusReport {
  /** Project slug the report was built for (which state bucket this is). */
  project: string;
  paused: boolean;
  max_slots: number;
  live_slots: number;
  engine_lease: EngineLeaseStatus | null;
  queue: QueueEntry[];
  slots: SlotEntry[];
  batches: BatchEntry[];
  /** Parked units being watched by the PR watcher (#468). */
  parked: ParkedItem[];
  /**
   * #810: batch members parked out of their batch (evicted / handed back),
   * with reason, branch, profile and the exact remedy commands.
   */
  parked_members: ParkedMemberItem[];
  /** When the PR watcher last polled (#468) — null before the first poll. */
  last_pr_poll_at: string | null;
  /**
   * When the engine last re-read hard-block labels (#544) — null before the
   * first read. Surfaced next to `last_pr_poll_at` so an operator who removed
   * a `decision-pending` label can tell "the engine has not looked yet" apart
   * from "the engine looked and the label is still there".
   */
  last_label_poll_at: string | null;
  /**
   * The dispatch-health signal — see `SchedState.consecutive_suspect_dispatches`
   * (#505, a timing heuristic) and `SchedState.consecutive_dispatch_api_errors`
   * (#629, a confirmed provider error). A pause can be caused by either
   * independently — an operator reading `consecutive_suspect: 0` alone while
   * `paused` is true would see no explanation for a #629 pause at all.
   */
  dispatch_health: {
    consecutive_suspect: number;
    last_suspect_unit: string | null;
    consecutive_api_errors: number;
    pause_reset_at: string | null;
  };
  /** Most recent scheduler-wide tick failure, if the following tick has not recovered. */
  last_tick_failure: SchedState['last_tick_failure'];
  /** How many units are runnable right now. */
  runnable: number;
  /** Which units are runnable (`issue:<n>` / `batch:<id>`), in dispatch order. */
  runnable_units: string[];
  /**
   * The configured executor per tier (#680) — which agent CLI and model each
   * tier actually dispatches, resolved exactly as the engine resolves them
   * (`resolveDispatch`). Exists because the operator's choice of agent/model
   * at the top of a session stops at the prep boundary: an operator running
   * the batch from opencode/GLM otherwise has no signal that every dispatched
   * unit is still the default `claude` template, without reading
   * `events.jsonl`. Surfaces the mixed `dispatch.tiers` ladder too.
   *
   * #707: `profiles` names every configured dispatch profile with its own
   * resolved per-tier executors, so `sched status` can say what a
   * `--dispatch glm` batch WILL spawn before it spawns. Which batch uses
   * which profile rides on each `BatchEntry.dispatch_profile`.
   */
  dispatch: {
    tiers: Record<ModelTier, TierExecutor>;
    profiles: Record<string, Record<ModelTier, TierExecutor>>;
    profile_sources: Record<string, DispatchProfileSource>;
  };
  blocked: BlockedItem[];
  failed: QueueEntry[];
  stopped: QueueEntry[];
  /**
   * Health warnings (#776), plus #791's `kept-worktree` when a reader was
   * supplied — empty when nothing needs an operator.
   */
  warnings: StatusWarning[];
  /**
   * #768 anchor sweep (report-only, `sched status --anchors`): every
   * still-open anchor of a batch that is no longer in flight, `closable`,
   * `needs-operator` or `unknown`, with each member's state. `null` when the
   * report was built without the sweep (the default — `status` makes no
   * network call unless asked; nothing is guessed from the ledger alone).
   */
  anchors: AnchorReportItem[] | null;
  /**
   * #790 orphan anchor sweep (report-only, same `sched status --anchors`
   * opt-in): every open `batch-epic` anchor whose batch is no longer in
   * `state.batches` at all — invisible to `anchors` above, which only walks
   * the ledger. `null` under three conditions, deliberately never rendered
   * as an empty-but-clean result: no sweep asked for; the orphan lister was
   * not supplied even though the ledger sweep was (an older caller, or a
   * repo the orphan lister could not verify); or the lister ran but the
   * GitHub list call itself FAILED — distinguished from `[]` (asked for,
   * genuinely found none) the same way `anchors` distinguishes "not asked"
   * from "asked, clean".
   */
  orphan_anchors: OrphanAnchorReportItem[] | null;
  /**
   * True when {@link orphan_anchors} left real orphan candidates unprobed
   * because {@link ORPHAN_SWEEP_MAX_ANCHORS} was hit — ledger-tracked
   * anchors are excluded before the cap, so this can fire only when MORE
   * than the cap's worth of genuine orphans exist in one repo. `false` when
   * `orphan_anchors` is `null` (nothing was classified either way) or the
   * sweep classified every candidate.
   */
  orphan_anchors_truncated: boolean;
}

function hoursSince(iso: string, nowMs: number): number | null {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : (nowMs - at) / (60 * 60 * 1000);
}

function formatHours(hours: number): string {
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : `${Math.floor(hours)}h`;
}

/** The `sched stop` invocation that releases `unit` (`issue:<n>` / `batch:<id>`). */
function stopRemedy(unit: string): string {
  // #809: a parallel member's unit `batch:<id>#<issue>` is stopped with its batch.
  const batchId = batchOfUnit(unit);
  return batchId !== null
    ? `sched stop --batch ${batchId}`
    : `sched stop --issue ${unit.slice('issue:'.length)}`;
}

/** Queue entries not yet terminal/satisfied, and slots mid-work — "is anything waiting on an engine?" (#776, #945). */
export function countUnfinishedWork(state: SchedState): { unfinished: number; liveSlots: number } {
  const unfinished = state.entries.filter(
    (e) => !TERMINAL_ISSUE_STATUSES.has(e.status) && !SATISFIED_ISSUE_STATUSES.has(e.status)
  ).length;
  const liveSlots = state.slots.filter((s) => LIVE_SLOT_STATUSES.has(s.status)).length;
  return { unfinished, liveSlots };
}

/**
 * #776: the health warnings — pure over state + lease + clock, so every
 * warning is unit-testable without a live engine.
 */
export function buildStatusWarnings(
  state: SchedState,
  engineLease: EngineLeaseStatus | null,
  now: Date,
  hungAfterMs: number = MIN_HUNG_AFTER_MS
): StatusWarning[] {
  const warnings: StatusWarning[] = [];
  const nowMs = now.getTime();
  const thresholdHours = STATUS_HEALTH_WARNING_AGE_MS / (60 * 60 * 1000);

  if (state.paused) {
    const hours = state.paused_at === null ? null : hoursSince(state.paused_at, nowMs);
    if (hours === null) {
      warnings.push({
        kind: 'long-pause',
        message:
          'scheduler is paused, since an unknown time (the pause predates paused_at tracking)',
        remedy: 'review the queue and slots below, then `sched resume`',
      });
    } else if (hours > thresholdHours) {
      warnings.push({
        kind: 'long-pause',
        message: `scheduler has been paused for ${formatHours(hours)} (since ${state.paused_at})`,
        remedy: 'review the queue and slots below, then `sched resume`',
      });
    }
  }

  const { unfinished, liveSlots } = countUnfinishedWork(state);
  if (engineLease !== null && !engineLease.alive && (unfinished > 0 || liveSlots > 0)) {
    warnings.push({
      kind: 'stale-engine-lease',
      message: `engine lease is stale (pid ${engineLease.pid} is not running) while ${unfinished} queue entr${unfinished === 1 ? 'y is' : 'ies are'} unfinished and ${liveSlots} slot(s) live — nothing is ticking`,
      remedy: 'start an engine with `sched start`',
    });
  }

  const hungFor = engineHungForMs(engineLease, now, hungAfterMs);
  if (hungFor !== null && (unfinished > 0 || liveSlots > 0)) {
    warnings.push({
      kind: 'engine-hung',
      message: `engine pid ${engineLease?.pid} is alive but its heartbeat is ${Math.round(hungFor / 60_000)} min old (last ${engineLease?.updated_at}) while ${unfinished} queue entr${unfinished === 1 ? 'y is' : 'ies are'} unfinished — a tick looks wedged`,
      remedy:
        'check the engine log for the last tick line, then stop the engine (SIGTERM) and `sched start` again',
    });
  }

  const staleClosed = new Set<number>();
  for (const entry of state.entries) {
    if (entry.stale_closed_at === null || TERMINAL_ISSUE_STATUSES.has(entry.status)) continue;
    staleClosed.add(entry.issue);
    const holder = state.slots.find(
      (s) => s.unit === `issue:${entry.issue}` && LIVE_SLOT_STATUSES.has(s.status)
    );
    warnings.push({
      kind: 'stale-closed',
      message: `issue #${entry.issue} is closed on GitHub but ${holder ? `slot ${holder.id} still holds it (${holder.status})` : 'its entry is still active'} — recovery will not re-dispatch it (flagged ${entry.stale_closed_at})`,
      remedy: `sched stop --issue ${entry.issue}`,
      issue: entry.issue,
      ...(holder ? { slot: holder.id } : {}),
    });
  }

  for (const slot of state.slots) {
    if (slot.unit === null || !LIVE_SLOT_STATUSES.has(slot.status)) continue;
    const issue = slot.unit.startsWith('issue:') ? Number(slot.unit.slice('issue:'.length)) : null;
    if (issue !== null && staleClosed.has(issue)) continue; // already named above
    const hours = hoursSince(slot.last_progress_at ?? slot.updated_at, nowMs);
    if (hours === null || hours <= thresholdHours) continue;
    warnings.push({
      kind: 'stuck-slot',
      message: `slot ${slot.id} has been ${slot.status} on ${slot.unit} with no progress for ${formatHours(hours)}`,
      remedy: `check the unit's issue, then \`${stopRemedy(slot.unit)}\` if its work is done or abandoned`,
      ...(issue !== null ? { issue } : {}),
      slot: slot.id,
    });
  }

  return warnings;
}

// --- #791: kept-worktree warning ---
//
// #768's `members-closed` reconcile keeps a `done` batch's worktree on disk
// (may hold unpushed operator work) but never surfaced it; this section adds
// that visibility, report-only. Deliberately a SEPARATE function from
// `buildStatusWarnings` above (which stays pure over state + lease + clock)
// since this one needs local git/fs reads — mirrors `anchorSweep`'s
// injectable, opt-in-by-omission shape in `buildStatusReport` below.
// `reconcileKeptWorktrees` (`batch-dispatch.ts`) clears the ledger fields on
// definitive evidence, so the warning does not persist forever.
//
// #834: a THIRD location joined the first two after #809 shipped parallel
// member dispatch — `BatchEntry.member_runs[]`, one entry per concurrently
// running member, each with its own `worktree`/`pool_claimed`/`torn_down`.
// `teardownParallelRuns` (batch-dispatch.ts) is the only thing that tears
// these down, including from the terminal-batch safety net in
// `runBatchTick` (#809), which reaches them every tick. Since #855 it
// honours the same keep decision `worktree`/`member_worktree` get
// (`BatchEntry.worktree_kept`, set by the `members-closed` reconcile) and
// marks a run torn down only after a teardown that verifiably landed — so a
// kept batch's runs, and a run whose teardown failed
// (`MemberRun.teardown_failed_at`), stay `torn_down: false` and surface
// here until the operator removes or returns them and
// `reconcileKeptWorktrees` clears the ledger.

/** One `done` batch's kept worktree (#791) — the shared batch worktree, the current (serial) member's own, or one concurrently-running (parallel, #809) member's own (#834). */
export interface KeptWorktreeCandidate {
  batch: string;
  /** Which location this candidate came from — `worktree` (shared, `BatchEntry.worktree`), `member_worktree` (serial-mode current member, `BatchEntry.member_worktree`, #677), or `member_run` (one `BatchEntry.member_runs[]` entry, #809/#834). */
  field: 'worktree' | 'member_worktree' | 'member_run';
  path: string;
  poolClaimed: boolean;
  /** The member's issue number — set only for `field: 'member_run'` (#834), for a readable warning message. */
  issue?: number;
  /** When the scheduler's teardown of this `member_run` failed (#855) — set only then; the warning says so. */
  teardownFailedAt?: string;
}

/**
 * Every `done` batch whose `worktree`, `member_worktree`, or any
 * `member_runs[]` entry (`torn_down === false`, #834) is still set in the
 * ledger (#791), plus every `stopped`/`dissolved` batch's run whose teardown
 * failed (#855, `isLeftoverMemberRun`) — pure over state, exactly like
 * `buildStatusWarnings`. A candidate is skipped when its path is ALSO held
 * by a non-`done` (still in-flight) batch — including another batch's own
 * live `member_runs[]` entry (a run whose teardown failed is never live): a pool worktree the operator already returned can be re-claimed by
 * a fresh batch (or a fresh parallel member) before the done batch's own
 * ledger field is cleared, and warning about a path a live batch is
 * actively using is worse than not warning at all — it tells the operator
 * to remove/return a worktree that is in use. Naturally bounded beyond
 * that: only terminal batches are considered, and in practice very few ever
 * carry a kept worktree (the `members-closed` reconcile path, a crash, or a
 * failed teardown).
 */
export function keptWorktreeCandidates(state: SchedState): KeptWorktreeCandidate[] {
  const inFlightPaths = new Set<string>();
  for (const batch of state.batches) {
    if (batch.status === 'done') continue;
    if (batch.worktree !== null) inFlightPaths.add(batch.worktree);
    if (batch.member_worktree !== null) inFlightPaths.add(batch.member_worktree);
    for (const run of batch.member_runs) {
      if (!run.torn_down && run.teardown_failed_at === null) inFlightPaths.add(run.worktree);
    }
  }

  const candidates: KeptWorktreeCandidate[] = [];
  for (const batch of state.batches) {
    if (batch.status === 'done' && batch.worktree !== null && !inFlightPaths.has(batch.worktree)) {
      candidates.push({
        batch: batch.id,
        field: 'worktree',
        path: batch.worktree,
        poolClaimed: batch.pool_claimed,
      });
    }
    if (
      batch.status === 'done' &&
      batch.member_worktree !== null &&
      !inFlightPaths.has(batch.member_worktree)
    ) {
      candidates.push({
        batch: batch.id,
        field: 'member_worktree',
        path: batch.member_worktree,
        poolClaimed: batch.member_pool_claimed,
      });
    }
    for (const run of batch.member_runs) {
      if (!isLeftoverMemberRun(batch, run)) continue;
      if (inFlightPaths.has(run.worktree)) continue;
      candidates.push({
        batch: batch.id,
        field: 'member_run',
        path: run.worktree,
        poolClaimed: run.pool_claimed,
        issue: run.issue,
        ...(run.teardown_failed_at !== null ? { teardownFailedAt: run.teardown_failed_at } : {}),
      });
    }
  }
  return candidates;
}

/**
 * Local, read-only facts about a kept worktree (#791) — injectable so tests
 * never touch a real filesystem or spawn a real `git`. The default
 * implementation ({@link defaultKeptWorktreeReader}) is the only place that
 * runs a real command, and it runs at most three, all read-only: `git
 * rev-parse --show-toplevel` (containment check), `git --no-optional-locks
 * status --porcelain`, and `git log HEAD --not --remotes`. Nothing in this
 * package ever builds a `git worktree remove` / `worktree-pool return` argv
 * from this reader — the remedy text is a string for a human to run by hand.
 */
export interface KeptWorktreeReader {
  /** Whether `path` still exists on disk. */
  exists: (path: string) => boolean;
  /**
   * Whether `path` (an existing worktree) has uncommitted changes or
   * commits not on any remote branch. `true` = dirty/unpushed (unsafe to
   * remove), `false` = clean and fully pushed (safe to remove), `null` =
   * the check could not be trusted — the git probe itself failed (path not
   * a repo, git missing, timeout), OR `path` is no longer its own worktree
   * root (pruned, or reused by something else — see `defaultKeptWorktreeReader`)
   * — reported as `unknown`, never guessed.
   */
  hasLocalWork: (path: string) => boolean | null;
}

/**
 * The real {@link KeptWorktreeReader}: `exec`/`fsExists` follow the same
 * injectable conventions as the rest of the package (`project.ts`'s
 * `ExecFn`, `teardown.ts`'s `FsExists`) so the CLI wires in a real,
 * bounded-timeout `git`/`fs` and every test wires in a spy instead.
 */
export function defaultKeptWorktreeReader(
  exec: ExecFn,
  fsExists: FsExists = defaultFsExists
): KeptWorktreeReader {
  return {
    exists: fsExists,
    hasLocalWork: (worktreePath) => {
      // Containment: a kept path that is no longer its OWN worktree root —
      // pruned by `git worktree prune`, or its directory reused for
      // something else entirely — must never report the status of whatever
      // repo git happens to find by walking up from it (#791 supportability
      // review finding 3). `git rev-parse --show-toplevel` from inside a
      // non-worktree directory still finds an ENCLOSING repo (this one, if
      // the path is under it), so the toplevel must match `worktreePath`
      // itself, not merely resolve to something.
      const toplevel = exec('git', ['rev-parse', '--show-toplevel'], worktreePath);
      if (toplevel === null) return null;
      let resolvedTarget: string;
      let resolvedToplevel: string;
      try {
        resolvedTarget = fs.realpathSync(worktreePath);
        resolvedToplevel = fs.realpathSync(toplevel);
      } catch {
        return null;
      }
      if (resolvedTarget !== resolvedToplevel) return null;

      // `--no-optional-locks`: this worktree may be the operator's own
      // in-progress repair work (the entire reason #768 kept it) — a plain
      // `git status` can contend for `index.lock` with a concurrent `git
      // add`/`commit` there (#791 supportability review finding 4); the
      // read-only variant never takes it.
      const status = exec('git', ['--no-optional-locks', 'status', '--porcelain'], worktreePath);
      if (status === null) return null;
      if (status.trim().length > 0) return true;

      // Scoped to THIS worktree's own HEAD, not `--branches` (every local
      // branch in the shared repository, #791 supportability/maintainability
      // review): worktrees share refs, so `--branches` would mark a clean,
      // fully-pushed kept worktree "unsafe to remove" because of an
      // unrelated unpushed branch sitting in a completely different
      // worktree.
      const unpushed = exec(
        'git',
        ['log', 'HEAD', '--not', '--remotes', '--oneline'],
        worktreePath
      );
      if (unpushed === null) return null;
      return unpushed.trim().length > 0;
    },
  };
}

/** Shell-quote `s` for a copy-pasteable remedy command (#791 security review) — passthrough when already shell-safe. */
function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `git worktree remove` / `worktree-pool return` remedy text for a
 * candidate — never executed here, only printed. The pool invocation is
 * built from `teardown.ts`'s own `POOL_BIN`/`POOL_ARGS_PREFIX` (the same
 * `npx -y @ai-dossier/worktree-pool@^0.7.9` pin teardown.ts actually runs),
 * not a hand-written `ai-dossier worktree-pool` string — that binary does
 * not exist (#791 DRY/documentation review).
 */
function keptWorktreeRemedy(candidate: KeptWorktreeCandidate): string {
  if (candidate.teardownFailedAt)
    return 'verify current ownership and the teardown-failed journal entry before cleanup';
  const path = shellQuote(candidate.path);
  return candidate.poolClaimed
    ? `${POOL_BIN} ${POOL_ARGS_PREFIX.join(' ')} return --path ${path}`
    : `git worktree remove ${path}`;
}

/** Per-run cap on how many kept-worktree candidates get probed with real git calls (#791 supportability review finding 7) — `sched status` must stay fast even with many leftovers. */
export const KEPT_WORKTREE_PROBE_LIMIT = 10;

/** One `{ kind: 'kept-worktree', ... }` warning — the shared literal shape every branch below returns (#791 maintainability review finding 5). */
function keptWorktreeWarning(
  candidate: KeptWorktreeCandidate,
  detail: string,
  remedy: string
): StatusWarning {
  const poolNote = candidate.poolClaimed ? ' (pool claim held indefinitely)' : '';
  // #834: `member_run` isn't itself a `BatchEntry` field name (unlike the
  // other two variants) — name the member's issue instead so the warning
  // reads as a location, not a literal field.
  const fieldLabel =
    candidate.field === 'member_run'
      ? `member_runs[] worktree for issue #${candidate.issue}`
      : candidate.field;
  // #855: a failed teardown is not a deliberate keep — say so, and where the cause is.
  const message =
    candidate.teardownFailedAt === undefined
      ? `batch ${candidate.batch} is done but its ${fieldLabel} ${candidate.path} is still held${poolNote} — ${detail}`
      : `batch ${candidate.batch} has ended but its ${fieldLabel} ${candidate.path} is still held${poolNote}: the scheduler's teardown of it FAILED at ${candidate.teardownFailedAt} and is not retried (cause in the \`teardown-failed\` journal line) — ${detail}`;
  return {
    kind: 'kept-worktree',
    message,
    remedy,
    batch: candidate.batch,
  };
}

/**
 * Turn kept-worktree candidates into `StatusWarning`s (#791) — pure given
 * the reader, exactly like `buildStatusWarnings` is pure given the state
 * and lease. A reader call that throws is caught defensively (a hostile or
 * buggy injected reader must never crash `sched status`) and routed to the
 * SAME "could not be checked" outcome as a reader returning `null` — a
 * thrown `exists()` must never read as "gone", which would tell an operator
 * there is nothing left to do when the truth is simply unknown (#791
 * maintainability review finding 3).
 */
export function buildKeptWorktreeWarnings(
  candidates: KeptWorktreeCandidate[],
  reader: KeptWorktreeReader
): StatusWarning[] {
  const probed = candidates.slice(0, KEPT_WORKTREE_PROBE_LIMIT);
  const overflow = candidates.slice(KEPT_WORKTREE_PROBE_LIMIT);

  const warnings = probed.map((candidate) => {
    if (candidate.teardownFailedAt)
      return keptWorktreeWarning(
        candidate,
        'the current owner must be verified before touching the checkout',
        keptWorktreeRemedy(candidate)
      );
    let exists: boolean;
    let existsChecked = true;
    try {
      exists = reader.exists(candidate.path);
    } catch {
      exists = false;
      existsChecked = false;
    }
    if (!existsChecked) {
      return keptWorktreeWarning(
        candidate,
        'whether the path still exists could not be checked',
        `inspect ${shellQuote(candidate.path)} manually — if it is gone, no cleanup is needed; if clear, \`${keptWorktreeRemedy(candidate)}\``
      );
    }
    if (!exists) {
      return keptWorktreeWarning(
        candidate,
        'the path no longer exists on disk — the engine clears this ledger entry automatically once it re-confirms on its next tick',
        candidate.poolClaimed
          ? 'no local cleanup needed for now — if this persists past the next tick, check `worktree-pool status` for the claim'
          : 'no local cleanup needed — the worktree is already gone'
      );
    }
    let hasLocalWork: boolean | null;
    try {
      hasLocalWork = reader.hasLocalWork(candidate.path);
    } catch {
      hasLocalWork = null;
    }
    const removeCmd = keptWorktreeRemedy(candidate);
    if (hasLocalWork === null) {
      return keptWorktreeWarning(
        candidate,
        'local git status could not be checked',
        `inspect ${shellQuote(candidate.path)} manually before removing (git probe failed) — if clear, \`${removeCmd}\``
      );
    }
    if (hasLocalWork) {
      return keptWorktreeWarning(
        candidate,
        'it has uncommitted changes or commits not on any remote branch',
        `commit/push first, then \`${removeCmd}\``
      );
    }
    return keptWorktreeWarning(candidate, 'it is clean and fully pushed', removeCmd);
  });

  for (const candidate of overflow) {
    warnings.push(
      keptWorktreeWarning(
        candidate,
        `not probed (over the ${KEPT_WORKTREE_PROBE_LIMIT}-candidate limit this run)`,
        're-run `sched status` after clearing some of the other kept worktrees, or inspect it manually'
      )
    );
  }

  return warnings;
}

export function buildStatusReport(
  state: SchedState,
  config: SchedConfig,
  project: string,
  engineLease: EngineLeaseStatus | null = null,
  now: Date = new Date(),
  /**
   * #768/#790: the opt-in anchor sweep's GitHub/git readers; omitted →
   * `anchors: null` and `orphan_anchors: null`. `orphanList` is optional
   * within this — a caller that supplies `read`/`repo` but no `orphanList`
   * (an unverified repo, or one that has not adopted #790 yet) still gets
   * the ledger sweep, just no orphan sweep (`orphan_anchors: null`).
   */
  anchorSweep?: {
    read: IssueCloseReader;
    repo?: string;
    commitInBase?: CommitInBase;
    orphanList?: OpenAnchorLister;
    /** #790: the base branch an orphan's own `base_branch:` metadata must match to ever be `orphan-closable-candidate` — passed to `sweepOrphanAnchors`; defaults to `DEFAULT_BASE_BRANCH` ('main') when omitted. */
    expectedBaseBranch?: string;
  },
  /** #791: the opt-in kept-worktree reader; omitted → no `kept-worktree` warnings (zero behavior change for every existing caller). */
  worktreeReader?: KeptWorktreeReader
): StatusReport {
  const blocked: BlockedItem[] = [];
  const failed: QueueEntry[] = [];
  const stopped: QueueEntry[] = [];
  const parkedMembers: ParkedMemberItem[] = [];

  const describeBlocker = (b: { dep: number; reason: string; depStatus?: string }): string =>
    b.reason === 'not-in-queue'
      ? `dependency #${b.dep} is not in the queue`
      : `dependency #${b.dep} not merged (status: ${b.depStatus ?? 'unknown'})`;

  for (const entry of state.entries) {
    if (entry.status === 'failed') {
      failed.push(entry);
      continue;
    }
    if (entry.status === 'stopped') {
      stopped.push(entry);
      continue;
    }
    if (entry.status === 'blocked' || entry.status === 'decision-pending') {
      blocked.push({
        issue: entry.issue,
        status: entry.status,
        reason: entry.reason ?? entry.status,
      });
      continue;
    }
    if (TERMINAL_ISSUE_STATUSES.has(entry.status) || SATISFIED_ISSUE_STATUSES.has(entry.status)) {
      continue;
    }
    if (PARKED_MEMBER_STATUSES.has(entry.status)) {
      parkedMembers.push(parkedMemberItem(entry));
      continue;
    }

    if (entry.mode === 'full') {
      if (DISPATCHABLE_ISSUE_STATUSES.has(entry.status)) {
        const blockers = dependencyBlockers(state, entry);
        if (blockers.length > 0) {
          blocked.push({
            issue: entry.issue,
            status: entry.status,
            reason: blockers.map(describeBlocker).join('; '),
          });
        }
      }
      continue;
    }

    // Slot mode: the member runs when its batch dispatches. Cross-batch /
    // external dependency blockers come from the batch's edge set.
    const batch = state.batches.find((b) => b.id === entry.batch);
    if (batch && batch.status !== 'forming' && batch.status !== 'dissolved') {
      const mine = batchBlockers(state, batch).filter((b) => b.issue === entry.issue);
      if (mine.length > 0) {
        blocked.push({
          issue: entry.issue,
          status: entry.status,
          reason: mine.map(describeBlocker).join('; '),
        });
      }
    }
  }

  // #583 AC4: a blocked BATCH (e.g. `gate-inconclusive`, or #562's
  // `suite-unreadable`) is otherwise invisible to `blocked` — every entry
  // above comes from `state.entries` (per-issue), and a blocked batch's
  // member entries stay `slot`-mode `executing`/whatever they were, not
  // `blocked`. Reuses `BlockedItem`'s shape so the CLI's existing
  // "== Blocked ==" renderer needs no changes; `anchor` is set by the time
  // any gate can block a batch (batch-setup already ran), so the `-1`
  // fallback is defensive, not expected in practice.
  for (const batch of state.batches) {
    if (batch.status !== 'blocked') continue;
    const validatedNote = dissolveRefusedNote(state, batch) || landedBlockNote(state, batch);
    blocked.push({
      issue: batch.anchor ?? batch.members[batch.executing_member - 1] ?? -1,
      status: 'batch-blocked',
      reason: `${batch.blocked_reason ?? 'unknown'}${validatedNote}`,
    });
  }

  // #900: a batch held by a stale-closed member (#778's flag-not-evict guard)
  // waits until an operator releases the member — list it here, with the exact
  // release command, so the stall is visible without reading the journal.
  for (const batch of state.batches) {
    if (BATCH_HOLD_EXEMPT_STATUSES.has(batch.status)) continue;
    for (const issue of batch.members) {
      const member = state.entries.find((e) => e.issue === issue);
      if (
        !member ||
        member.stale_closed_at === null ||
        TERMINAL_ISSUE_STATUSES.has(member.status)
      ) {
        continue;
      }
      blocked.push({
        issue,
        status: 'batch-held',
        reason: `member-stale-closed #${issue} — batch ${batch.id} is held (flagged ${member.stale_closed_at}); release: sched stop --issue ${issue}`,
      });
    }
  }

  const units = state.paused ? [] : runnableUnits(state);

  // #680: resolve the dispatch config the way the engine does, so the report
  // can never disagree with what actually spawns (`tierExecutors` is the one
  // conversion, shared with the startup banner).
  const resolved = resolveDispatch(config);
  // #707: every configured profile, resolved the way `dispatchFor` resolves
  // it for a batch — so the display can never disagree with what spawns.
  const profiles = Object.fromEntries(
    Object.keys(config.dispatch?.dispatch_profiles ?? {}).map((name) => [
      name,
      tierExecutors(resolveProfiledDispatch(config, name)),
    ])
  ) as Record<string, Record<ModelTier, TierExecutor>>;
  const dispatch = { tiers: tierExecutors(resolved), profiles };
  const profileSources = config.dispatch?.dispatch_profile_sources ?? {};

  const parked: ParkedItem[] = state.entries
    .filter((e): e is QueueEntry & { pr: number } => e.status === 'parked' && e.pr !== null)
    .map((e) => ({
      issue: e.issue,
      pr: e.pr,
      since: e.updated_at,
      ...(e.base_wait_checked_at ? { base_wait_checked_at: e.base_wait_checked_at } : {}),
    }));

  return {
    project,
    paused: state.paused,
    max_slots: config.max_slots,
    live_slots: state.slots.filter((s) => LIVE_SLOT_STATUSES.has(s.status)).length,
    engine_lease: engineLease,
    queue: state.entries,
    slots: state.slots,
    // Read-side half of #595's dedupe: a `state.json` persisted before
    // `appendEvictions` shipped can still carry duplicate records for one
    // member, and this report backs both `sched status`'s table and its
    // `--json` output (raw `state.json` inspection still shows the legacy
    // duplicates — nothing rewrites them).
    batches: state.batches.map((b) => ({ ...b, evictions: distinctEvictions(b.evictions) })),
    parked,
    parked_members: parkedMembers,
    last_pr_poll_at: state.last_pr_poll_at,
    last_label_poll_at: state.last_label_poll_at,
    dispatch_health: {
      consecutive_suspect: state.consecutive_suspect_dispatches,
      last_suspect_unit: state.last_suspect_dispatch_unit,
      consecutive_api_errors: state.consecutive_dispatch_api_errors,
      pause_reset_at: state.dispatch_pause_reset_at,
    },
    last_tick_failure: state.last_tick_failure,
    runnable: units.length,
    runnable_units: units.map((u) =>
      u.kind === 'issue' ? `issue:${u.issue}` : `batch:${u.batch}`
    ),
    dispatch: { ...dispatch, profile_sources: profileSources },
    blocked,
    failed,
    stopped,
    warnings: [
      ...buildStatusWarnings(
        state,
        engineLease,
        now,
        resolveHungAfterMs(resolved.reconcileIntervalMs)
      ),
      // #791: omitted unless the caller supplies a reader — same opt-in-by-
      // omission shape as the anchor sweep below, so every pre-existing
      // caller/test sees zero behavior change.
      ...(worktreeReader !== undefined
        ? buildKeptWorktreeWarnings(keptWorktreeCandidates(state), worktreeReader)
        : []),
    ],
    anchors:
      anchorSweep !== undefined
        ? sweepAnchors(state, anchorSweep.read, {
            repo: anchorSweep.repo,
            commitInBase: anchorSweep.commitInBase,
          })
        : null,
    ...(() => {
      const orphanSweep =
        anchorSweep?.orphanList !== undefined
          ? sweepOrphanAnchors(state, anchorSweep.orphanList, anchorSweep.read, {
              repo: anchorSweep.repo,
              commitInBase: anchorSweep.commitInBase,
              expectedBaseBranch: anchorSweep.expectedBaseBranch,
            })
          : null;
      return {
        orphan_anchors: orphanSweep?.items ?? null,
        orphan_anchors_truncated: orphanSweep?.truncated ?? false,
      };
    })(),
  };
}
