import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findGateCheckpoint,
  GATE_RESULT_MAX_AGE_MS,
  type GateCheckpointQuery,
  readGateEvents,
} from '../gate-checkpoint';
import { Journal } from '../journal';
import type { JournalEvent } from '../types';

const NOW = new Date('2026-12-18T07:41:50.000Z');
const FINISHED = new Date('2026-12-18T07:38:32.000Z');

const WANT: GateCheckpointQuery = {
  capability: 'typecheck.run',
  cwd: '/w/member',
  unit: 'batch:b1',
  issue: 42,
  head: 'a'.repeat(40),
  tree: 'clean',
  command_hash: 'cmd',
  context_hash: 'ctx',
};

const finished = (extra: Partial<JournalEvent> = {}): Omit<JournalEvent, 'ts'> => ({
  ...WANT,
  event: 'gate-finished',
  outcome: 'ok',
  ...extra,
});

describe('gate checkpoints (#1303)', () => {
  let dir: string;
  let journal: Journal;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-checkpoint-'));
    journal = new Journal(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const look = (want: Partial<GateCheckpointQuery> = {}, now = NOW) =>
    findGateCheckpoint(journal.filePath, { ...WANT, ...want }, now);
  const missReason = (want: Partial<GateCheckpointQuery> = {}, now = NOW) => {
    const found = look(want, now);
    return found.found ? 'FOUND' : found.reason;
  };

  it('finds a pass that judged exactly this state', () => {
    journal.append(finished(), FINISHED);
    expect(look()).toMatchObject({ found: true, event: { ts: FINISHED.toISOString() } });
  });

  it('has nothing to say without a journal, or about another capability or worktree', () => {
    expect(missReason()).toBe('no-record');
    journal.append(finished(), FINISHED);
    expect(missReason({ capability: 'test.focused' })).toBe('no-record');
    expect(missReason({ cwd: '/w/other' })).toBe('no-record');
  });

  it.each([
    ['head', 'b'.repeat(40), 'head-changed'],
    ['tree', 'dirty-hash', 'tree-changed'],
    ['command_hash', 'other', 'command-changed'],
    ['context_hash', 'other', 'context-changed'],
    ['unit', 'batch:b2', 'other-member'],
    ['issue', 43, 'other-member'],
  ])('re-runs when %s changed', (key, value, reason) => {
    journal.append(finished(), FINISHED);
    expect(missReason({ [key]: value })).toBe(reason);
  });

  it.each([
    ['head', 'head-unknown'],
    ['tree', 'tree-unknown'],
    ['command_hash', 'command-unknown'],
    ['context_hash', 'context-unknown'],
  ])('an unknown %s never matches, recorded or current — not even another unknown', (key, reason) => {
    journal.append(finished(), FINISHED);
    expect(missReason({ [key]: null })).toBe(reason);
    journal.append(finished({ [key]: null }), FINISHED);
    expect(missReason()).toBe(reason);
    expect(missReason({ [key]: null })).toBe(reason);
  });

  it.each([
    'task-failed',
    'automation-broken',
    'capability-unavailable',
    'no-verdict',
  ] as const)('a %s result is never reused, and supersedes an earlier pass', (outcome) => {
    journal.append(finished(), FINISHED);
    journal.append(finished({ outcome }), FINISHED);
    expect(missReason()).toBe('not-ok');
  });

  it.each([
    'gate-launched',
    'gate-untracked',
    'gate-adopted',
    'gate-discarded',
    'gate-timeout',
  ] as const)('a later %s of the same gate supersedes the pass', (event) => {
    journal.append(finished(), FINISHED);
    journal.append({ ...finished(), event }, FINISHED);
    expect(missReason()).toBe(`latest-${event}`);
  });

  it('a reuse record neither counts as evidence nor hides it', () => {
    journal.append({ ...finished(), event: 'gate-reused' }, FINISHED);
    expect(missReason()).toBe('no-record');
    journal.append(finished(), FINISHED);
    journal.append({ ...finished(), event: 'gate-reused' }, FINISHED);
    expect(look().found).toBe(true);
  });

  it('expires, and distrusts a record from the future', () => {
    journal.append(finished(), FINISHED);
    const at = (ms: number) => new Date(FINISHED.getTime() + ms);
    expect(missReason({}, at(GATE_RESULT_MAX_AGE_MS - 1))).toBe('FOUND');
    expect(missReason({}, at(GATE_RESULT_MAX_AGE_MS))).toBe('expired');
    expect(missReason({}, at(-1))).toBe('expired');
  });

  it('reads only the journal tail, dropping the cut first line and torn lines', () => {
    journal.append(finished({ issue: 1 }), FINISHED);
    const first = fs.statSync(journal.filePath).size;
    fs.appendFileSync(journal.filePath, '{"event":"gate-finished","torn\n');
    journal.append({ event: 'tick-failed', detail: '"gate-' }, FINISHED);
    journal.append(finished({ issue: 2 }), FINISHED);
    const total = fs.statSync(journal.filePath).size;
    expect(readGateEvents(journal.filePath).map((e) => e.issue)).toEqual([1, 2]);
    expect(readGateEvents(journal.filePath, total - first + 5).map((e) => e.issue)).toEqual([2]);
    // A tail that starts inside the only line holds no complete record.
    expect(readGateEvents(journal.filePath, 5)).toEqual([]);
  });
});
