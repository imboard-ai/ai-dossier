import { MAX_CALL_ID, MAX_CALLS } from './stall-progress';
/**
 * Pure state machines for the scheduler core — RFC-0001 §D as explicit typed
 * transitions. Every function here is pure: it takes a state and returns a new
 * state (immutable spreads, like `packages/worktree-pool/src/pool-state.ts`),
 * and every edge NOT in the tables throws `IllegalTransitionError` (AC3).
 *
 * Failure edges: RFC-0001 §D.1 states "any → blocked(dep-failed) |
 * decision-pending | failed(escalation-cap)" — encoded generically for every
 * non-terminal issue status rather than repeated per row.
 */

import * as path from 'node:path';
import { type MemberRange, SAFE_REF_RE } from './attribution';
import { DISPATCH_PROFILE_RE, memberDispatchTier } from './dispatch';
import { issueOfUnit } from './journal';
import {
  type BatchEntry,
  type BatchStatus,
  type CycleMode,
  DEFAULT_BATCH_PRIORITY,
  DEFAULT_ISSUE_PRIORITY,
  EngineTooOldError,
  type EvictionRecord,
  type FailureEvidence,
  IllegalTransitionError,
  type IssueStatus,
  JOURNAL_DEDUP_REANNOUNCE_TICKS,
  LEGACY_SCHEMA_VERSIONS,
  MEMBER_EXIT_KINDS,
  MEMBER_RUN_STATUSES,
  type MemberExitKind,
  type MemberRun,
  type QueueEntry,
  SATISFIED_ISSUE_STATUSES,
  SCHEMA_VERSION,
  SchedNotFoundError,
  type SchedState,
  SLOT_ROLES,
  type SlotEntry,
  type SlotRole,
  type SlotStatus,
  TERMINAL_BATCH_STATUSES,
  TERMINAL_ISSUE_STATUSES,
} from './types';

/**
 * Dotted-numeric version compare, local to this package (#537). Not imported
 * from `cli/src/version.ts`'s `compareVersions` — `packages/sched` has zero
 * runtime dependencies by design (it never invokes an LLM, and sits below
 * `cli` in the build order per `AGENTS.md`); pulling in a `cli` import for a
 * 10-line comparator would invert that boundary. Missing segments count as
 * zero ('1.8' === '1.8.0'). Returns negative if a < b, 0 if equal, positive
 * if a > b; NaN-safe (a non-numeric segment compares as if absent — used
 * only to detect "state schema is numerically newer", never for equality).
 */
function compareDottedVersions(a: string, b: string): number {
  const pa = a.split('.').map((p) => Number.parseInt(p, 10) || 0);
  const pb = b.split('.').map((p) => Number.parseInt(p, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// --- Transition tables ---

const ISSUE_BASE_TRANSITIONS: Record<IssueStatus, IssueStatus[]> = {
  queued: ['classified'],
  classified: ['dispatched', 'batched'],
  // #468: dispatched → parked is the detached-ship exit — the agent parked
  // its PR on auto-merge and exited; parked → shipped accepts the MERGE
  // (never the park — RFC-0001 §E.4 "scheduler gates on merge").
  // Both also carry `evicted`: a batch dissolve (#472) parks or requeues every
  // unshipped member whatever state it reached, and an unmodelled edge there
  // would throw mid-eviction, after the reverts already landed.
  dispatched: ['shipped', 'parked', 'evicted'],
  // #1418: parked → queued resumes a unit whose base branch was fixed.
  parked: ['shipped', 'evicted', 'queued'],
  shipped: ['done'],
  // batched/waiting/validated also carry `evicted`: RFC-0001 §D.2 dissolving
  // removes members at ANY batch stage, not just mid-member (F.8).
  // #810: `handed-back` is the member's own explicit hand-back (a `blocked` /
  // `review partial` milestone it posted) — a pre-landing exit, so it exists
  // on the rows a member can still be working in, never from `validated`.
  batched: ['waiting', 'evicted', 'handed-back'],
  waiting: ['in-work', 'evicted', 'handed-back'],
  'in-work': ['committed', 'evicted', 'handed-back'],
  committed: ['validated', 'evicted', 'handed-back'],
  validated: ['shipped-in-batch', 'evicted'],
  'shipped-in-batch': ['done'],
  // #810: `evicted` and `handed-back` are PARKED — terminal for their batch,
  // never auto-dispatched. The only way on is an operator's decision:
  // `sched requeue` (→ `requeued`, full-cycle from the member branch with
  // the batch's dispatch profile) or `sched abandon`/`stop` (universal edges).
  evicted: ['requeued'],
  'handed-back': ['requeued'],
  // `batched` is the half-batch rail: a member requeued into a fresh batch by a
  // halved dissolve (#472 AC4) re-enters §D.1's slot line, not the full-cycle
  // one. Without it those members are stranded — `requeued` + `mode: 'slot'` is
  // dispatchable as neither an issue unit nor a batch member.
  requeued: ['dispatched', 'batched'],
  blocked: ['queued', 'waiting', 'evicted'],
  'decision-pending': ['queued'],
  done: [],
  // #501: the ONLY outgoing edge from `failed` — reconciles an entry whose
  // PR was later manually re-queued and merged outside the engine's own
  // watch (reconcileParked stops watching the instant an entry leaves
  // `parked`, including into `failed`). This table can't see *why* a caller
  // wants the edge; the engine (`reconcileStaleFailedParks`, via
  // `isStaleFailedPark`) is what restricts it — since #686 to ANY stale
  // verdict on an entry that carries a PR inside the reconcile window
  // (ground truth beats the ledger), no longer just
  // `reason=auto-merge-blocked`. `failed` stays a member of
  // `TERMINAL_ISSUE_STATUSES` — `allowedIssueTransitions` below skips the
  // universal failure edges for terminal rows; dropping `failed` from that
  // set would silently reopen `blocked`/`decision-pending`/`failed` here.
  // Because THIS table is the sole enforcement, any future caller of
  // `transitionIssue` can legally drive a `failed` entry to `shipped` — keep
  // that behind `isStaleFailedPark` rather than re-deriving the check.
  failed: ['shipped'],
  stopped: [],
};

/**
 * Failure edges RFC-0001 §D.1 attaches to ANY state (blocked / decision-pending / failed).
 * Exported because a member sitting in one of them is a failure trail — #768's
 * anchor close refuses on it, so a status added here is refused there too.
 */
export const ISSUE_UNIVERSAL_FAILURE_EDGES: readonly IssueStatus[] = [
  'blocked',
  'decision-pending',
  'failed',
  'stopped',
];

function allowedIssueTransitions(from: IssueStatus): IssueStatus[] {
  const base = ISSUE_BASE_TRANSITIONS[from];
  if (TERMINAL_ISSUE_STATUSES.has(from)) return base; // no failure edges out of terminal states
  return [...base, ...ISSUE_UNIVERSAL_FAILURE_EDGES];
}

const BATCH_TRANSITIONS: Record<BatchStatus, BatchStatus[]> = {
  forming: ['ready', 'dissolving', 'blocked', 'stopped'],
  ready: ['executing', 'dissolving', 'blocked', 'stopped'],
  // executing → executing advances the member pointer (i/N); the ⟲ in RFC-0001 §D.2.
  // → blocked (#583): the per-member incremental gate came back inconclusive
  // (automation-broken/capability-unavailable) — the gate itself, not any
  // member, is untrustworthy, so the batch blocks rather than evicting on a
  // false signal. `sched resume --batch` re-runs the gate and transitions
  // straight back to `executing` on success (see `blocked`'s edge below).
  executing: ['executing', 'validating', 'dissolving', 'blocked', 'stopped'],
  // `blocked` (#562): the suite REPORT was unreadable even after a fallback
  // retry — distinct from `dissolving`, which is for a red suite that WAS
  // read but named no offender. Nothing is requeued or reverted for `blocked`.
  // A member admitted while the suite runs returns the batch to execution;
  // the aggregate suite must run again before final review can begin.
  // → evicting (#912): a red fix attempt (`resolveFixAttempt(..., 'red')`) lands
  // the batch in `validating` with the suite re-run already red and the offender
  // already attributed; RFC F.2's "one fix attempt, then evict" goes straight to
  // eviction rather than re-attributing the same offender.
  validating: [
    'executing',
    'attributing',
    'evicting',
    'reviewing',
    'dissolving',
    'blocked',
    'stopped',
  ],
  // `dissolving` because attribution can legitimately name nobody (bisect
  // absent, errored, or unattributable) — without the edge, an unattributable
  // red suite is a dead end with no way out but fixing or evicting a member the
  // system cannot identify.
  attributing: ['fixing', 'evicting', 'dissolving', 'blocked', 'stopped'],
  fixing: ['validating', 'dissolving', 'blocked', 'stopped'],
  evicting: ['validating', 'dissolving', 'blocked', 'stopped'],
  reviewing: ['shipping', 'dissolving', 'blocked', 'stopped'],
  shipping: ['awaiting-merge', 'dissolving', 'blocked', 'stopped'],
  'awaiting-merge': ['rebasing', 'merged', 'blocked', 'stopped'],
  rebasing: ['re-validating', 'dissolving', 'blocked', 'stopped'],
  // → validating (#840): a clean rebase whose re-run suite came back red, with
  // VALIDATED members landed — the gate re-runs over them (attribution /
  // eviction on the ordinary rail) instead of splitting landed work into
  // fresh half-batches. `handlePrConflict`.
  're-validating': ['shipping', 'validating', 'dissolving', 'blocked', 'stopped'],
  merged: ['deployed', 'blocked', 'stopped'],
  deployed: ['reported', 'blocked', 'stopped'],
  reported: ['done', 'blocked', 'stopped'],
  done: [],
  dissolving: ['dissolved'],
  dissolved: [],
  // → validating (#822): `sched resume --batch <id>` on a batch blocked over
  // landed work (`dissolve-refused:*`, `tail-blocked:*`, `members-mismatch:*`,
  // `respawn-cap:tail`, and #562's `suite-unreadable` since #1308) —
  // `resumeLandedBatch` re-runs the gate + tail over the landed members.
  // → executing (#583): `sched resume --batch <id>` re-runs the incremental
  // gate that blocked it; a passing recheck resumes the member loop exactly
  // where it left off (the SAME `executing`-guarded advance/evict functions
  // the original gate uses).
  // → merged (#686): ground truth beats the ledger — a blocked batch whose
  // work demonstrably shipped anyway (its PR merged out of band, or every
  // member commit is already an ancestor of the base) reconciles onto the
  // same merged → deployed rail a normally-watched batch takes, instead of
  // staying blocked forever. The ENGINE decides when the edge is legal
  // (`reconcileStaleBlockedBatches`, which proves the merge evidence first);
  // this table only makes the edge exist.
  blocked: ['validating', 'dissolving', 'executing', 'merged', 'stopped'],
  stopped: [],
};

const SLOT_BASE_TRANSITIONS: Record<SlotStatus, SlotStatus[]> = {
  idle: ['assigned'],
  // assigned → idle releases a unit that was claimed but never spawned.
  assigned: ['running', 'idle'],
  running: ['exited', 'recovering'],
  exited: ['verifying'],
  // #464: verifying → recovering is the verify-fail rail — an agent that
  // exited WITHOUT a verified completion is redispatched stronger, exactly
  // like a stall (RFC-0001 §D.3's diagram predates AC2's "an agent exiting
  // is never proof of completion"; this edge is its redispatch path).
  verifying: ['complete', 'recovering'],
  complete: ['idle'],
  recovering: ['running', 'failed'],
  failed: ['idle'],
};

/**
 * Operator-abort rail (`sched abandon`, RFC-0001 §D.3 extension): any slot
 * holding a unit that has not completed verification may be forced to
 * `failed` → `idle`. `complete` is excluded — verification passed and the
 * slot is already releasing.
 */
const SLOT_ABORTABLE_STATUSES: ReadonlySet<SlotStatus> = new Set([
  'assigned',
  'running',
  'exited',
  'verifying',
  'recovering',
]);

function allowedSlotTransitions(from: SlotStatus): SlotStatus[] {
  const base = SLOT_BASE_TRANSITIONS[from];
  if (SLOT_ABORTABLE_STATUSES.has(from)) return [...base, 'failed'];
  return base;
}

/**
 * The legal edges OUT of a batch status (RFC-0001 §D.2) — exported for callers
 * that must decide whether a transition is legal BEFORE doing the work that
 * precedes it (#707: a missing dispatch profile dissolves a batch, but only
 * from a status where `dissolving` is a legal edge; post-merge statuses fall
 * back loudly instead, since their product already shipped).
 */
export function allowedBatchTransitions(from: BatchStatus): BatchStatus[] {
  return BATCH_TRANSITIONS[from];
}

// --- Construction and validation ---

/** An empty state carries no timestamps — nothing exists yet to stamp. */
export function createEmptyState(): SchedState {
  return {
    schema_version: SCHEMA_VERSION,
    paused: false,
    paused_at: null,
    entries: [],
    batches: [],
    slots: [],
    next_slot_id: 1,
    last_pr_poll_at: null,
    last_label_poll_at: null,
    consecutive_suspect_dispatches: 0,
    last_suspect_dispatch_unit: null,
    consecutive_dispatch_api_errors: 0,
    dispatch_pause_reset_at: null,
    last_tick_failure: null,
  };
}

/**
 * A fresh `forming` batch. The single place a `BatchEntry` is constructed —
 * enqueue's batch creation and #472's halved dissolve both call it, so a field
 * added to `BatchEntry` cannot be remembered in one and forgotten in the other.
 */
export function createBatch(
  id: string,
  members: readonly number[],
  now: Date,
  opts: Partial<
    Pick<
      BatchEntry,
      'base_branch' | 'anchor' | 'run_id' | 'eviction_groups' | 'priority' | 'dispatch_profile'
    >
  > = {}
): BatchEntry {
  const timestamp = now.toISOString();
  return {
    id,
    status: 'forming',
    members: [...members],
    base_branch: opts.base_branch ?? 'main',
    priority: opts.priority ?? DEFAULT_BATCH_PRIORITY,
    executing_member: 0,
    anchor: opts.anchor ?? null,
    branch: null,
    worktree: null,
    pool_claimed: false,
    member_branch: null,
    member_worktree: null,
    member_pool_claimed: false,
    dispatch_profile: opts.dispatch_profile ?? null,
    run_id: opts.run_id ?? null,
    ranges: [],
    pr: null,
    eviction_groups: (opts.eviction_groups ?? []).map((group) => [...group]),
    evictions: [],
    fix_attempts: [],
    rebase_attempts: 0,
    member_gates: {},
    blocked_reason: null,
    pr_watch_failed_reason: null,
    pr_watch_failed_since: null,
    pr_watch_failed_ticks: 0,
    anchor_closed_at: null,
    ...CLEARED_ANCHOR_CLOSE_FAILED_FIELDS,
    ...CLEARED_PR_DETECT_AMBIGUOUS_FIELDS,
    member_dispatch: null,
    member_runs: [],
    agent_exits: null,
    reprompted_members: [],
    worktree_kept: false,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

const ISSUE_STATUSES = new Set<string>(Object.keys(ISSUE_BASE_TRANSITIONS));
const BATCH_STATUSES = new Set<string>(Object.keys(BATCH_TRANSITIONS));
/** #809: the closed vocabulary `validateState` accepts for `MemberRun.status`. */
const MEMBER_RUN_STATUS_SET = new Set<string>(MEMBER_RUN_STATUSES);
const SLOT_STATUSES = new Set<string>(Object.keys(SLOT_BASE_TRANSITIONS));
const CYCLE_MODES = new Set(['full', 'slot']);
const MODEL_TIERS = new Set(['mechanical', 'mid', 'strong']);
const REVIEW_LEVELS = new Set(['light', 'full']);

function isIsoDateString(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/**
 * The one journal-dedup streak step (#638), record-agnostic: advance a
 * `since`/`ticks` marker by one tick and decide whether THIS tick journals —
 * the streak's first tick, or every `JOURNAL_DEDUP_REANNOUNCE_TICKS` after,
 * never every tick. `changed` is the caller's "the identity of the condition
 * differs from the recorded one" (a batch's `reason`, an entry's condition
 * key); a `null` `since` is always a new streak. Pure — the caller owns the
 * journal payload and the marker write-back.
 */
export function advanceStreak(
  prior: { since: string | null; ticks: number },
  changed: boolean,
  now: Date
): { since: string; ticks: number; announce: boolean } {
  const isNewStreak = changed || prior.since === null;
  const ticks = isNewStreak ? 1 : prior.ticks + 1;
  const since = isNewStreak || prior.since === null ? now.toISOString() : prior.since;
  return { since, ticks, announce: isNewStreak || ticks % JOURNAL_DEDUP_REANNOUNCE_TICKS === 0 };
}

/**
 * One journal-dedup marker pair (#630/#632): an optional (absent on a legacy
 * state), nullable ISO `*_since` and an optional non-negative-integer
 * `*_ticks`.
 *
 * Validated rather than coerced (#633) because the migration below backfills
 * with `??`, which only fills `null`/`undefined` — any other JSON value passes
 * straight through to an engine that does `ticks + 1` and
 * `ticks % JOURNAL_DEDUP_REANNOUNCE_TICKS === 0` on it. A string `"5"` makes
 * that `+` a concatenation, so the modulo test is never true and the
 * condition the marker exists to surface is suppressed FOREVER — silence read
 * as health, which is the exact failure mode #610/#630/#632 were filed for. A
 * float or an object gives the same permanent suppression via `NaN`.
 *
 * The pair-agreement check follows #505's precedent
 * (`consecutive_suspect_dispatches` ⇔ `last_suspect_dispatch_unit`): the two
 * fields are a single fact, so only a state where they disagree is rejected.
 * A legacy state with both keys absent satisfies it trivially.
 */
function validateDedupMarker(
  record: Record<string, unknown>,
  label: string,
  sinceKey: string,
  ticksKey: string
): void {
  const since = record[sinceKey] ?? null;
  const ticks = record[ticksKey] ?? 0;
  if (since !== null && !isIsoDateString(since)) {
    throw new Error(`${label}: ${sinceKey} must be an ISO date string or null`);
  }
  if (!Number.isInteger(ticks) || (ticks as number) < 0) {
    throw new Error(`${label}: ${ticksKey} must be a non-negative integer`);
  }
  if ((since === null) !== (ticks === 0)) {
    throw new Error(`${label}: ${sinceKey} and ${ticksKey} must agree — null iff zero`);
  }
}

/**
 * A `<prefix>_reason`/`_since`/`_ticks` dedup marker (#630/#768/#789) — the
 * three families (`pr_watch_failed_*`, `anchor_close_failed_*`,
 * `pr_detect_ambiguous_*`) share one shape: a reason string-or-null, the
 * `since`/`ticks` pair `validateDedupMarker` already checks, and a "both
 * null or both set" agreement between `reason` and `since`. This is that
 * shape checked once, so a fourth marker family never needs a fourth
 * hand-copied block (#789 review). Error text is built from `prefix` and is
 * byte-identical to each family's original, hand-written block.
 */
function validateReasonDedupMarker(
  record: Record<string, unknown>,
  label: string,
  prefix: string
): void {
  const reasonKey = `${prefix}_reason`;
  const sinceKey = `${prefix}_since`;
  const ticksKey = `${prefix}_ticks`;
  const reason = record[reasonKey];
  if (reason !== null && reason !== undefined && typeof reason !== 'string') {
    throw new Error(`${label}: ${reasonKey} must be a string or null`);
  }
  validateDedupMarker(record, label, sinceKey, ticksKey);
  if (((reason ?? null) === null) !== ((record[sinceKey] ?? null) === null)) {
    throw new Error(`${label}: ${reasonKey} and ${sinceKey} must agree — null iff null`);
  }
}

function validateQueueEntry(data: unknown, where: (n: number) => string): void {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${where(0)}: entry must be an object`);
  }
  const entry = data as Record<string, unknown>;
  if (!Number.isInteger(entry.issue) || (entry.issue as number) <= 0) {
    throw new Error(`${where(entry.issue as number)}: issue must be a positive integer`);
  }
  const label = where(entry.issue as number);
  if (!CYCLE_MODES.has(String(entry.mode))) {
    throw new Error(`${label}: mode must be 'full' or 'slot'`);
  }
  if (entry.mode === 'full' ? entry.batch !== null : typeof entry.batch !== 'string') {
    throw new Error(`${label}: batch must be a string for slot mode, null for full mode`);
  }
  if (
    !Array.isArray(entry.deps) ||
    entry.deps.some((d) => !Number.isInteger(d) || (d as number) <= 0)
  ) {
    throw new Error(`${label}: deps must be an array of positive issue numbers`);
  }
  if (!MODEL_TIERS.has(String(entry.tier))) {
    throw new Error(`${label}: tier must be mechanical | mid | strong`);
  }
  // Absent on pre-#771 entries — backfilled to `light` by the migration below.
  if (entry.review !== undefined && !REVIEW_LEVELS.has(String(entry.review))) {
    throw new Error(`${label}: review must be 'light' | 'full', got ${String(entry.review)}`);
  }
  if (
    entry.dispatch_profile !== undefined &&
    entry.dispatch_profile !== null &&
    (typeof entry.dispatch_profile !== 'string' ||
      !DISPATCH_PROFILE_RE.test(entry.dispatch_profile))
  ) {
    throw new Error(
      `${label}: dispatch_profile must match ${DISPATCH_PROFILE_RE} or be null, got ${String(entry.dispatch_profile)}`
    );
  }
  // Absent (pre-#565/1.9.0) OR explicit null (a hand-edited state.json's
  // natural spelling of "unset") — both backfilled by the migration below.
  if (
    entry.priority !== undefined &&
    entry.priority !== null &&
    !Number.isInteger(entry.priority)
  ) {
    throw new Error(`${label}: priority must be an integer, got ${String(entry.priority)}`);
  }
  if (!ISSUE_STATUSES.has(String(entry.status))) {
    throw new Error(`${label}: unknown issue status ${String(entry.status)}`);
  }
  if (entry.reason !== null && typeof entry.reason !== 'string') {
    throw new Error(`${label}: reason must be a string or null`);
  }
  if (
    entry.pr !== null &&
    entry.pr !== undefined &&
    (!Number.isInteger(entry.pr) || (entry.pr as number) <= 0)
  ) {
    throw new Error(`${label}: pr must be a positive integer or null`);
  }
  if (entry.cleanup !== null && entry.cleanup !== undefined && typeof entry.cleanup !== 'string') {
    throw new Error(`${label}: cleanup must be a string or null`);
  }
  const waitCheckedAt = entry.base_wait_checked_at ?? null;
  if (waitCheckedAt !== null && Number.isNaN(Date.parse(String(waitCheckedAt)))) {
    throw new Error(`${label}: base_wait_checked_at must be a timestamp or null`);
  }
  const unanswered = entry.base_wait_unanswered ?? 0;
  if (!Number.isInteger(unanswered) || (unanswered as number) < 0) {
    throw new Error(`${label}: base_wait_unanswered must be a non-negative integer`);
  }
  if (entry.failure_evidence !== null && entry.failure_evidence !== undefined) {
    const evidence = entry.failure_evidence;
    if (typeof evidence !== 'object' || Array.isArray(evidence)) {
      throw new Error(`${label}: failure_evidence must be an object or null`);
    }
    const ev = evidence as Record<string, unknown>;
    if (typeof ev.batch !== 'string' || ev.batch.length === 0) {
      throw new Error(`${label}: failure_evidence.batch must be a non-empty string`);
    }
    if (!Array.isArray(ev.failing_tests) || ev.failing_tests.some((t) => typeof t !== 'string')) {
      throw new Error(`${label}: failure_evidence.failing_tests must be an array of strings`);
    }
    if (
      !Array.isArray(ev.reverted_commits) ||
      ev.reverted_commits.some((c) => typeof c !== 'string')
    ) {
      throw new Error(`${label}: failure_evidence.reverted_commits must be an array of strings`);
    }
    // #810: `reason` and `branch` reach an agent's prompt and git argv on a
    // requeue — a malformed value is refused at load, never interpolated.
    if (typeof ev.reason !== 'string') {
      throw new Error(`${label}: failure_evidence.reason must be a string`);
    }
    validateMemberBranch(ev.branch, `${label}: failure_evidence.branch`);
    // #840: the seeded resume run id reaches the cycle prompt — same bar.
    if (
      ev.resume_run !== undefined &&
      (typeof ev.resume_run !== 'string' || !SAFE_REF_RE.test(ev.resume_run))
    ) {
      throw new Error(`${label}: failure_evidence.resume_run must be a plain run id`);
    }
  }
  validateDedupMarker(
    entry,
    label,
    'ground_truth_unreachable_since',
    'ground_truth_unreachable_ticks'
  );
  const gtCondition = entry.ground_truth_unreachable_condition;
  if (gtCondition !== null && gtCondition !== undefined && typeof gtCondition !== 'string') {
    throw new Error(`${label}: ground_truth_unreachable_condition must be a string or null`);
  }
  validateDedupMarker(entry, label, 'pr_watch_waiting_since', 'pr_watch_waiting_ticks');
  if (!isIsoDateString(entry.enqueued_at) || !isIsoDateString(entry.updated_at)) {
    throw new Error(`${label}: enqueued_at/updated_at must be ISO date strings`);
  }
}

/** #810: a recorded member branch is absent, null, or a plain git ref. */
function validateMemberBranch(branch: unknown, label: string): void {
  if (branch === undefined || branch === null) return;
  if (typeof branch !== 'string' || !SAFE_REF_RE.test(branch)) {
    throw new Error(`${label} must be null or a plain git ref`);
  }
}

/**
 * The #472 recovery fields of one batch. Absent fields are legacy (pre-1.3.0)
 * and backfilled by the migration below; present ones must be well-shaped —
 * eviction groups drive `git revert`, so a malformed group is a loud failure
 * rather than a silently skipped co-eviction.
 */
function validateBatchRecovery(batch: Record<string, unknown>, id: string): void {
  if (
    batch.anchor !== null &&
    batch.anchor !== undefined &&
    (!Number.isInteger(batch.anchor) || (batch.anchor as number) <= 0)
  ) {
    throw new Error(`Batch ${id}: anchor must be a positive integer or null`);
  }
  for (const key of ['branch', 'worktree', 'run_id'] as const) {
    const value = batch[key];
    if (value !== null && value !== undefined && typeof value !== 'string') {
      throw new Error(`Batch ${id}: ${key} must be a string or null`);
    }
  }
  if (batch.ranges !== undefined) {
    if (!Array.isArray(batch.ranges)) {
      throw new Error(`Batch ${id}: ranges must be an array`);
    }
    for (const range of batch.ranges as unknown[]) {
      if (range === null || typeof range !== 'object') {
        throw new Error(`Batch ${id}: each ranges entry must be an object`);
      }
      const r = range as Record<string, unknown>;
      if (!Number.isInteger(r.issue) || (r.issue as number) <= 0) {
        throw new Error(`Batch ${id}: each ranges entry must carry a positive issue number`);
      }
      if (!Array.isArray(r.commits) || r.commits.some((c) => typeof c !== 'string')) {
        throw new Error(`Batch ${id}: ranges[].commits must be an array of strings`);
      }
      if (!Array.isArray(r.positions) || r.positions.some((p) => !Number.isInteger(p))) {
        throw new Error(`Batch ${id}: ranges[].positions must be an array of integers`);
      }
    }
  }
  if (batch.eviction_groups !== undefined) {
    if (!Array.isArray(batch.eviction_groups)) {
      throw new Error(`Batch ${id}: eviction_groups must be an array of member groups`);
    }
    for (const group of batch.eviction_groups) {
      if (!Array.isArray(group) || group.some((m) => !Number.isInteger(m) || (m as number) <= 0)) {
        throw new Error(`Batch ${id}: each eviction group must be an array of issue numbers`);
      }
    }
  }
  // The elements, not just the arrays: `checkDissolveTrigger` counts distinct
  // `evictions[].issue` for the >⅓ trigger and `beginFixAttempt` counts
  // `fix_attempts[].issue` for the one-attempt cap. A record without a readable
  // issue number silently defeats both bounds — most consequentially by making
  // the fix-attempt cap uncountable, which allows unbounded fix dispatch.
  for (const attempt of Array.isArray(batch.fix_attempts) ? batch.fix_attempts : []) {
    const commits = (attempt as { commits?: unknown } | null)?.commits;
    if (
      commits !== undefined &&
      (!Array.isArray(commits) || commits.some((c) => typeof c !== 'string'))
    ) {
      throw new Error(`Batch ${id}: fix_attempts[].commits must be an array of strings`);
    }
  }
  for (const key of ['evictions', 'fix_attempts'] as const) {
    const records = batch[key];
    if (records === undefined) continue;
    if (!Array.isArray(records)) {
      throw new Error(`Batch ${id}: ${key} must be an array`);
    }
    for (const record of records as unknown[]) {
      const issue = (record as { issue?: unknown } | null)?.issue;
      if (
        record === null ||
        typeof record !== 'object' ||
        !Number.isInteger(issue) ||
        (issue as number) <= 0
      ) {
        throw new Error(`Batch ${id}: each ${key} record must carry a positive issue number`);
      }
      // #810: an unrecognized `kind` would silently change what the dissolve
      // threshold counts — refuse it rather than guess.
      if (key === 'evictions') {
        const { kind, branch, unreverted } = record as Record<string, unknown>;
        if (unreverted !== undefined && typeof unreverted !== 'boolean') {
          throw new Error(`Batch ${id}: evictions[].unreverted must be a boolean`);
        }
        if (kind !== undefined && !(MEMBER_EXIT_KINDS as readonly unknown[]).includes(kind)) {
          throw new Error(
            `Batch ${id}: evictions[].kind must be one of ${MEMBER_EXIT_KINDS.join('|')}`
          );
        }
        validateMemberBranch(branch, `Batch ${id}: evictions[].branch`);
      }
    }
  }
  if (
    batch.pr !== null &&
    batch.pr !== undefined &&
    (!Number.isInteger(batch.pr) || (batch.pr as number) <= 0)
  ) {
    throw new Error(`Batch ${id}: pr must be a positive integer or null`);
  }
  if (
    batch.rebase_attempts !== undefined &&
    (!Number.isInteger(batch.rebase_attempts) || (batch.rebase_attempts as number) < 0)
  ) {
    throw new Error(`Batch ${id}: rebase_attempts must be a non-negative integer`);
  }
  validateReasonDedupMarker(batch, `Batch ${id}`, 'pr_watch_failed');
  // #768: a non-date here would read as "anchor already closed" and silently
  // exempt the batch from both the engine's close pass and the sweep.
  if (
    batch.anchor_closed_at !== null &&
    batch.anchor_closed_at !== undefined &&
    !isIsoDateString(batch.anchor_closed_at)
  ) {
    throw new Error(`Batch ${id}: anchor_closed_at must be an ISO date string or null`);
  }
  validateReasonDedupMarker(batch, `Batch ${id}`, 'anchor_close_failed');
  // #789: same dedup-marker shape as pr_watch_failed_*/anchor_close_failed_*.
  validateReasonDedupMarker(batch, `Batch ${id}`, 'pr_detect_ambiguous');
}

/**
 * Strict validation of persisted state (mirrors pool-state's `validateState`):
 * wrong schema version or malformed shape throws instead of being coerced, so
 * a corrupt file is a loud failure, never a silent queue reset.
 *
 * Legacy schema versions are accepted and migrated: 1.0.0 (pre-#464) slots
 * backfill `branch`/`last_head` to null; 1.1.0 (pre-#468) entries backfill
 * `pr`/`cleanup` and the state backfills `last_pr_poll_at` to null; 1.2.0
 * (pre-#472) entries backfill `failure_evidence` to null and batches backfill
 * the recovery fields (anchor/branch/run_id/eviction_groups/evictions/
 * fix_attempts/rebase_attempts); 1.3.0 (pre-#500) slots backfill `role`;
 * 1.4.0 (pre-#505) states backfill `consecutive_suspect_dispatches` (0) and
 * `last_suspect_dispatch_unit` (null) — no suspect dispatches were tracked
 * before, so the zero value is exact, not a guess; 1.5.0 (pre-#504) slots
 * backfill `gen` (0) and `fenced_at` (null) — nothing was fenced before
 * fencing existed, so those values are exact too; 1.6.0 slots backfill
 * `spawned_at` and `log_offset_at_spawn` (both null, pre-#524) — an in-flight
 * dispatch's start time and log position are unknown, not zero, so its
 * duration and dispatch-log boundary are simply unmeasurable until the next
 * spawn — and 1.6.0 batches backfill `worktree` (null) and `ranges` ([],
 * pre-#523), no batch having been dispatched before the engine drove batch
 * execution, so those are exact too; 1.8.0 (pre-#544) states backfill
 * `last_label_poll_at` (null) — no hard-block label re-check ever ran under
 * them, so the first tick after the upgrade polls immediately instead of
 * waiting out a throttle window it has no evidence for. 1.9.0 (pre-#565)
 * entries backfill `priority` (0) and batches backfill `priority`
 * (`DEFAULT_BATCH_PRIORITY`) — both are the current defaults, so exact, not a
 * guess. The
 * inference is entry-status-first, not phase-first: `phase === 'report'` is
 * exactly the signal #500 proved unreliable for a LIVE report agent (it
 * drifts to the issue's pre-report milestone under `phase-updated` well
 * before the agent exits), so a slot whose unit's queue entry is `shipped`
 * with `pr`/`cleanup` both set — the same guard `dispatchReportAgents` uses
 * to assign a report slot in the first place — infers `'report'` regardless
 * of what `phase` drifted to; `phase === 'report'` is kept only as a
 * fallback for a slot whose entry can't be found. Otherwise `'cycle'`. 1.13.0
 * (pre-#629) states backfill `consecutive_dispatch_api_errors` (0) and
 * `dispatch_pause_reset_at` (null) — no confirmed dispatch failures were
 * tracked before, so the zero/null values are exact, not a guess. The
 * state upgrades to the current schema on the next save.
 */
function validateStateHeader(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object') {
    throw new Error('Scheduler state must be an object');
  }
  const obj = data as Record<string, unknown>;
  const version = String(obj.schema_version);
  if (version !== SCHEMA_VERSION && !LEGACY_SCHEMA_VERSIONS.includes(version)) {
    // A newer-than-installed schema is not corruption — another (newer)
    // engine wrote this state (#537 AC3). Any other unsupported version
    // string (garbage, a typo, a version from an unrelated fork) keeps the
    // generic "unsupported" error below.
    if (compareDottedVersions(version, SCHEMA_VERSION) > 0) {
      throw new EngineTooOldError(version, SCHEMA_VERSION);
    }
    throw new Error(`Unsupported schema version: ${version} (expected ${SCHEMA_VERSION})`);
  }
  if (typeof obj.paused !== 'boolean') {
    throw new Error('Scheduler state must have a paused boolean');
  }
  if (!Array.isArray(obj.entries)) {
    throw new Error('Scheduler state must have an entries array');
  }
  (obj.entries as unknown[]).forEach((entry, i) => {
    validateQueueEntry(entry, (n) => `entries[${i}] (issue ${n})`);
  });

  const seenIssues = new Set<number>();
  for (const entry of obj.entries as QueueEntry[]) {
    if (seenIssues.has(entry.issue)) {
      throw new Error(`Duplicate queue entry for issue ${entry.issue}`);
    }
    seenIssues.add(entry.issue);
  }

  if (!Array.isArray(obj.batches)) {
    throw new Error('Scheduler state must have a batches array');
  }
  return obj;
}

// Partial preservation trims members to the survivors. Parked exits retain
// their batch link and branch for explicit requeue, including in files written
// before #1317. Stop and abandon can terminate them without clearing that link.
function hasBatchLink(batch: BatchEntry, entry: QueueEntry): boolean {
  if (batch.members.includes(entry.issue)) return true;
  const evidence = entry.failure_evidence;
  if (evidence?.branch != null) {
    const match = /^batch\/(.+)-m[1-9]\d*-(\d+)$/.exec(evidence.branch);
    if (!match || match[1] !== batch.id || match[2] !== String(entry.issue)) return false;
  }
  return (
    evidence?.batch === batch.id &&
    (batch.evictions ?? []).some(
      (exit) =>
        exit.issue === entry.issue &&
        exit.kind !== undefined &&
        (entry.status === exit.kind || entry.status === 'failed' || entry.status === 'stopped') &&
        exit.branch === evidence.branch
    )
  );
}

/** Pure strict record validator, shared with persistence's terminal isolation. */
export function validateBatchRecord(data: unknown, entries: readonly QueueEntry[] = []): void {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Batch record must be an object');
  }
  const batch = data as BatchEntry;
  if (typeof batch.id !== 'string' || batch.id.length === 0) {
    throw new Error('Batch id must be a non-empty string');
  }
  if (!BATCH_STATUSES.has(String(batch.status))) {
    throw new Error(`Batch ${batch.id}: unknown batch status ${String(batch.status)}`);
  }
  if (
    !Array.isArray(batch.members) ||
    batch.members.some((m) => !Number.isInteger(m) || (m as number) <= 0)
  ) {
    throw new Error(`Batch ${batch.id}: members must be positive issue numbers`);
  }
  if (typeof batch.base_branch !== 'string' || batch.base_branch.length === 0) {
    throw new Error(`Batch ${batch.id}: base_branch must be a non-empty string`);
  }
  if (batch.blocked_reason != null && typeof batch.blocked_reason !== 'string') {
    throw new Error(`Batch ${batch.id}: blocked_reason must be a string or null`);
  }
  // Validate every value normalization consumes inside this record boundary,
  // so malformed terminal history is isolatable rather than an unlocated TypeError.
  if (batch.member_gates != null) {
    if (typeof batch.member_gates !== 'object' || Array.isArray(batch.member_gates)) {
      throw new Error(`Batch ${batch.id}: member_gates must be an object or null`);
    }
    for (const [issue, gate] of Object.entries(batch.member_gates)) {
      if (
        !gate ||
        typeof gate !== 'object' ||
        Array.isArray(gate) ||
        typeof gate.capability !== 'string' ||
        !['ok', 'task-failed', 'automation-broken', 'capability-unavailable'].includes(
          gate.outcome
        ) ||
        (gate.output_tail !== null && typeof gate.output_tail !== 'string') ||
        (gate.duration_ms != null &&
          (!Number.isFinite(gate.duration_ms) || gate.duration_ms < 0)) ||
        !isIsoDateString(gate.at)
      ) {
        throw new Error(
          `Batch ${batch.id}: member_gates[${JSON.stringify(issue)}] must be a valid gate record (capability/outcome/output_tail/duration_ms/at)`
        );
      }
    }
  }
  // #707: null (or absent, backfilled below) is the default profile; a
  // present value must match the same grammar the config validator and the
  // enqueue path enforce, so a state file can never carry a profile name
  // that only fails later, at resolution time.
  if (
    batch.dispatch_profile !== undefined &&
    batch.dispatch_profile !== null &&
    (typeof batch.dispatch_profile !== 'string' ||
      !DISPATCH_PROFILE_RE.test(batch.dispatch_profile))
  ) {
    throw new Error(
      `Batch ${batch.id}: dispatch_profile must match ${DISPATCH_PROFILE_RE} or be null, got ${String(batch.dispatch_profile)}`
    );
  }
  // #809: absent (pre-1.23.0) and null are both "not decided yet".
  if (
    batch.member_dispatch !== undefined &&
    batch.member_dispatch !== null &&
    batch.member_dispatch !== 'serial' &&
    batch.member_dispatch !== 'parallel'
  ) {
    throw new Error(
      `Batch ${batch.id}: member_dispatch must be "serial", "parallel", or null, got ${String(batch.member_dispatch)}`
    );
  }
  // #832: absent (pre-1.26.0) and null are both "no exit counted". A
  // malformed count would make the respawn cap misfire (`'2' + 1` is '21').
  if (batch.agent_exits !== undefined && batch.agent_exits !== null) {
    const exits = batch.agent_exits as { phase?: unknown; count?: unknown };
    if (
      typeof exits !== 'object' ||
      (exits.phase !== 'tail' && exits.phase !== 'report') ||
      !Number.isInteger(exits.count) ||
      (exits.count as number) < 1
    ) {
      throw new Error(
        `Batch ${batch.id}: agent_exits must be null or { phase: "tail"|"report", count: positive integer }, got ${JSON.stringify(batch.agent_exits)}`
      );
    }
  }
  if (batch.worktree_kept !== undefined && typeof batch.worktree_kept !== 'boolean') {
    throw new Error(`Batch ${batch.id}: worktree_kept must be a boolean`);
  }
  if (
    batch.reprompted_members !== undefined &&
    (!Array.isArray(batch.reprompted_members) ||
      !(batch.reprompted_members as unknown[]).every((r) => {
        const rec = r as {
          issue?: unknown;
          milestone_at?: unknown;
          reprompted_at?: unknown;
        } | null;
        return (
          rec !== null &&
          typeof rec === 'object' &&
          Number.isInteger(rec.issue) &&
          (rec.issue as number) > 0 &&
          isIsoDateString(rec.milestone_at) &&
          isIsoDateString(rec.reprompted_at)
        );
      }))
  ) {
    throw new Error(
      `Batch ${batch.id}: reprompted_members must be an array of { issue, milestone_at, reprompted_at } records`
    );
  }
  validateBatchRecovery(batch as unknown as Record<string, unknown>, batch.id);
  if (batch.member_runs !== undefined) {
    if (!Array.isArray(batch.member_runs)) {
      throw new Error(`Batch ${batch.id}: member_runs must be an array`);
    }
    for (const [runIndex, run] of (batch.member_runs as unknown[]).entries()) {
      if (run === null || typeof run !== 'object' || Array.isArray(run)) {
        throw new Error(`Batch ${batch.id}: member_runs[${runIndex}] must be an object`);
      }
      const r = run as Record<string, unknown>;
      // These values become git argv, spawn cwds and teardown targets —
      // hold persisted state to the same shape the code that wrote it
      // enforced (SAFE_REF_RE branch, absolute resolved path, a member of
      // this batch), so a corrupt or hand-edited state.json cannot point a
      // rebase/force-push/teardown somewhere else.
      const worktree = r.worktree;
      const checks: [string, boolean][] = [
        [
          'issue (must be a batch member)',
          Number.isInteger(r.issue) &&
            (r.issue as number) > 0 &&
            (batch.members.includes(r.issue as number) ||
              // Keep historical runs for cleanup even after operator requeue
              // clears the entry's batch link. Never accept a live nonmember.
              (batch.member_dispatch === 'parallel' &&
                (r.status === 'landed' || r.status === 'evicted') &&
                r.branch === `batch/${batch.id}-m${r.index}-${r.issue}` &&
                batch.evictions?.some((exit) => exit.issue === r.issue) === true)),
        ],
        ['index', Number.isInteger(r.index) && (r.index as number) > 0],
        ['branch', typeof r.branch === 'string' && SAFE_REF_RE.test(r.branch)],
        [
          'worktree',
          typeof worktree === 'string' &&
            path.isAbsolute(worktree) &&
            path.resolve(worktree) === worktree &&
            !worktree.includes('\0') &&
            !worktree.includes('\n'),
        ],
        ['pool_claimed', r.pool_claimed === undefined || typeof r.pool_claimed === 'boolean'],
        ['torn_down', r.torn_down === undefined || typeof r.torn_down === 'boolean'],
        [
          'teardown_failed_at',
          r.teardown_failed_at == null || isIsoDateString(r.teardown_failed_at),
        ],
        [
          'gate_inconclusive',
          r.gate_inconclusive == null || typeof r.gate_inconclusive === 'string',
        ],
        ['status', MEMBER_RUN_STATUS_SET.has(String(r.status))],
      ];
      const failed = checks.filter(([, valid]) => !valid).map(([field]) => field);
      if (failed.length > 0) {
        throw new Error(
          `Batch ${batch.id}: malformed member_runs[${runIndex}] entry: invalid ${failed.join(', ')}`
        );
      }
    }
  }
  if (!Number.isInteger(batch.executing_member) || batch.executing_member < 0) {
    throw new Error(`Batch ${batch.id}: executing_member must be a non-negative integer`);
  }
  // Absent (pre-#565/1.9.0) OR explicit null — both backfilled to
  // DEFAULT_BATCH_PRIORITY below, same as a QueueEntry's priority above.
  if (
    batch.priority !== undefined &&
    batch.priority !== null &&
    !Number.isInteger(batch.priority)
  ) {
    throw new Error(
      `Batch ${batch.id}: priority must be an integer, got ${String(batch.priority)}`
    );
  }
  if (!isIsoDateString(batch.created_at) || !isIsoDateString(batch.updated_at)) {
    throw new Error(`Batch ${batch.id}: created_at/updated_at must be ISO date strings`);
  }
  for (const entry of entries) {
    if (entry?.batch === batch.id && !hasBatchLink(batch, entry)) {
      throw new Error(
        `Batch ${batch.id}: members — Issue ${entry.issue}: not listed in batch ${batch.id} members`
      );
    }
  }
}

/** Record location is retained without echoing executable paths or whole runs. */
export class BatchValidationError extends Error {
  constructor(
    readonly index: number,
    readonly batchId: unknown,
    cause: unknown
  ) {
    super(
      `batches[${index}] (id ${JSON.stringify(batchId)}): ${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = 'BatchValidationError';
  }
}

export function validateState(data: unknown): SchedState {
  const obj = validateStateHeader(data);
  const seenBatches = new Set<string>();
  for (const [index, batch] of (obj.batches as BatchEntry[]).entries()) {
    try {
      validateBatchRecord(batch, obj.entries as QueueEntry[]);
      if (seenBatches.has(batch.id)) throw new Error(`Duplicate batch id ${batch.id}`);
      seenBatches.add(batch.id);
    } catch (err) {
      throw new BatchValidationError(index, batch?.id, err);
    }
  }
  for (const entry of obj.entries as QueueEntry[]) {
    if (entry.batch !== null && !seenBatches.has(entry.batch)) {
      throw new Error(`Issue ${entry.issue}: batch ${entry.batch} does not exist`);
    }
  }

  if (!Array.isArray(obj.slots)) {
    throw new Error('Scheduler state must have a slots array');
  }
  const seenSlots = new Set<number>();
  for (const slot of obj.slots as SlotEntry[]) {
    if (!Number.isInteger(slot.id) || slot.id <= 0) {
      throw new Error('Slot id must be a positive integer');
    }
    if (seenSlots.has(slot.id)) {
      throw new Error(`Duplicate slot id ${slot.id}`);
    }
    seenSlots.add(slot.id);
    if (!SLOT_STATUSES.has(String(slot.status))) {
      throw new Error(`Slot ${slot.id}: unknown slot status ${String(slot.status)}`);
    }
    if (slot.unit !== null && typeof slot.unit !== 'string') {
      throw new Error(`Slot ${slot.id}: unit must be a string or null`);
    }
    if (slot.pid !== null && !Number.isInteger(slot.pid)) {
      throw new Error(`Slot ${slot.id}: pid must be an integer or null`);
    }
    if (
      slot.pid_start !== null &&
      slot.pid_start !== undefined &&
      (!Number.isInteger(slot.pid_start) || slot.pid_start < 0)
    ) {
      throw new Error(`Slot ${slot.id}: pid_start must be a non-negative integer or null`);
    }
    if (slot.phase !== null && typeof slot.phase !== 'string') {
      throw new Error(`Slot ${slot.id}: phase must be a string or null`);
    }
    if (slot.role !== undefined && slot.role !== null && !SLOT_ROLES.has(slot.role as SlotRole)) {
      throw new Error(
        `Slot ${slot.id}: role must be "cycle", "report", null, or absent (legacy), got ${JSON.stringify(slot.role)}`
      );
    }
    if (slot.last_progress_at !== null && !isIsoDateString(slot.last_progress_at)) {
      throw new Error(`Slot ${slot.id}: last_progress_at must be an ISO string or null`);
    }
    if (slot.branch !== null && slot.branch !== undefined && typeof slot.branch !== 'string') {
      throw new Error(`Slot ${slot.id}: branch must be a string or null`);
    }
    if (
      slot.last_head !== null &&
      slot.last_head !== undefined &&
      typeof slot.last_head !== 'string'
    ) {
      throw new Error(`Slot ${slot.id}: last_head must be a string or null`);
    }
    if (
      slot.fence_attempt !== undefined &&
      (!Number.isSafeInteger(slot.fence_attempt) || slot.fence_attempt < 1)
    )
      throw new Error('Invalid fence_attempt');
    if (
      slot.stall_pending !== undefined &&
      slot.stall_pending !== 'recorded' &&
      typeof slot.stall_pending !== 'boolean'
    )
      throw new Error('Invalid stall_pending');
    if (
      slot.work_counts !== undefined &&
      (!Array.isArray(slot.work_counts) ||
        slot.work_counts.length > MAX_CALLS ||
        slot.work_counts.some(
          (pair) =>
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            typeof pair[0] !== 'string' ||
            pair[0].length > MAX_CALL_ID ||
            !Number.isSafeInteger(pair[1]) ||
            pair[1] < 1
        ))
    ) {
      throw new Error(`Slot ${slot.id}: invalid work_counts`);
    }
    if (
      slot.process_retries !== undefined &&
      (!Number.isSafeInteger(slot.process_retries) || slot.process_retries < 0)
    ) {
      throw new Error(`Slot ${slot.id}: process_retries must be a non-negative integer`);
    }
    if (!Number.isInteger(slot.recoveries) || slot.recoveries < 0) {
      throw new Error(`Slot ${slot.id}: recoveries must be a non-negative integer`);
    }
    if (slot.gen !== undefined && (!Number.isInteger(slot.gen) || (slot.gen as number) < 0)) {
      throw new Error(`Slot ${slot.id}: gen must be a non-negative integer or absent (legacy)`);
    }
    // Three slot fields share one shape — optional (absent on a legacy slot),
    // nullable, otherwise an ISO date. One check rather than three copies of
    // the same six lines, so the fourth such field is a list entry.
    for (const field of [
      'fenced_at',
      'spawned_at',
      'stale_milestone_ignored_for',
      'progress_milestone_since',
    ] as const) {
      const value = slot[field];
      if (value !== null && value !== undefined && !isIsoDateString(value)) {
        throw new Error(`Slot ${slot.id}: ${field} must be an ISO date string or null`);
      }
    }
    if (
      slot.progress_milestone_ticks !== undefined &&
      (!Number.isInteger(slot.progress_milestone_ticks) ||
        (slot.progress_milestone_ticks as number) < 0)
    ) {
      throw new Error(
        `Slot ${slot.id}: progress_milestone_ticks must be a non-negative integer or absent (legacy)`
      );
    }
    // #683: the fence's trail coordinates are plain strings or null — never
    // used for identity matching (run id + generation decides that), only to
    // NAME the trail record the bind/release posts describe. #844's kill
    // timestamps share the same string-or-null shape.
    for (const field of [
      'run_id',
      'fence_phase',
      'kill_sent_at',
      'kill_escalated_at',
      'kill_ineffective_at',
    ] as const) {
      const value = slot[field];
      if (value !== null && value !== undefined && typeof value !== 'string') {
        throw new Error(`Slot ${slot.id}: ${field} must be a string or null`);
      }
    }
    if (
      slot.log_offset_at_spawn !== null &&
      slot.log_offset_at_spawn !== undefined &&
      (!Number.isInteger(slot.log_offset_at_spawn) || (slot.log_offset_at_spawn as number) < 0)
    ) {
      throw new Error(
        `Slot ${slot.id}: log_offset_at_spawn must be a non-negative integer or null`
      );
    }
    if (!isIsoDateString(slot.updated_at)) {
      throw new Error(`Slot ${slot.id}: updated_at must be an ISO date string`);
    }
    if (slot.status === 'idle' && slot.unit !== null) {
      throw new Error(`Slot ${slot.id}: idle slot must not hold a unit`);
    }
    if (slot.status !== 'idle' && slot.unit === null) {
      throw new Error(`Slot ${slot.id}: non-idle slot must hold a unit`);
    }
  }
  if (!Number.isInteger(obj.next_slot_id) || (obj.next_slot_id as number) < 1) {
    throw new Error('next_slot_id must be a positive integer');
  }
  if (
    obj.last_pr_poll_at !== null &&
    obj.last_pr_poll_at !== undefined &&
    !isIsoDateString(obj.last_pr_poll_at)
  ) {
    throw new Error('last_pr_poll_at must be an ISO date string or null');
  }
  if (
    obj.last_label_poll_at !== null &&
    obj.last_label_poll_at !== undefined &&
    !isIsoDateString(obj.last_label_poll_at)
  ) {
    throw new Error('last_label_poll_at must be an ISO date string or null');
  }
  if (
    obj.consecutive_suspect_dispatches !== undefined &&
    (!Number.isInteger(obj.consecutive_suspect_dispatches) ||
      (obj.consecutive_suspect_dispatches as number) < 0)
  ) {
    throw new Error('consecutive_suspect_dispatches must be a non-negative integer');
  }
  if (
    obj.last_suspect_dispatch_unit !== null &&
    obj.last_suspect_dispatch_unit !== undefined &&
    typeof obj.last_suspect_dispatch_unit !== 'string'
  ) {
    throw new Error('last_suspect_dispatch_unit must be a string or null');
  }
  // The pair is a single fact (#505): zero consecutive suspects has no "last
  // unit", and a nonzero streak always has one. A legacy state with BOTH
  // fields absent trivially satisfies this (0 and null are the defaults
  // below) — the check only rejects a state where the two disagree.
  {
    const effectiveCount = (obj.consecutive_suspect_dispatches as number | undefined) ?? 0;
    const effectiveUnit = (obj.last_suspect_dispatch_unit as string | undefined) ?? null;
    if ((effectiveCount === 0) !== (effectiveUnit === null)) {
      throw new Error(
        'consecutive_suspect_dispatches and last_suspect_dispatch_unit must agree: zero ⇔ null'
      );
    }
  }
  if (
    obj.consecutive_dispatch_api_errors !== undefined &&
    (!Number.isInteger(obj.consecutive_dispatch_api_errors) ||
      (obj.consecutive_dispatch_api_errors as number) < 0)
  ) {
    throw new Error('consecutive_dispatch_api_errors must be a non-negative integer');
  }
  if (
    obj.dispatch_pause_reset_at !== null &&
    obj.dispatch_pause_reset_at !== undefined &&
    typeof obj.dispatch_pause_reset_at !== 'string'
  ) {
    throw new Error('dispatch_pause_reset_at must be a string or null');
  }
  if (
    obj.last_tick_failure !== null &&
    obj.last_tick_failure !== undefined &&
    (typeof obj.last_tick_failure !== 'object' ||
      !isIsoDateString((obj.last_tick_failure as { at?: unknown }).at) ||
      typeof (obj.last_tick_failure as { detail?: unknown }).detail !== 'string')
  ) {
    throw new Error('last_tick_failure must be an { at, detail } object or null');
  }
  if (obj.paused_at !== null && obj.paused_at !== undefined && !isIsoDateString(obj.paused_at)) {
    throw new Error('paused_at must be an ISO date string or null');
  }
  // One-directional, unlike the suspect-dispatch pair's "zero ⇔ null"
  // agreement (#629 review): a confirmed failure with no reset time is valid
  // (`count > 0, resetAt === null` — the provider didn't supply one), so only
  // the reverse is checked — a reset time can never outlive a streak that has
  // already cleared to zero.
  if (
    obj.dispatch_pause_reset_at !== null &&
    obj.dispatch_pause_reset_at !== undefined &&
    ((obj.consecutive_dispatch_api_errors as number | undefined) ?? 0) === 0
  ) {
    throw new Error(
      'dispatch_pause_reset_at must be null when consecutive_dispatch_api_errors is 0'
    );
  }

  // Migration: pre-#464 (1.0.0) slots carry no branch/last_head/pid_start —
  // backfill null so the returned state always has the current shape. Pre-#468
  // (1.1.0) entries carry no pr/cleanup and the state no last_pr_poll_at.
  // Pre-#472 (1.2.0) entries carry no failure_evidence and batches none of the
  // recovery fields. Pre-#500 (1.3.0) slots carry no role — inferred below
  // (entry-status first, phase as a fallback; see the function doc comment).
  // Pre-#504 (1.5.0) slots carry no gen/fenced_at — backfilled below.
  const rawEntries = obj.entries as QueueEntry[];
  const inferSlotRole = (slot: SlotEntry): SlotRole => {
    const issue = issueOfUnit(slot.unit);
    const entry = issue === null ? undefined : rawEntries.find((e) => e.issue === issue);
    if (
      entry !== undefined &&
      entry.status === 'shipped' &&
      entry.pr !== null &&
      entry.cleanup !== null
    ) {
      return 'report';
    }
    return slot.phase === 'report' ? 'report' : 'cycle';
  };
  const slots = (obj.slots as SlotEntry[]).map((slot) => ({
    ...slot,
    branch: slot.branch ?? null,
    last_head: slot.last_head ?? null,
    pid_start: slot.pid_start ?? null,
    role: slot.role ?? inferSlotRole(slot),
    // Pre-#504 (1.5.0) slots ran before fencing existed, so by definition they
    // own the unfenced generation and have no takeover pending.
    gen: slot.gen ?? 0,
    fenced_at: slot.fenced_at ?? null,
    // Pre-#524 (1.6.0) slots carry no spawned_at/log_offset_at_spawn — their
    // in-flight duration and log boundary (if any) are unknown, not zero, so
    // both backfill to null like fenced_at.
    spawned_at: slot.spawned_at ?? null,
    log_offset_at_spawn: slot.log_offset_at_spawn ?? null,
    // Pre-#610 (1.11.0) slots journalled `stale-milestone-ignored` once per
    // tick with no per-dispatch marker at all — null is exact, not a guess:
    // nothing was ever recorded for any dispatch under the old behavior.
    stale_milestone_ignored_for: slot.stale_milestone_ignored_for ?? null,
    // Pre-#682 (1.16.0) slots carried no milestone-progress dedup marker —
    // no progress streak was ever recorded under the old behavior, so
    // null/null/0 is exact, not a guess.
    progress_milestone_for: slot.progress_milestone_for ?? null,
    progress_milestone_since: slot.progress_milestone_since ?? null,
    progress_milestone_ticks: slot.progress_milestone_ticks ?? 0,
    // Pre-#683 (1.16.0) slots recorded no fence trail coordinates — a legacy
    // fence-holding slot's bind/release then cannot name its trail, which
    // degrades to today's behavior (no bind, no release; stale-on-read still
    // unblocks successors), so null/null is the honest backfill.
    run_id: slot.run_id ?? null,
    fence_phase: slot.fence_phase ?? null,
    // 1.28.0 → 1.29.0 (#844): no kill was ever tracked before the SIGKILL
    // escalation existed — null/null is exact, not a guess.
    kill_sent_at: slot.kill_sent_at ?? null,
    kill_escalated_at: slot.kill_escalated_at ?? null,
    kill_ineffective_at: slot.kill_ineffective_at ?? null,
  }));
  const entries = (obj.entries as QueueEntry[]).map((entry) => ({
    ...entry,
    pr: entry.pr ?? null,
    cleanup: entry.cleanup ?? null,
    failure_evidence: entry.failure_evidence ?? null,
    // Pre-#565 (1.9.0) entries carry no priority — DEFAULT_ISSUE_PRIORITY is
    // the current default for a fresh entry, so it is exact, not a guess:
    // nothing before this field existed was ever weighted differently. `??`
    // also backfills an explicit `null` (a hand-edited state.json's natural
    // spelling of "no priority set") the same as a genuinely absent key.
    priority: entry.priority ?? DEFAULT_ISSUE_PRIORITY,
    // Pre-#713 entries always dispatched through the project default, so null
    // is an exact migration rather than a guessed profile.
    dispatch_profile: entry.dispatch_profile ?? null,
    // Pre-#771 entries had no review level; every one of them was reviewed
    // `light` (slot) or ran a full cycle (full), so `light` is exact.
    review: entry.review ?? 'light',
    // Pre-#632 (1.13.0) entries carry none of these four — no dedup marker
    // was ever recorded under the old once-per-tick behavior, so null/0 is
    // exact, not a guess.
    ground_truth_unreachable_since: entry.ground_truth_unreachable_since ?? null,
    ground_truth_unreachable_ticks: entry.ground_truth_unreachable_ticks ?? 0,
    // Pre-#637 (1.29.0) entries carry no condition key; an in-flight streak
    // simply adopts the first key reported after load (null !== key starts a
    // fresh streak once, which is at worst one extra journal line).
    ground_truth_unreachable_condition: entry.ground_truth_unreachable_condition ?? null,
    pr_watch_waiting_since: entry.pr_watch_waiting_since ?? null,
    pr_watch_waiting_ticks: entry.pr_watch_waiting_ticks ?? 0,
    // Pre-#776 entries were never flagged stale-closed — null is exact.
    stale_closed_at: entry.stale_closed_at ?? null,
    // Pre-#900 entries carry no hold-tick counter — 0 restarts the streak.
    stale_closed_ticks: entry.stale_closed_ticks ?? 0,
  }));
  const batches = (obj.batches as BatchEntry[]).map((batch) => ({
    ...batch,
    anchor: batch.anchor ?? null,
    branch: batch.branch ?? null,
    // Pre-#565 (1.9.0) batches carry no priority — DEFAULT_BATCH_PRIORITY is
    // the value a batch created under this feature with no explicit
    // `batch_priority` gets, so backfilling to it is exact, not a guess.
    priority: batch.priority ?? DEFAULT_BATCH_PRIORITY,
    // Pre-#523 (1.6.0) batches carry neither field — no batch has ever been
    // dispatched under them, so null/[] is exact, not a guess.
    worktree: batch.worktree ?? null,
    // Pre-#561 batches carry no `pool_claimed` key at all — batch-setup had
    // no pool integration yet, so `false` (cold-only) is exact, not a guess.
    pool_claimed: batch.pool_claimed ?? false,
    // 1.17.0 → 1.18.0 (#677): batches written before member worktrees carry
    // neither field — members ran in the shared batch worktree (§C.4), so
    // `null`/`null`/`false` are exact, not guesses.
    member_branch: batch.member_branch ?? null,
    member_worktree: batch.member_worktree ?? null,
    member_pool_claimed: batch.member_pool_claimed ?? false,
    // 1.18.0 → 1.19.0 (#707): batches written before dispatch profiles carry
    // no such key — they always dispatched the config's default profile, so
    // `null` is exact, not a guess.
    dispatch_profile: batch.dispatch_profile ?? null,
    run_id: batch.run_id ?? null,
    ranges: batch.ranges ?? [],
    pr: batch.pr ?? null,
    eviction_groups: batch.eviction_groups ?? [],
    evictions: batch.evictions ?? [],
    fix_attempts: batch.fix_attempts ?? [],
    rebase_attempts: batch.rebase_attempts ?? 0,
    // Pre-#583 batches carry neither field — the incremental gate never
    // produced a non-ok verdict under them (or the field simply didn't
    // exist yet), so `{}`/`null` are exact, not guesses.
    // #681: records written between #583 and #681 lack `duration_ms` —
    // normalized to `null` here so the record type (`number | null`) is
    // truthful about every persisted shape, not just freshly written ones.
    member_gates: Object.fromEntries(
      Object.entries(batch.member_gates ?? {}).map(([issue, gate]) => [
        issue,
        { ...gate, duration_ms: gate.duration_ms ?? null },
      ])
    ),
    blocked_reason: batch.blocked_reason ?? null,
    // Pre-#630 (1.12.0) batches carry none of these three — `pr-watch-failed`
    // was journalled with no dedup marker at all, so null/null/0 (no streak
    // recorded) is exact, not a guess.
    pr_watch_failed_reason: batch.pr_watch_failed_reason ?? null,
    pr_watch_failed_since: batch.pr_watch_failed_since ?? null,
    pr_watch_failed_ticks: batch.pr_watch_failed_ticks ?? 0,
    // 1.24.0 → 1.25.0 (#789): pre-existing batches never had the automatic
    // PR-detection lookup run against them — no ambiguity streak has ever
    // been recorded, so null/null/0 is exact, not a guess.
    pr_detect_ambiguous_reason: batch.pr_detect_ambiguous_reason ?? null,
    pr_detect_ambiguous_since: batch.pr_detect_ambiguous_since ?? null,
    pr_detect_ambiguous_ticks: batch.pr_detect_ambiguous_ticks ?? 0,
    // Pre-#768 batches never recorded an anchor close — null ("not verified
    // closed") is exact: the engine re-checks it once and records it.
    anchor_closed_at: batch.anchor_closed_at ?? null,
    anchor_close_failed_reason: batch.anchor_close_failed_reason ?? null,
    anchor_close_failed_since: batch.anchor_close_failed_since ?? null,
    anchor_close_failed_ticks: batch.anchor_close_failed_ticks ?? 0,
    // 1.22.0 → 1.23.0 (#809): every batch written before parallel member
    // dispatch ran serially. `null` (not `'serial'`) keeps a still-`ready`
    // batch free to choose its mode at the claim; past `ready`, a null mode
    // reads as serial (`isParallelBatch`), so an in-flight batch never flips.
    member_dispatch: batch.member_dispatch ?? null,
    member_runs: (batch.member_runs ?? []).map((run) => ({
      ...run,
      pool_claimed: run.pool_claimed ?? false,
      gate_inconclusive: run.gate_inconclusive ?? null,
      torn_down: run.torn_down ?? false,
      // 1.27.0 → 1.28.0 (#855): no failed teardown was ever recorded — the
      // old code marked a failed one torn down — so null is exact.
      teardown_failed_at: run.teardown_failed_at ?? null,
    })),
    // 1.25.0 → 1.26.0 (#832): no tail/report exit was ever counted before
    // the respawn cap existed — `null` is exact, not a guess.
    agent_exits: batch.agent_exits ?? null,
    // 1.26.0 → 1.27.0 (#822): nobody was re-prompted before the rule existed.
    reprompted_members: batch.reprompted_members ?? [],
    // 1.27.0 → 1.28.0 (#855): the keep decision was never persisted. Infer
    // it, defaulting to KEEP: a `done` batch still carrying a live member run
    // may be a members-closed batch the old engine reconciled after its
    // safety net had already run that tick — its trees may hold unpushed
    // work. A normally finished batch tore every run down, so at worst this
    // leaves a crash-stranded tree for `sched status` to name.
    worktree_kept:
      batch.worktree_kept ??
      (batch.status === 'done' && (batch.member_runs ?? []).some((run) => run.torn_down !== true)),
    // 1.23.0 → 1.24.0 (#810): no backfill — `evictions[].kind`/`branch` and
    // `failure_evidence.branch` are optional (absent = a pre-#810 `evicted`
    // record with no recorded branch), and `handed-back` is a new status no
    // older state can contain.
  }));

  return {
    ...(data as SchedState),
    schema_version: SCHEMA_VERSION,
    entries,
    batches,
    slots,
    last_pr_poll_at: obj.last_pr_poll_at ?? null,
    // Pre-#544 (1.8.0) states carry no label-poll timestamp. Null is exact:
    // no label re-check has ever run under them, so the first tick after the
    // upgrade should poll immediately rather than wait out a throttle window
    // it has no evidence for.
    last_label_poll_at: (obj.last_label_poll_at as string | undefined) ?? null,
    // Pre-#505 (1.4.0) states carry neither field — no suspect dispatches
    // have ever been observed under them, so 0/null is exactly correct, not
    // a lossy guess.
    consecutive_suspect_dispatches: (obj.consecutive_suspect_dispatches as number | undefined) ?? 0,
    last_suspect_dispatch_unit: (obj.last_suspect_dispatch_unit as string | undefined) ?? null,
    // Pre-#629 states carry neither field — no confirmed dispatch failures
    // have ever been observed under them, so 0/null is exactly correct.
    consecutive_dispatch_api_errors:
      (obj.consecutive_dispatch_api_errors as number | undefined) ?? 0,
    dispatch_pause_reset_at: (obj.dispatch_pause_reset_at as string | undefined) ?? null,
    // Pre-#635 states did not retain failed tick context, so null is exact.
    last_tick_failure:
      (obj.last_tick_failure as SchedState['last_tick_failure'] | undefined) ?? null,
    // Pre-#776 states never recorded when a pause began — null reads as
    // "paused, duration unknown" in `sched status`, never as a fresh pause.
    paused_at: (obj.paused_at as string | undefined) ?? null,
  };
}

// --- Generic transition machinery ---

interface Transitionable {
  status: string;
  updated_at: string;
}

function transition<T extends Transitionable>(
  kind: 'issue' | 'batch' | 'slot',
  allowed: (from: string) => string[],
  current: T,
  to: string,
  patch: Partial<T>,
  now: Date
): T {
  const from = current.status;
  if (!allowed(from).includes(to)) {
    throw new IllegalTransitionError(kind, from, to);
  }
  return { ...current, ...patch, status: to as T['status'], updated_at: now.toISOString() };
}

// --- Issue transitions ---

export function transitionIssue(
  state: SchedState,
  issue: number,
  to: IssueStatus,
  patch: Partial<QueueEntry> = {},
  now: Date = new Date()
): SchedState {
  const idx = state.entries.findIndex((e) => e.issue === issue);
  if (idx === -1) {
    throw new SchedNotFoundError(`Queue entry not found: ${issue}`);
  }
  const entries = [...state.entries];
  entries[idx] = transition(
    'issue',
    (from) => allowedIssueTransitions(from as IssueStatus),
    entries[idx],
    to,
    patch,
    now
  );
  return { ...state, entries };
}

// --- Batch transitions ---

export function transitionBatch(
  state: SchedState,
  batchId: string,
  to: BatchStatus,
  patch: Partial<BatchEntry> = {},
  now: Date = new Date()
): SchedState {
  const idx = state.batches.findIndex((b) => b.id === batchId);
  if (idx === -1) {
    throw new SchedNotFoundError(`Batch not found: ${batchId}`);
  }
  const batches = [...state.batches];
  batches[idx] = transition(
    'batch',
    (from) => BATCH_TRANSITIONS[from as BatchStatus],
    batches[idx],
    to,
    patch,
    now
  );
  return { ...state, batches };
}

// --- Slot transitions ---

/**
 * The cleared (unit-less) half of an idle slot — the single definition of
 * "empty slot" (#500), shared by `transitionSlot`'s `idle` reset and
 * `assignToIdleSlot`'s lazily-materialized new slot (`scheduler.ts`), so a
 * field added here cannot be remembered in one and forgotten in the other.
 * `role` resets to `'cycle'` — a released slot's prior role is recoverable
 * only from `events.jsonl` (`assigned`/`spawned` carry `detail: 'report
 * agent'`), never from the idle slot itself.
 */
/**
 * The `QueueEntry` journal-dedup markers (#632), zeroed. Follows
 * `CLEARED_SLOT_FIELDS`' precedent for the same reason (#633): these values
 * are restated at every entry-creation and requeue site, and a fifth marker
 * added later must not be remembered in one and forgotten in another.
 */
export const CLEARED_ENTRY_DEDUP_MARKERS = {
  ground_truth_unreachable_since: null,
  ground_truth_unreachable_ticks: 0,
  ground_truth_unreachable_condition: null,
  pr_watch_waiting_since: null,
  pr_watch_waiting_ticks: 0,
  // #776: a requeue is a fresh attempt — the stale-closed flag belonged to
  // the previous dispatch's recovery, not to the new one.
  stale_closed_at: null,
  stale_closed_ticks: 0,
  base_wait_checked_at: null,
  base_wait_unanswered: 0,
} as const;

/** The `BatchEntry` `anchor-close-failed` dedup marker (#768), zeroed. */
export const CLEARED_ANCHOR_CLOSE_FAILED_FIELDS = {
  anchor_close_failed_reason: null,
  anchor_close_failed_since: null,
  anchor_close_failed_ticks: 0,
} as const;

/** The `BatchEntry` `pr-watch-failed` dedup marker (#630), zeroed. */
export const CLEARED_PR_WATCH_FIELDS = {
  pr_watch_failed_reason: null,
  pr_watch_failed_since: null,
  pr_watch_failed_ticks: 0,
} as const;

/** The `BatchEntry` `pr-detect-ambiguous` dedup marker (#789), zeroed. */
export const CLEARED_PR_DETECT_AMBIGUOUS_FIELDS = {
  pr_detect_ambiguous_reason: null,
  pr_detect_ambiguous_since: null,
  pr_detect_ambiguous_ticks: 0,
} as const;

/**
 * `pr_detect_ambiguous_reason`'s one value (#789 review) — a named constant
 * rather than a string literal repeated at the site that sets it and every
 * test that asserts on it, so the two can never drift silently.
 */
export const PR_DETECT_AMBIGUOUS_REASON = 'ambiguous-merged-pr' as const;

export const CLEARED_SLOT_FIELDS = {
  unit: null,
  pid: null,
  pid_start: null,
  phase: null,
  role: 'cycle' as const,
  branch: null,
  last_head: null,
  // #504: a released slot owns no runstate generation and has no takeover in
  // flight — the next unit assigned here starts unfenced at generation 0.
  gen: 0,
  fenced_at: null,
  // #524: a released slot holds no dispatch — its next spawn stamps these fresh.
  spawned_at: null,
  log_offset_at_spawn: null,
  work_counts: undefined,
  stall_pending: undefined,
  fence_attempt: undefined,
  // #610: a released slot owns no dispatch to have journalled a stale
  // milestone for.
  stale_milestone_ignored_for: null,
  // #682: a released slot holds no unit whose milestone streak could persist —
  // the next unit assigned here journals its first milestone fresh.
  progress_milestone_for: null,
  progress_milestone_since: null,
  progress_milestone_ticks: 0,
  // #683: a released slot holds no fence — the next takeover's fence stamps
  // these fresh at write time.
  run_id: null,
  fence_phase: null,
  // #844: a released slot is waiting on no agent to die.
  kill_sent_at: null,
  kill_escalated_at: null,
  kill_ineffective_at: null,
};

export function transitionSlot(
  state: SchedState,
  slotId: number,
  to: SlotStatus,
  patch: Partial<SlotEntry> = {},
  now: Date = new Date()
): SchedState {
  const idx = state.slots.findIndex((s) => s.id === slotId);
  if (idx === -1) {
    throw new SchedNotFoundError(`Slot not found: ${slotId}`);
  }
  const slots = [...state.slots];
  const clearing = to === 'idle' ? CLEARED_SLOT_FIELDS : {};
  const resetting = to === 'idle' ? { recoveries: 0, process_retries: 0 } : {};
  slots[idx] = transition(
    'slot',
    (from) => allowedSlotTransitions(from as SlotStatus),
    slots[idx],
    to,
    { ...clearing, ...resetting, ...patch },
    now
  );
  return { ...state, slots };
}

/**
 * Whether a member's work is already green — terminal, or merged (§F.8
 * "nothing green is discarded"). Such a member is never requeued and never
 * counted as unshipped. The single definition of "green": eviction, dissolve
 * and the operator abandon path all ask this question, and two answers to it
 * would be two different meanings of the invariant they exist to uphold.
 */
export function isPreservedMember(entry: QueueEntry): boolean {
  return TERMINAL_ISSUE_STATUSES.has(entry.status) || SATISFIED_ISSUE_STATUSES.has(entry.status);
}

/**
 * Whether a slot holds a #468 report agent. The single definition of "is
 * this a report agent?" (#500) — `spawnUnit`'s respawn check, `enterRecovery`'s
 * escalation ladder, and `effectiveClosedSignal`'s completion-suppression all
 * ask this question; two answers to it is exactly how #500 happened.
 */
export function isReportSlot(slot: SlotEntry): boolean {
  return slot.role === 'report';
}

/**
 * Patch a batch's RECORDS and COUNTERS (evictions, fix attempts, rebase count)
 * without a status change. `status` and `id` are excluded on purpose: every
 * status change goes through `transitionBatch`'s typed rails, never a
 * hand-written assignment.
 *
 * `touchUpdatedAt` defaults to `true`, but `reconcilePrWatch`'s dedup writes
 * pass `false` for the same reason `patchEntry`'s do (#633): a silent tick
 * that only increments `pr_watch_failed_ticks` is bookkeeping, not activity,
 * and bumping `updated_at` on every reconcile makes a batch that has been
 * blocked for hours read as freshly-touched in `sched status --json` and in
 * `readiness.ts`'s age tiebreak.
 */
export function patchBatch(
  state: SchedState,
  batchId: string,
  patch: Omit<Partial<BatchEntry>, 'id' | 'status'>,
  now: Date = new Date(),
  touchUpdatedAt = true
): SchedState {
  return {
    ...state,
    batches: state.batches.map((b) =>
      b.id === batchId
        ? { ...b, ...patch, ...(touchUpdatedAt ? { updated_at: now.toISOString() } : {}) }
        : b
    ),
  };
}

/**
 * Patch a `QueueEntry`'s METADATA (the ground-truth-unreachable/pr-watch-
 * waiting dedup markers, #632) without a status change — mirrors
 * `patchBatch`/`patchSlot`. `status` and `issue` are excluded on purpose:
 * every status change goes through `transitionIssue`'s typed rails, never a
 * hand-written assignment.
 *
 * `touchUpdatedAt` defaults to `true` to match `patchBatch`/`patchSlot`, but
 * the dedup markers' own writes pass `false`: unlike a batch or a slot,
 * `QueueEntry.updated_at` is already load-bearing elsewhere as a meaningful
 * clock — `isStaleFailedPark`'s 7-day reconcile window, `status.ts`'s
 * "parked since" display, `readiness.ts`'s dispatch-order tiebreak. A silent
 * dedup tick (no journal line, marker only incremented) bumping it would
 * make a 7-day-stale failed park look freshly-failed forever for as long as
 * its ground-truth poll kept failing, and would reset "parked since" on
 * every merge-not-closed re-poll — both regressions this flag exists to
 * avoid.
 */
export function patchEntry(
  state: SchedState,
  issue: number,
  patch: Omit<Partial<QueueEntry>, 'issue' | 'status'>,
  now: Date = new Date(),
  touchUpdatedAt = true
): SchedState {
  // The same runtime rail `patchSlot` carries, for the same reason (#633):
  // TypeScript's excess-property check fires for object LITERALS only, so an
  // `Omit` cannot stop a patch that arrives as a `Partial<QueueEntry>`
  // variable — which is precisely how `journalConditionIfDue`'s `withMarker`
  // callback returns its patch — from carrying `status` and writing an issue
  // state behind `transitionIssue`'s back.
  const { issue: _issue, status: _status, ...safe } = patch as Partial<QueueEntry>;
  return {
    ...state,
    entries: state.entries.map((e) =>
      e.issue === issue
        ? { ...e, ...safe, ...(touchUpdatedAt ? { updated_at: now.toISOString() } : {}) }
        : e
    ),
  };
}

/**
 * Patch a slot's METADATA (pid/phase/branch/last_head/last_progress/the
 * stale-milestone marker) without a status change — mirrors `patchBatch`.
 * These fields are data, not machine states — RFC-0001 §D.3 keeps them
 * alongside the status so the transition tables stay pure. `status` and `id`
 * are excluded on purpose: every status change goes through
 * `transitionSlot`'s typed rails, never a hand-written assignment.
 * Was `engine.ts`'s own private `patchSlot` (#524); moved here (#610) so
 * `batch-dispatch.ts` — a deliberately separate dispatcher (RFC-0001 §C.4)
 * that never imports from `engine.ts` — can patch a slot in place too,
 * without a second hand-rolled copy of the same three-line mutation.
 *
 * `now` defaults to the wall clock to match `patchBatch`, but every caller
 * on the tick path must pass the injected `deps.now()`: an `updated_at` from
 * a different clock than the tick's journal entries de-correlates the two.
 */
export function patchSlot(
  state: SchedState,
  slotId: number,
  patch: Omit<Partial<SlotEntry>, 'id' | 'status'>,
  now: Date = new Date()
): SchedState {
  // A runtime rail, not just a type-level one: TypeScript's excess-property
  // check fires for object LITERALS only, so an `Omit` cannot stop a patch
  // that arrives as a `Partial<SlotEntry>` variable from carrying `status`
  // and writing a slot state the `TRANSITIONS` table never allowed. Now that
  // this is exported (`index.ts`), that path is reachable from outside the
  // package.
  const { id: _id, status: _status, ...safe } = patch as Partial<SlotEntry>;
  return {
    ...state,
    slots: state.slots.map((s) =>
      s.id === slotId ? { ...s, ...safe, updated_at: now.toISOString() } : s
    ),
  };
}

/**
 * Merge new eviction records into a batch's `evictions[]`, skipping any whose
 * `issue` is already recorded (#595) — the one place that appends to
 * `evictions[]`, shared by `recovery.ts`'s `evictMembers` and
 * `batch-dispatch.ts`'s `evictMemberDirectly` so neither call site can
 * duplicate a member's eviction record no matter how many times it is asked
 * to evict the same issue. `duplicate` is returned so the caller can journal
 * an explicit warning instead of silently dropping the second attempt.
 */
export function appendEvictions(
  batch: BatchEntry,
  records: readonly EvictionRecord[]
): { evictions: EvictionRecord[]; appended: EvictionRecord[]; duplicate: EvictionRecord[] } {
  const { appended, duplicate } = partitionByIssue(
    new Set(batch.evictions.map((e) => e.issue)),
    records
  );
  return { evictions: [...batch.evictions, ...appended], appended, duplicate };
}

/**
 * One record per distinct evicted issue, first occurrence kept (#595) — the
 * read-side half of `appendEvictions`, for a `state.json` persisted before
 * that fix shipped and still carrying duplicate records for one member.
 * Shares `partitionByIssue` with the append path so "which record is the
 * member's eviction" has exactly one definition.
 */
export function distinctEvictions(records: readonly EvictionRecord[]): EvictionRecord[] {
  return partitionByIssue(new Set<number>(), records).appended;
}

/**
 * Whether `run` is a member tree the scheduler has LEFT on disk for the
 * operator (#834/#855): its batch is terminal, the run is not torn down, and
 * nothing will tear it down any more — every run of a `done` batch (a kept
 * batch's, or one a crash stranded), or a `stopped`/`dissolved` batch's run
 * whose teardown already failed (a still-pending one of those is the
 * terminal-batch safety net's next tick, not a leftover). One definition for
 * `sched status`'s `kept-worktree` warning and `reconcileKeptWorktrees`.
 */
export function isLeftoverMemberRun(batch: BatchEntry, run: MemberRun): boolean {
  if (run.torn_down || !TERMINAL_BATCH_STATUSES.has(batch.status)) return false;
  return batch.status === 'done' || run.teardown_failed_at !== null;
}

/** The `eviction-duplicate` journal detail — one wording for both eviction rails (#595). */
export function duplicateEvictionDetail(
  issue: number,
  reason: string,
  prior?: EvictionRecord
): string {
  const first = prior ? ` (first: ${prior.reason} at ${prior.at})` : '';
  return `${reason} — issue #${issue} is already recorded as evicted${first}; no second record written and no second requeue`;
}

/** Split `records` into first-seen and repeat by `issue`, growing `seen` as it goes. */
function partitionByIssue(
  seen: Set<number>,
  records: readonly EvictionRecord[]
): { appended: EvictionRecord[]; duplicate: EvictionRecord[] } {
  const appended: EvictionRecord[] = [];
  const duplicate: EvictionRecord[] = [];
  for (const record of records) {
    if (seen.has(record.issue)) {
      duplicate.push(record);
      continue;
    }
    seen.add(record.issue);
    appended.push(record);
  }
  return { appended, duplicate };
}

/**
 * Put one batch member back on the queue, whatever batch state it was in
 * (RFC-0001 §D.1 "in-work/committed → evicted(reason) → requeued", §F.8
 * "nothing green is discarded").
 *
 * The single requeue path — `abandonBatch` (operator dissolve), an operator's
 * `sched requeue` of a parked member (`requeueParkedMember`, #810), the
 * aggregate-suite eviction (`evictMembers`), and a dissolve's unstarted
 * members / half-batch split (#472) — so the "which edge applies from here?"
 * question is answered once. (Per-member evictions and hand-backs on the
 * executing rail PARK through `parkMember` instead, #810.)
 *
 * - already terminal or shipped → left alone, `requeued: false`
 * - never reached the batch rail (`queued`/`classified`), or already on the
 *   requeue rail (`requeued`) → metadata retag only; there is no status edge to
 *   take, and re-transitioning `requeued → requeued` would throw
 * - parked (`evicted` / `handed-back`) → the one remaining edge, `→ requeued`
 *   — keeping the dispatch profile stamped at park time (#810)
 * - anything else active → the full failure rail, `→ evicted → requeued`
 *
 * `target` is where the member goes next: full-cycle (`{ mode: 'full', batch:
 * null }`) or a fresh half-batch (`{ mode: 'slot', batch: '<id>-a' }`).
 */
export function requeueMember(
  state: SchedState,
  issue: number,
  target: { mode: CycleMode; batch: string | null },
  reason: string,
  now: Date = new Date(),
  // Deliberately narrower than `Partial<QueueEntry>`: this path patches the
  // entry directly on the queued/classified/requeued short-circuit, so a wider
  // type would let a caller write `status` without a transition check and walk
  // straight around the state machine.
  extra: MemberExitExtra = {}
): { state: SchedState; requeued: boolean } {
  const entry = state.entries.find((e) => e.issue === issue);
  if (!entry) return { state, requeued: false };
  if (isPreservedMember(entry)) {
    return { state, requeued: false };
  }
  // #632: a requeue is a fresh attempt — a dedup streak recorded against the
  // PREVIOUS run must not suppress that same condition's first occurrence on
  // this one (`requeueMember` reuses the entry object rather than creating a
  // fresh one, so without this reset a stale marker would silently carry
  // over).
  // #771: a review=full member leaving for a full cycle keeps its strong
  // floor as a real tier (the full-cycle engine reads `entry.tier` directly)
  // and drops `review`, which only means something on a slot member.
  const reviewPatch =
    target.mode === 'full' && entry.review === 'full'
      ? { tier: memberDispatchTier(entry), review: 'light' as const }
      : {};
  // #810 (the #713 class, on the requeue rail): a member leaving its batch for
  // a full cycle keeps the batch's dispatch profile. A slot member's own
  // `dispatch_profile` is normally null — the BATCH carries it — so without
  // this every requeue silently re-ran the member on the config default
  // (observed: an `openai` batch's members requeued `dispatch_profile: null`).
  // A PARKED entry already carries the profile stamped at park time — which
  // may be a deliberate `null` (a `dispatch-profile-missing` dissolve parks on
  // the config default); re-deriving it from the batch would bring the broken
  // profile back.
  const profilePatch =
    target.mode === 'full' && !PARKED_MEMBER_STATUSES.has(entry.status)
      ? { dispatch_profile: memberDispatchProfile(state, entry) }
      : {};
  const patch = {
    ...target,
    ...reviewPatch,
    ...profilePatch,
    reason,
    ...CLEARED_ENTRY_DEDUP_MARKERS,
    // #778: a requeue is a fresh attempt, so the stale-closed flag is normally
    // cleared — but not while a `recovering` slot still holds `issue:N`. With
    // the flag gone, the next tick would read the issue via `issueClosed`,
    // which is false when gh is unreachable, and respawn a shipped issue.
    ...(state.slots.some((s) => s.unit === `issue:${issue}` && s.status === 'recovering')
      ? { stale_closed_at: entry.stale_closed_at, stale_closed_ticks: entry.stale_closed_ticks }
      : {}),
    ...extra,
  };
  if (entry.status === 'queued' || entry.status === 'classified' || entry.status === 'requeued') {
    return { state: patchEntry(state, issue, patch, now), requeued: true };
  }
  let next = state;
  if (!PARKED_MEMBER_STATUSES.has(entry.status)) {
    next = transitionIssue(next, issue, 'evicted', { reason }, now);
  }
  next = transitionIssue(next, issue, 'requeued', patch, now);
  return { state: next, requeued: true };
}

/**
 * #810: the statuses a batch member is PARKED in — out of its batch, its work
 * (if any) on its member branch, and never auto-dispatched until an operator
 * decides (`sched requeue` / `sched abandon`).
 */
export const PARKED_MEMBER_STATUSES: ReadonlySet<IssueStatus> = new Set<IssueStatus>(
  MEMBER_EXIT_KINDS
);

/**
 * Optional fields a member exit carries onto its entry (#810): the evidence
 * (reason, member branch) and — only to override the default — the dispatch
 * profile (`null` = the config default).
 */
export interface MemberExitExtra {
  failure_evidence?: FailureEvidence | null;
  dispatch_profile?: string | null;
}

/**
 * The `failure_evidence` a pre-landing member exit records (#810): no failing
 * tests, no attribution, nothing reverted — just why, and where its work is.
 */
export function memberExitEvidence(
  batchId: string,
  reason: string,
  branch: string | null,
  now: Date
): FailureEvidence {
  return {
    batch: batchId,
    reason,
    failing_tests: [],
    attribution: 'none',
    reverted_commits: [],
    branch,
    at: now.toISOString(),
  };
}

/**
 * The member branch holding `issue`'s un-landed work in `batch` (#810): its
 * parallel run's branch, else the serial current-member branch when `issue`
 * is the member in work. `null` when the batch has none recorded. (Contrast
 * `memberBranchFor` in batch-dispatch.ts, which BUILDS the name for a spawn.)
 */
export function recordedMemberBranch(batch: BatchEntry, issue: number): string | null {
  const run = batch.member_runs.find((r) => r.issue === issue);
  if (run !== undefined) return run.branch;
  if (batch.members[batch.executing_member - 1] === issue) return batch.member_branch;
  return null;
}

/**
 * #810: the members of `batch` whose work is validated and landed on its
 * integration branch — the work a dissolve must never throw away. The one
 * definition shared by the executing rail's dissolve suppression, the
 * `full` dissolve's block, `sched status`, and (#832) the tail's `{members}`
 * and its pre-dispatch check — a stopped, handed-back, evicted, parked or
 * requeued member is never `validated`, so it is never integrated.
 */
export function validatedMembersOf(state: SchedState, batch: BatchEntry): number[] {
  const exited = new Set(batch.evictions.map((e) => e.issue));
  return batch.members.filter((issue) => {
    if (exited.has(issue)) return false;
    const entry = findEntry(state, issue);
    return (
      entry !== undefined &&
      entry.mode === 'slot' &&
      entry.batch === batch.id &&
      entry.status === 'validated'
    );
  });
}

/**
 * `batch.ranges` without the members whose every recorded commit their
 * eviction reverted (#1310). `evictMembers` drops those ranges itself; state
 * written by an older engine still holds them. A range with a commit the
 * eviction did not revert stays: that code is still on the branch. This reads
 * the eviction record only; `batch-dispatch.ts` checks the branch itself before
 * it spawns a tail.
 */
export function unrevertedRanges(batch: BatchEntry): MemberRange[] {
  const reverted = new Set(batch.evictions.flatMap((e) => e.reverted_commits ?? []));
  return batch.ranges.filter(
    (r) => r.commits.length === 0 || r.commits.some((sha) => !reverted.has(sha))
  );
}

/**
 * Whether `record` evicted a member that had landed without reverting anything
 * (#1310). A record from before `unreverted` existed cannot say whether the
 * member had landed; an attributed (aggregate-suite) eviction that reverted
 * nothing is then read as "it had", because shipping evicted code is worse
 * than blocking.
 */
function leftUnreverted(record: EvictionRecord): boolean {
  if (record.unreverted !== undefined) return record.unreverted;
  return record.attribution !== 'none' && (record.reverted_commits ?? []).length === 0;
}

/** `tailMembersRefusal`'s reason prefix for an eviction that could not be verified (#1310). */
export const UNREVERTED_MEMBER_PREFIX = 'members-mismatch:unreverted-member-';

/** #1310: reason prefix of the branch check — these evicted members have commits with no revert. */
export const UNREVERTED_COMMITS_PREFIX = 'members-mismatch:unreverted-commits-';

/**
 * #832: why the tail must NOT be dispatched over `landed`, or null when it may.
 * The deterministic half of the check the tail agent itself makes before
 * integrating (the members it is told about and the members it derives from
 * the integration branch's boundary commits must agree) — made here for free
 * instead of by a strong-tier agent that then exits `members-mismatch`.
 * `batch.ranges` is the recorded boundary attribution (recomputed at every
 * landing); when nothing was ever attributed there is nothing to cross-check.
 * An evicted member is out of the way only when its commits were reverted
 * (#1310): a range with an unreverted commit, or an eviction of a landed
 * member that found no commits to revert, refuses.
 */
export function tailMembersRefusal(batch: BatchEntry, landed: readonly number[]): string | null {
  if (landed.length === 0) return 'no-landed-members';
  const unreverted = batch.evictions.filter(leftUnreverted).map((e) => e.issue);
  if (unreverted.length > 0) return `${UNREVERTED_MEMBER_PREFIX}${unreverted.join(',')}`;
  // A dropped range still proves the branch was attributed: without this, one
  // eviction that empties `ranges` would switch the whole check off.
  const everAttributed =
    batch.ranges.length > 0 || batch.evictions.some((e) => (e.reverted_commits ?? []).length > 0);
  if (!everAttributed) return null;
  const attributed = new Set(unrevertedRanges(batch).map((r) => r.issue));
  const missing = landed.filter((issue) => !attributed.has(issue));
  if (missing.length > 0) return `members-mismatch:no-boundary-commit-${missing.join(',')}`;
  // The tail derives members from the boundary commits too, and refuses when
  // the two lists disagree in EITHER direction (review-issue Aggregate Step 1).
  const landedSet = new Set(landed);
  const unlanded = [...attributed].filter((issue) => !landedSet.has(issue));
  return unlanded.length > 0
    ? `members-mismatch:unlanded-boundary-commit-${unlanded.join(',')}`
    : null;
}

/**
 * The dispatch profile a member runs on (#810): its own when it has one, else
 * its batch's. The one answer for "which provider does this member's work
 * belong to?" — a requeue and a park both carry it onto the entry.
 */
export function memberDispatchProfile(state: SchedState, entry: QueueEntry): string | null {
  if (entry.dispatch_profile !== null && entry.dispatch_profile !== undefined) {
    return entry.dispatch_profile;
  }
  if (entry.batch === null) return null;
  return findBatch(state, entry.batch)?.dispatch_profile ?? null;
}

/**
 * Park one batch member (#810): move it to `evicted` (an engine-decided
 * failure) or `handed-back` (the member's own explicit hand-back), keeping
 * `mode: 'slot'` + `batch` so the ledger still says which batch it left, and
 * stamping the evidence (reason, member branch) and the batch's dispatch
 * profile onto the entry. Nothing is requeued: an operator's `sched requeue`
 * is the only way on, and it then continues from `failure_evidence.branch`
 * on the recorded profile.
 *
 * Replaces the pre-#810 automatic `requeueMember(..., { mode: 'full' })` on
 * the eviction rail, which restarted the member from the base branch on the
 * config-default provider — discarding its commits and its profile.
 *
 * Already terminal / shipped / parked → left alone (`parked: false`).
 */
export function parkMember(
  state: SchedState,
  issue: number,
  kind: MemberExitKind,
  reason: string,
  now: Date = new Date(),
  extra: MemberExitExtra = {}
): { state: SchedState; parked: boolean } {
  const entry = state.entries.find((e) => e.issue === issue);
  if (!entry || isPreservedMember(entry) || PARKED_MEMBER_STATUSES.has(entry.status)) {
    return { state, parked: false };
  }
  const patch = {
    reason,
    dispatch_profile: memberDispatchProfile(state, entry),
    ...CLEARED_ENTRY_DEDUP_MARKERS,
    ...extra,
  };
  // A `classified` member (evicted before its first spawn, e.g. a failed
  // worktree prep) walks the `batched` waypoint first — the same waypoint
  // `advanceMemberToInWork` walks. `queued`/`requeued` have no batch-rail
  // edge at all and are left where they are, reported as not parked.
  let next = state;
  if (entry.status === 'classified') {
    next = transitionIssue(next, issue, 'batched', {}, now);
  }
  const from = findEntry(next, issue)?.status;
  if (from === undefined || !allowedIssueTransitions(from).includes(kind)) {
    return { state, parked: false };
  }
  return { state: transitionIssue(next, issue, kind, patch, now), parked: true };
}

// --- Lookups ---

export function findEntry(state: SchedState, issue: number): QueueEntry | undefined {
  return state.entries.find((e) => e.issue === issue);
}

export function findBatch(state: SchedState, batchId: string): BatchEntry | undefined {
  return state.batches.find((b) => b.id === batchId);
}

/** The `unit` string a batch's slot carries. */
export function batchUnit(batchId: string): string {
  return `batch:${batchId}`;
}

/** The slot currently holding a batch's unit, if any. */
export function slotForBatch(state: SchedState, batchId: string): SlotEntry | undefined {
  return state.slots.find((s) => s.unit === batchUnit(batchId));
}

/**
 * The `unit` string a PARALLEL batch member's own slot carries (#809):
 * `batch:<id>#<issue>`. Distinct from {@link batchUnit} so the batch-level
 * lookups (`slotForBatch`) keep meaning "the batch's setup/tail/report/fix
 * agent" and never pick up a member's slot. `#` can never occur in a batch id
 * (enqueue's `BATCH_ID_RE`), so the two shapes cannot collide.
 */
export function batchMemberUnit(batchId: string, issue: number): string {
  return `${batchUnit(batchId)}#${issue}`;
}

/** The slot currently holding a parallel member's unit, if any (#809). */
export function slotForBatchMember(
  state: SchedState,
  batchId: string,
  issue: number
): SlotEntry | undefined {
  return state.slots.find((s) => s.unit === batchMemberUnit(batchId, issue));
}

/**
 * Every non-idle slot a batch holds (#809) — its own `batch:<id>` slot plus
 * any parallel member slots `batch:<id>#<issue>`. For the whole-batch exits
 * (stop, abandon, a terminal batch's leak repair, reconcile-error
 * containment), which must release all of them, not only the batch slot.
 */
export function slotsForBatch(state: SchedState, batchId: string): SlotEntry[] {
  const own = batchUnit(batchId);
  return state.slots.filter(
    (s) =>
      s.status !== 'idle' && s.unit !== null && (s.unit === own || s.unit.startsWith(`${own}#`))
  );
}

/** Walk one slot to idle (see {@link NEXT_TOWARD_IDLE}). */
function walkSlotIdToIdle(state: SchedState, slotId: number, now: Date): SchedState {
  let next = state;
  let slot = next.slots.find((s) => s.id === slotId);
  // Bounded: the longest real walk (recovering → failed → idle, or
  // running → exited → verifying → complete → idle) is 4 hops.
  for (let i = 0; i < 8 && slot && slot.status !== 'idle'; i++) {
    const to = NEXT_TOWARD_IDLE[slot.status];
    if (to === null) break;
    next = transitionSlot(next, slot.id, to, {}, now);
    slot = next.slots.find((s) => s.id === slotId);
  }
  return next;
}

/** Release one parallel member's slot to idle (#809); a no-op when it holds none. */
export function releaseBatchMemberSlot(
  state: SchedState,
  batchId: string,
  issue: number,
  now: Date
): SchedState {
  const slot = slotForBatchMember(state, batchId, issue);
  return slot ? walkSlotIdToIdle(state, slot.id, now) : state;
}

/** Release EVERY slot a batch holds — batch slot and member slots (#809). */
export function releaseAllBatchSlots(state: SchedState, batchId: string, now: Date): SchedState {
  let next = state;
  for (const slot of slotsForBatch(state, batchId)) next = walkSlotIdToIdle(next, slot.id, now);
  return next;
}

/** Slot statuses, in the order a walk toward `idle` passes through them. */
const NEXT_TOWARD_IDLE: Record<SlotStatus, SlotStatus | null> = {
  idle: null,
  assigned: 'idle',
  running: 'exited',
  exited: 'verifying',
  verifying: 'complete',
  complete: 'idle',
  recovering: 'failed',
  failed: 'idle',
};

/**
 * Release a batch's slot to idle, whatever status it currently holds (mirrors
 * `engine.ts`'s `walkSlotToIdle`).
 *
 * #609: this lives here, not in `batch-dispatch.ts`, because it has two
 * callers that must not disagree — the batch tick's own release path, and
 * `scheduler.ts`'s `abandonBatch`. `abandonBatch` dissolved a batch WITHOUT
 * releasing its slot, and because `runBatchTick`'s reconcile loop has no arm
 * for a terminal batch, nothing afterwards could ever release it: the slot
 * leaked for the life of the state file, with no CLI lever to recover it. One
 * operator `abandon --batch` per leaked slot, against a `max_slots` typically
 * of 3, and the scheduler starves showing nothing but a dead pid.
 *
 * #809: releases the batch's OWN slot only — never a parallel member's
 * (`batch:<id>#<issue>`); the whole-batch exits (`abandonBatch`, `stopBatch`)
 * now call {@link releaseAllBatchSlots}.
 */
export function releaseBatchSlot(state: SchedState, batchId: string, now: Date): SchedState {
  const slot = slotForBatch(state, batchId);
  return slot ? walkSlotIdToIdle(state, slot.id, now) : state;
}

/**
 * All transition tables, exposed as public API — future consumers (#464's
 * dispatcher, status previews) render next-state choices from here instead of
 * re-deriving the RFC tables.
 */
export const TRANSITIONS = {
  issue: (from: IssueStatus) => allowedIssueTransitions(from),
  batch: (from: BatchStatus) => BATCH_TRANSITIONS[from],
  slot: (from: SlotStatus) => allowedSlotTransitions(from),
};
