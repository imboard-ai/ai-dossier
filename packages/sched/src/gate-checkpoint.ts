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
import type { GateIdentity, JournalEvent, JournalEventName } from './types';

/** A finished gate result older than this is neither adopted nor reused. */
export const GATE_RESULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * How much of the journal's end is searched. The journal is never rotated
 * (tens of MB on a busy project); a record further back reads as absent.
 */
export const GATE_JOURNAL_TAIL_BYTES = 16 * 1024 * 1024;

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

/** What a caller needs verified, and for whom. */
export interface GateCheckpointQuery extends GateIdentity {
  capability: string;
  /** Absolute worktree path. */
  cwd: string;
  unit: string;
  issue: number;
  context_hash: string | null;
}

export type GateCheckpointLookup =
  | { found: true; event: JournalEvent }
  /** `reason` is a slug; `no-record` means this step has no history here at all. */
  | { found: false; reason: string };

/** Gate lifecycle events in the last `maxBytes` of a journal, oldest first. */
export function readGateEvents(
  file: string,
  maxBytes: number = GATE_JOURNAL_TAIL_BYTES
): JournalEvent[] {
  let text: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start);
      const read = fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.subarray(0, read).toString('utf8');
      // The first line of a partial read is cut short.
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const out: JournalEvent[] = [];
  for (const line of text.split('\n')) {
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

/** The first part of the identity that is unknown or differs, or null when all match. */
function identityMismatch(event: JournalEvent, want: GateCheckpointQuery): string | null {
  const parts = [
    ['head', event.head, want.head],
    ['tree', event.tree, want.tree],
    ['command', event.command_hash, want.command_hash],
    ['context', event.context_hash, want.context_hash],
  ] as const;
  for (const [name, recorded, current] of parts) {
    if (typeof recorded !== 'string' || typeof current !== 'string') return `${name}-unknown`;
    if (recorded !== current) return `${name}-changed`;
  }
  return null;
}

/**
 * The passing result that already verified exactly `want`, if the journal holds
 * one. A later launch, discard, timeout or non-`ok` finish of the same gate in
 * the same worktree supersedes it.
 */
export function findGateCheckpoint(
  file: string,
  want: GateCheckpointQuery,
  now: Date = new Date()
): GateCheckpointLookup {
  const latest = readGateEvents(file)
    // `gate-reused` repeats an earlier result; that result is the evidence.
    .filter(
      (e) => e.event !== 'gate-reused' && e.capability === want.capability && e.cwd === want.cwd
    )
    .at(-1);
  if (latest === undefined) return { found: false, reason: 'no-record' };
  if (latest.event !== 'gate-finished') return { found: false, reason: `latest-${latest.event}` };
  if (latest.outcome !== 'ok') return { found: false, reason: 'not-ok' };
  if (latest.unit !== want.unit || latest.issue !== want.issue) {
    return { found: false, reason: 'other-member' };
  }
  const mismatch = identityMismatch(latest, want);
  if (mismatch !== null) return { found: false, reason: mismatch };
  const age = now.getTime() - Date.parse(latest.ts);
  if (!(age >= 0 && age < GATE_RESULT_MAX_AGE_MS)) return { found: false, reason: 'expired' };
  return { found: true, event: latest };
}
