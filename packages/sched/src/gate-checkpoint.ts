/**
 * Gate lifecycle records and exit-verification checkpoints (#1303).
 *
 * The tracked `cap run` launcher (`cli/src/cap-run-tracked.ts`) journals every
 * step of a gate's life to `events.jsonl`. The `gate-finished` record doubles as
 * a checkpoint: a restarted engine that reaches the same verification step for
 * the same member reuses a passing result instead of running the gate again.
 *
 * A wrong reuse would let an unverified change through, so every doubt re-runs
 * the gate: only the LATEST lifecycle record for the worktree + capability
 * counts, and every part of what it judged must be known and equal.
 */

import * as fs from 'node:fs';
import { readDispatchLog } from './run-log';
import type { GateIdentity, JournalEvent, JournalEventName } from './types';

/** A finished gate result older than this is neither adopted nor reused. */
const GATE_RESULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * How much of the journal's end is searched. The journal is never rotated
 * (tens of MB on a busy project); a record further back reads as absent.
 */
const GATE_JOURNAL_TAIL_BYTES = 16 * 1024 * 1024;

/** Every event the launcher writes about one gate run. */
const GATE_LIFECYCLE_EVENTS: ReadonlySet<JournalEventName> = new Set<JournalEventName>([
  'gate-launched',
  'gate-untracked',
  'gate-adopted',
  'gate-discarded',
  'gate-finished',
  'gate-timeout',
  'gate-reused',
]);

type GateIdentityPart = 'head' | 'tree' | 'capability' | 'context';
export type GateIdentityMismatch = `${GateIdentityPart}-${'changed' | 'unknown'}`;

/** `gate-discarded`'s `reason`. */
export type GateDiscardReason = 'dead' | 'expired' | GateIdentityMismatch;

/** Typed over every field, so a new part of the identity cannot be forgotten here. */
const IDENTITY_PARTS: Record<keyof GateIdentity, GateIdentityPart> = {
  head: 'head',
  tree: 'tree',
  capability_hash: 'capability',
  context_hash: 'context',
};

/**
 * The first part on which `current` does not match what was `recorded`, or null.
 *
 * A part that could not be established, then (`null`) or now, never matches.
 * Without `strict` (legacy comparison only), a part the record does not carry at all is not
 * compared: an in-flight record from an engine before #1303 has only HEAD.
 */
export function gateIdentityMismatch(
  recorded: Partial<GateIdentity>,
  current: GateIdentity,
  opts: { strict: boolean }
): GateIdentityMismatch | null {
  for (const key of Object.keys(IDENTITY_PARTS) as Array<keyof GateIdentity>) {
    const part = IDENTITY_PARTS[key];
    const [was, is] = [recorded[key], current[key]];
    if (was === undefined && key !== 'head' && !opts.strict) continue;
    if (typeof was !== 'string' || typeof is !== 'string') return `${part}-unknown`;
    if (was !== is) return `${part}-changed`;
  }
  return null;
}

/** Whether a result of a gate started at `startedAt` is recent enough to count. */
export function gateResultFresh(startedAt: string | undefined, now: Date = new Date()): boolean {
  const age = now.getTime() - Date.parse(startedAt ?? '');
  return age >= 0 && age < GATE_RESULT_MAX_AGE_MS;
}

/** Which verification step, and for whom. */
export interface GateCheckpointKey {
  capability: string;
  /** Absolute worktree path. */
  cwd: string;
  unit: string;
  issue: number;
}

/** Why a recorded result was not reused. `no-record`: this step has no history here at all. */
export type GateCheckpointMiss =
  | 'no-record'
  | 'journal-unreadable'
  | `latest-${JournalEventName}`
  | 'not-ok'
  | 'other-member'
  | 'superseded'
  | 'expired'
  | GateIdentityMismatch;

export type GateCheckpointLookup =
  | { found: true; event: JournalEvent }
  | { found: false; reason: GateCheckpointMiss };

/**
 * Gate lifecycle events in the last `maxBytes` of a journal, oldest first;
 * null when the journal exists but cannot be read.
 */
export function readGateEvents(
  file: string,
  maxBytes: number = GATE_JOURNAL_TAIL_BYTES
): JournalEvent[] | null {
  if (!fs.existsSync(file)) return [];
  const text = readDispatchLog(file, 0, maxBytes);
  if (text === null) return null;
  const out: JournalEvent[] = [];
  for (const line of text.split('\n')) {
    // Most of the journal is not about gates: skip it before parsing.
    if (!line.includes('"gate-')) continue;
    try {
      const event = JSON.parse(line) as JournalEvent | null;
      if (event !== null && GATE_LIFECYCLE_EVENTS.has(event.event)) out.push(event);
    } catch {
      // a torn line is not evidence of anything
    }
  }
  return out;
}

/**
 * The passing result that already verified exactly this step on this state, if
 * the journal holds one. A later launch, discard, timeout or non-`ok` finish of
 * the same gate in the same worktree supersedes it, also when the older run's
 * finish is journaled last: a launcher that hung can report its run after a newer
 * one (#1314). `readIdentity` (git probes) is only called when there is a
 * candidate.
 */
export function findGateCheckpoint(
  file: string,
  key: GateCheckpointKey,
  readIdentity: () => GateIdentity,
  now: Date = new Date()
): GateCheckpointLookup {
  const miss = (reason: GateCheckpointMiss): GateCheckpointLookup => ({ found: false, reason });
  const events = readGateEvents(file);
  if (events === null) return miss('journal-unreadable');
  // `gate-reused` repeats an earlier result; that result is the evidence.
  const history = events.filter(
    (e) => e.event !== 'gate-reused' && e.capability === key.capability && e.cwd === key.cwd
  );
  const latest = history.at(-1);
  if (latest === undefined) return miss('no-record');
  if (latest.event !== 'gate-finished') return miss(`latest-${latest.event}`);
  if (latest.outcome !== 'ok') return miss('not-ok');
  if (latest.unit !== key.unit || latest.issue !== key.issue) return miss('other-member');
  // From the gate's start, not from when its verdict was consumed.
  if (!gateResultFresh(latest.started_at, now)) return miss('expired');
  const started = Date.parse(latest.started_at ?? '');
  // A launch that failed has no `started_at`.
  if (history.some((e) => Date.parse(e.started_at ?? e.ts) > started)) return miss('superseded');
  const mismatch = gateIdentityMismatch(latest, readIdentity(), { strict: true });
  return mismatch === null ? { found: true, event: latest } : miss(mismatch);
}
