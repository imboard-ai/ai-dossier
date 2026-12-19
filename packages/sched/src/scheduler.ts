/**
 * The deterministic scheduler core: which units are runnable, and how idle
 * slots get filled (RFC-0001 §B — "refill is a state-machine transition, not
 * a remembered instruction").
 *
 * Everything here is a pure function of (state, config). Dispatching —
 * spawning agent processes, completion verification, stall timers — is #464;
 * this module only decides assignments and performs the typed slot/issue
 * transitions that make them durable. When `state.paused` is set, no
 * assignments are made at all (`sched pause`).
 */

import { asInt } from './enqueue';
import {
  batchBlockers,
  type DependencyBlocker,
  dependencyBlockers,
  type RunnableUnit,
  runnableUnits,
} from './readiness';
import { DISSOLVE_REFUSED_PREFIX, SUITE_UNREADABLE_REASON } from './recovery';
import {
  CLEARED_SLOT_FIELDS,
  findBatch,
  findEntry,
  PARKED_MEMBER_STATUSES,
  releaseAllBatchSlots,
  requeueMember,
  slotsForBatch,
  tailMembersRefusal,
  transitionBatch,
  transitionIssue,
  transitionSlot,
  UNREVERTED_MEMBER_PREFIX,
  validatedMembersOf,
} from './state';
import type { QueueEntry, SchedConfig, SchedState, SlotRole } from './types';
import {
  LIVE_SLOT_STATUSES,
  SchedNotFoundError,
  TERMINAL_BATCH_STATUSES,
  TERMINAL_ISSUE_STATUSES,
} from './types';

export { runnableUnits, dependencyBlockers, batchBlockers };
export type { DependencyBlocker, RunnableUnit };

/** One placement made by `computeAssignments`: slot ← unit. */
export type Assignment =
  | { slot: number; kind: 'issue'; issue: number }
  | { slot: number; kind: 'batch'; batch: string };

function unitId(unit: RunnableUnit): string {
  return unit.kind === 'issue' ? `issue:${unit.issue}` : `batch:${unit.batch}`;
}

/**
 * Fill idle slots with runnable units, bounded by `config.max_slots` (AC5):
 * `max_slots` caps LIVE slots (assigned | running | recovering), so free
 * capacity = max_slots − live. Idle slots are reused first; new slots are
 * materialized lazily (as `idle`, then transitioned `idle → assigned` — a
 * typed edge, never a synthetic mid-state).
 *
 * `kinds` restricts which unit kinds may be assigned (default: both).
 *
 * `exclude` holds unit ids that must not be placed on this call, even though
 * they are runnable. #544's label screen uses it: an issue whose hard-block
 * labels were not confirmed clear by THIS tick's read is deferred rather than
 * dispatched, which is the only way the pre-lock label snapshot can bound a
 * dispatch set that in-lock reconciliation may have grown.
 *
 * #565 — `engine.ts`'s `dispatchAssignments` is this function's sole
 * production caller for a MIXED-kind call, and it uses it as a READ-ONLY
 * oracle: it runs this with `['issue', 'batch']` purely to learn which units
 * would win each free slot under priority ordering, then discards the
 * returned `state` and re-derives its own slot ids for the issue winners
 * only. Applying a `batch`-kind assignment here for real would strand a slot
 * permanently `assigned` to `batch:<id>` with no agent ever spawned — only
 * `batch-dispatch.ts`'s own `claimAndSetup` performs the actual worktree/
 * branch setup for a batch claim, and it skips a batch that already holds a
 * slot. Do not assume the returned `state` or `Assignment.slot` reach
 * persistence for a batch-kind entry.
 */
export function computeAssignments(
  state: SchedState,
  config: SchedConfig,
  now: Date = new Date(),
  kinds: readonly ('issue' | 'batch')[] = ['issue', 'batch'],
  exclude: ReadonlySet<string> = new Set()
): { state: SchedState; assignments: Assignment[] } {
  if (state.paused) {
    return { state, assignments: [] };
  }

  if (freeCapacity(state, config) === 0) {
    return { state, assignments: [] };
  }

  const held = new Set(state.slots.map((s) => s.unit).filter((u): u is string => u !== null));
  const candidates = runnableUnits(state)
    .filter((unit) => kinds.includes(unit.kind))
    .filter((unit) => !held.has(unitId(unit)))
    .filter((unit) => !exclude.has(unitId(unit)));
  const taken = candidates.slice(0, freeCapacity(state, config));
  if (taken.length === 0) {
    return { state, assignments: [] };
  }

  let next = state;
  const assignments: Assignment[] = [];
  for (const unit of taken) {
    const assigned = assignToIdleSlot(next, unitId(unit), null, now);
    next = assigned.state;
    assignments.push(
      unit.kind === 'issue'
        ? { slot: assigned.slotId, kind: 'issue', issue: unit.issue }
        : { slot: assigned.slotId, kind: 'batch', batch: unit.batch }
    );
  }

  return { state: next, assignments };
}

/** Free live-agent capacity: `max_slots` minus the slots holding live units (AC5). */
export function freeCapacity(state: SchedState, config: SchedConfig): number {
  const live = state.slots.filter((s) => LIVE_SLOT_STATUSES.has(s.status)).length;
  return Math.max(0, config.max_slots - live);
}

/**
 * Assign `unit` to an idle slot (materializing one lazily when none is idle —
 * a typed `idle → assigned` edge, never a synthetic mid-state) and return the
 * new state plus the slot's id. Shared by queue refill (computeAssignments)
 * and the #468 report dispatch so the slot-invariant shape exists once.
 * `role` is an explicit caller-stated intent (default `'cycle'`), fixed for
 * the assignment's lifetime (#500) — unlike `phase`, it is never resynced
 * from polled milestones, and unlike `phase` it is never inferred by string-
 * matching (a caller passing a `phase` that merely reads `'report'` for some
 * other reason must not silently get a report-role slot).
 */
export function assignToIdleSlot(
  state: SchedState,
  unit: string,
  phase: string | null,
  now: Date,
  role: SlotRole = 'cycle'
): { state: SchedState; slotId: number } {
  let next = state;
  let idle = next.slots.find((s) => s.status === 'idle');
  if (!idle) {
    const slot = {
      id: next.next_slot_id,
      status: 'idle' as const,
      ...CLEARED_SLOT_FIELDS,
      last_progress_at: null,
      recoveries: 0,
      kill_ineffective_at: null,
      updated_at: now.toISOString(),
    };
    next = { ...next, slots: [...next.slots, slot], next_slot_id: next.next_slot_id + 1 };
    idle = slot;
  }
  next = transitionSlot(
    next,
    idle.id,
    'assigned',
    {
      unit,
      pid: null,
      phase,
      role,
      last_progress_at: now.toISOString(),
    },
    now
  );
  return { state: next, slotId: idle.id };
}

/**
 * `sched pause` / `sched resume`: toggle the paused flag. Pausing does not
 * touch live units — it only stops new assignments. Resuming also clears the
 * dispatch-health streak (#505): the operator resuming is a deliberate
 * "I've addressed this" signal, so `sched status`'s suspect-dispatch warning
 * should not keep citing a wall the operator just acted on — without this,
 * the warning lingers verbatim until the next unrelated healthy dispatch
 * happens to reset it, which can be several ticks later.
 *
 * #776: the running → paused edge stamps `paused_at` (so `sched status` can
 * warn about a pause nobody came back to); re-pausing an already-paused
 * scheduler keeps the original stamp, and resuming clears it.
 */
export function setPaused(state: SchedState, paused: boolean, now: Date = new Date()): SchedState {
  if (paused) {
    return { ...state, paused, paused_at: state.paused ? state.paused_at : now.toISOString() };
  }
  return {
    ...state,
    paused,
    paused_at: null,
    consecutive_suspect_dispatches: 0,
    last_suspect_dispatch_unit: null,
    // #629: the confirmed-dispatch-failure streak is the same kind of fact —
    // an operator resuming has addressed it, so the warning should not keep
    // citing a wall already acted on.
    consecutive_dispatch_api_errors: 0,
    dispatch_pause_reset_at: null,
  };
}

/**
 * `sched abandon --issue N`: mark an entry failed via the universal failure
 * edge, recording the reason, and release any slot holding it
 * (running/exited/verifying → failed → idle). Terminal entries cannot be
 * abandoned.
 */
export function abandonIssue(
  state: SchedState,
  issue: number,
  reason = 'abandoned',
  now: Date = new Date()
): { state: SchedState; releasedSlots: number[] } {
  const entry = state.entries.find((e) => e.issue === issue);
  if (!entry) {
    throw new SchedNotFoundError(`Queue entry not found: ${issue}`);
  }
  if (TERMINAL_ISSUE_STATUSES.has(entry.status)) {
    throw new SchedNotFoundError(`Issue ${issue} is already ${entry.status} — nothing to abandon`);
  }
  let next = transitionIssue(state, issue, 'failed', { reason }, now);
  const unit = `issue:${issue}`;
  const released: number[] = [];
  for (const slot of next.slots) {
    if (slot.unit === unit && slot.status !== 'idle') {
      if (slot.status !== 'failed' && slot.status !== 'complete') {
        next = transitionSlot(next, slot.id, 'failed', {}, now);
      }
      next = transitionSlot(next, slot.id, 'idle', {}, now);
      released.push(slot.id);
    }
  }
  return { state: next, releasedSlots: released };
}

/**
 * `sched stop --issue N`: record an operator-stopped terminal outcome and
 * release any held slot. The CLI owns process termination; this pure state
 * transition ensures a later reconcile cannot recover or redispatch the unit.
 */
export function stopIssue(
  state: SchedState,
  issue: number,
  reason = 'stopped',
  now: Date = new Date()
): { state: SchedState; releasedSlots: number[] } {
  const entry = state.entries.find((e) => e.issue === issue);
  if (!entry) {
    throw new SchedNotFoundError(`Queue entry not found: ${issue}`);
  }
  if (TERMINAL_ISSUE_STATUSES.has(entry.status)) {
    throw new SchedNotFoundError(`Issue ${issue} is already ${entry.status} — nothing to stop`);
  }
  // #832: a PARKED member (`handed-back`/`evicted`, #810) has already left its
  // batch — it holds no batch slot, its exit record keeps it out of the
  // batch's landed set, and the tail never integrates it. Stopping it is the
  // operator's cleanup after a hand-back and must not require stopping the
  // whole batch. A member still IN the batch (pending, in work, or validated
  // and landed) is refused: its work is part of the batch's own state.
  if (entry.mode === 'slot' && entry.batch !== null && !PARKED_MEMBER_STATUSES.has(entry.status)) {
    const batch = findBatch(state, entry.batch);
    if (batch && !TERMINAL_BATCH_STATUSES.has(batch.status)) {
      throw new SchedNotFoundError(
        `Issue ${issue} is an active member of batch ${entry.batch} (${entry.status}) — use sched stop --batch ${entry.batch}`
      );
    }
  }
  let next = transitionIssue(state, issue, 'stopped', { reason }, now);
  const unit = `issue:${issue}`;
  const released: number[] = [];
  for (const slot of next.slots) {
    if (slot.unit === unit && slot.status !== 'idle') {
      if (slot.status !== 'failed' && slot.status !== 'complete') {
        next = transitionSlot(next, slot.id, 'failed', {}, now);
      }
      next = transitionSlot(next, slot.id, 'idle', {}, now);
      released.push(slot.id);
    }
  }
  return { state: next, releasedSlots: released };
}

/**
 * #822: the `blocked_reason`s a batch can be RESUMED from over its landed
 * work — blocks where the members that landed are good and what stopped is
 * the batch's own machinery: a `full` dissolve refused over validated members
 * (#810 `dissolve-refused:<why>`), #832's tail-stage blocks, and a batch gate
 * that failed without a readable report (#562 `suite-unreadable`, #1308).
 * `no-landed-members` is deliberately absent (nothing to resume), as are the
 * gate block (`gate-inconclusive:*` has its own recheck, `resumeBlockedGate`)
 * and post-merge reasons.
 */
export const LANDED_RESUMABLE_BLOCK_PREFIXES: readonly string[] = [
  DISSOLVE_REFUSED_PREFIX,
  'tail-blocked:',
  'members-mismatch:',
  'respawn-cap:tail',
  // #940: a tail respawn over a dirty / post-gate worktree — the operator
  // commits or discards, then resumes.
  'tail-dirty-worktree',
  SUITE_UNREADABLE_REASON,
];

/** #822: whether `reason` is a block `resumeLandedBatch` can resume. */
export function isLandedResumableBlock(reason: string | null): boolean {
  return reason !== null && LANDED_RESUMABLE_BLOCK_PREFIXES.some((p) => reason.startsWith(p));
}

/**
 * `sched resume --batch B` on a batch blocked over LANDED work (#822 item 1):
 * move it `blocked → validating`, so the engine's next tick re-runs the batch
 * gate (aggregate suite) and then the tail over the landed members only
 * (#832) — shipping the validated members instead of requeueing them
 * full-cycle (`sched abandon --batch`) or leaving them to a hand-opened PR.
 * `executing_member` is pinned to the last member: `runValidate` goes back to
 * `executing` while it points below the end, which here would re-dispatch
 * members the dissolve already released. A `suite-unreadable` block (#1308)
 * released nobody, so it keeps the pointer: a member admitted while the suite
 * ran (#714) has not run yet, and a green gate must re-admit it, not skip it
 * (`pending` names those). The respawn count starts fresh.
 * Pure: refuses (throws `SchedNotFoundError`, naming why) when the batch is
 * not blocked on a resumable reason, holds no landed member, lacks its
 * integration worktree/branch/anchor, already has a PR recorded, would be
 * refused again by the tail's members check, or still holds a slot. (The
 * CLI adds the checks that need the disk or the config: the worktree exists,
 * and the batch's dispatch profile still resolves.)
 */
export function resumeLandedBatch(
  state: SchedState,
  batchId: string,
  now: Date = new Date()
): {
  state: SchedState;
  landed: number[];
  /** #1308: members that have not run yet — dispatched once the gate is green. */
  pending: number[];
  reason: string;
  clearedExits: number;
} {
  const batch = findBatch(state, batchId);
  if (!batch) {
    throw new SchedNotFoundError(`Batch not found: ${batchId}`);
  }
  const reason = batch.blocked_reason;
  if (batch.status !== 'blocked' || !isLandedResumableBlock(reason)) {
    throw new SchedNotFoundError(
      `Batch ${batchId} is ${batch.status}${reason ? ` (${reason})` : ''} — only a batch blocked on ${LANDED_RESUMABLE_BLOCK_PREFIXES.join(' / ')} resumes over its landed members`
    );
  }
  const landed = validatedMembersOf(state, batch);
  if (landed.length === 0) {
    throw new SchedNotFoundError(
      `Batch ${batchId} has no landed (validated) member to resume — \`sched abandon --batch ${batchId}\` instead`
    );
  }
  if (batch.worktree === null || batch.branch === null || batch.anchor === null) {
    throw new SchedNotFoundError(
      `Batch ${batchId} has no integration worktree/branch/anchor recorded — nothing to re-run the gate in`
    );
  }
  // Already shipped by hand (a PR recorded against the batch): resuming would
  // take it out of `blocked`, where `reconcileStaleBlockedBatches` settles it
  // once that PR merges — and run a second tail over shipped work.
  if (batch.pr !== null) {
    throw new SchedNotFoundError(
      `Batch ${batchId} already has PR #${batch.pr} recorded — let it merge (the engine reconciles the batch) or close it before resuming`
    );
  }
  // The tail's own members check would refuse the same landed set again after
  // a full gate run — say so now instead of paying for that round trip.
  const tailRefusal = tailMembersRefusal(batch, landed);
  if (tailRefusal !== null) {
    throw new SchedNotFoundError(
      `Batch ${batchId}: the tail would refuse these members again (${tailRefusal}) — the landed members and the integration branch's boundary commits disagree; ${tailRefusal.startsWith(UNREVERTED_MEMBER_PREFIX) ? 'remove the evicted code and open the PR by hand' : 'fix the branch'}, or \`sched abandon --batch ${batchId}\``
    );
  }
  const held = slotsForBatch(state, batchId);
  if (held.length > 0) {
    throw new SchedNotFoundError(
      `Batch ${batchId} still holds slot(s) ${held.map((s) => s.id).join(',')} — stop its agents first (\`sched stop --batch ${batchId}\` stops the batch; wait for them to exit instead to keep it)`
    );
  }
  const executingMember =
    reason === SUITE_UNREADABLE_REASON ? batch.executing_member : batch.members.length;
  const next = transitionBatch(
    state,
    batchId,
    'validating',
    {
      blocked_reason: null,
      agent_exits: null,
      executing_member: executingMember,
    },
    now
  );
  return {
    state: next,
    landed,
    pending: batch.members.slice(executingMember),
    reason: reason as string,
    clearedExits: batch.agent_exits?.count ?? 0,
  };
}

/**
 * `sched stop --batch B`: stop the batch and every unfinished member, then
 * release its shared slot. The CLI terminates the process while holding the
 * same state lock, so later ticks cannot recover this stopped work.
 */
export function stopBatch(
  state: SchedState,
  batchId: string,
  reason = 'stopped',
  now: Date = new Date()
): { state: SchedState; stopped: number[]; releasedSlots: number[] } {
  const batch = findBatch(state, batchId);
  if (!batch) {
    throw new SchedNotFoundError(`Batch not found: ${batchId}`);
  }
  if (TERMINAL_BATCH_STATUSES.has(batch.status)) {
    throw new SchedNotFoundError(`Batch ${batchId} is already ${batch.status} — nothing to stop`);
  }
  // #809: a parallel batch also holds one slot per running member.
  const releasedSlots = slotsForBatch(state, batchId).map((slot) => slot.id);
  let next = transitionBatch(state, batchId, 'stopped', {}, now);
  const stopped: number[] = [];
  for (const issue of batch.members) {
    const entry = next.entries.find((candidate) => candidate.issue === issue);
    if (!entry || TERMINAL_ISSUE_STATUSES.has(entry.status)) continue;
    next = transitionIssue(next, issue, 'stopped', { reason }, now);
    stopped.push(issue);
  }
  return { state: releaseAllBatchSlots(next, batchId, now), stopped, releasedSlots };
}

/**
 * `sched abandon --batch B`: dissolve the batch and requeue every non-terminal
 * member as full-cycle (RFC-0001 §D.2 dissolving → "members requeued"; F.8
 * "nothing green is discarded" — members already shipped stay put).
 */
export function abandonBatch(
  state: SchedState,
  batchId: string,
  reason = 'batch abandoned',
  now: Date = new Date()
): { state: SchedState; requeued: number[] } {
  const batch = findBatch(state, batchId);
  if (!batch) {
    throw new SchedNotFoundError(`Batch not found: ${batchId}`);
  }
  if (TERMINAL_BATCH_STATUSES.has(batch.status)) {
    throw new SchedNotFoundError(
      `Batch ${batchId} is already ${batch.status} — nothing to abandon`
    );
  }
  let next = transitionBatch(state, batchId, 'dissolving', {}, now);
  next = transitionBatch(next, batchId, 'dissolved', {}, now);

  // #609: release the slot as part of the dissolve. The batch tick's reconcile
  // loop branches on `executing`/`fixing`/`reviewing`/`shipping`/`deployed` and
  // then `continue`s, so a batch that reaches a TERMINAL status while still
  // holding a slot matches no arm and is never looked at again — the slot
  // leaked for the life of the state file, with no CLI lever to recover it.
  // The normal dissolve path never hit this because it runs from inside the
  // member reconcile, which releases first; only an operator
  // `abandon --batch` did, which is exactly the command reached for when a
  // pilot batch goes wrong. Observed: one slot held by a dissolved batch for
  // over three hours, a `max_slots=3` project down to two.
  // #809: and every parallel member slot with it.
  next = releaseAllBatchSlots(next, batchId, now);

  // Nothing green is discarded (F.8): terminal or already-shipped members keep
  // their outcome; only active members requeue, each through the one shared
  // requeue path (state.ts) that #472's eviction and dissolve also take.
  const requeued: number[] = [];
  for (const issue of batch.members) {
    const result = requeueMember(next, issue, { mode: 'full', batch: null }, reason, now);
    next = result.state;
    if (result.requeued) requeued.push(issue);
  }
  return { state: next, requeued };
}

/**
 * `sched requeue --issue N` (#810): the operator's decision on a PARKED batch
 * member (`evicted` / `handed-back`) — put it back on the queue as a
 * full-cycle unit. The entry keeps the dispatch profile stamped at park time
 * (`requeueMember` never re-derives a parked entry's profile — a
 * `dispatch-profile-missing` park is deliberately `null`) and its `failure_evidence`,
 * whose `branch` makes the engine's cycle prompt continue from the member
 * branch instead of the base. Refuses any entry that is not parked: this is
 * a remedy for the park rail, not a general re-run lever.
 */
export function requeueParkedMember(
  state: SchedState,
  issue: number,
  reason = 'operator-requeue',
  now: Date = new Date()
): { state: SchedState; entry: QueueEntry } {
  const entry = state.entries.find((e) => e.issue === issue);
  if (!entry) {
    throw new SchedNotFoundError(`Queue entry not found: ${issue}`);
  }
  if (!PARKED_MEMBER_STATUSES.has(entry.status)) {
    throw new SchedNotFoundError(
      `Issue ${issue} is ${entry.status}, not a parked batch member (evicted / handed-back) — ` +
        'nothing to requeue; `sched status` lists the parked members'
    );
  }
  const result = requeueMember(state, issue, { mode: 'full', batch: null }, reason, now);
  const requeued = findEntry(result.state, issue);
  if (!requeued) throw new SchedNotFoundError(`Queue entry not found: ${issue}`);
  return { state: result.state, entry: requeued };
}

/**
 * `sched reprioritize --issue N --priority P` (#565): adjust a queued unit's
 * assignment weight in place — no abandon/re-enqueue round trip, which would
 * also reset every other field `enqueueEntries` does not accept as a
 * re-supply (deps, tier, ...). Terminal entries cannot be reprioritized —
 * mirrors `abandonIssue`'s same guard, since there is nothing left to
 * schedule differently.
 *
 * Deliberately does NOT bump `updated_at` — that field is the readiness-age
 * tiebreak in `compareByPriority`, so bumping it would reset a long-waiting
 * unit's queue position as a side effect of a priority edit. That is why
 * this function (unlike its neighbors) takes no `now`.
 */
export function reprioritizeIssue(state: SchedState, issue: number, priority: number): SchedState {
  const entry = state.entries.find((e) => e.issue === issue);
  if (!entry) {
    throw new SchedNotFoundError(`Queue entry not found: ${issue}`);
  }
  if (TERMINAL_ISSUE_STATUSES.has(entry.status)) {
    throw new SchedNotFoundError(
      `Issue ${issue} is already ${entry.status} — nothing to reprioritize`
    );
  }
  // Validated last, after the lookups, so a rejection names the unit it
  // failed for (`asInt` — the same check `enqueue.ts` applies to a fresh
  // entry's `priority`/`batch_priority`, reused here rather than
  // reimplemented, #565 review).
  asInt(priority, `Issue ${issue}`);
  return {
    ...state,
    entries: state.entries.map((e) => (e.issue === issue ? { ...e, priority } : e)),
  };
}

/** `sched reprioritize --batch B --priority P` (#565): the batch analog of `reprioritizeIssue`. */
export function reprioritizeBatch(
  state: SchedState,
  batchId: string,
  priority: number
): SchedState {
  const batch = findBatch(state, batchId);
  if (!batch) {
    throw new SchedNotFoundError(`Batch not found: ${batchId}`);
  }
  if (TERMINAL_BATCH_STATUSES.has(batch.status)) {
    throw new SchedNotFoundError(
      `Batch ${batchId} is already ${batch.status} — nothing to reprioritize`
    );
  }
  asInt(priority, `Batch ${batchId}`);
  return {
    ...state,
    batches: state.batches.map((b) => (b.id === batchId ? { ...b, priority } : b)),
  };
}
