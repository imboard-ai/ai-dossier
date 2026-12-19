import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assignToIdleSlot,
  type BatchEntry,
  type BatchMilestone,
  beginAttribution,
  beginFixAttempt,
  blockBatch,
  checkDissolveTrigger,
  createEmptyState,
  createExecFn,
  createExecMilestonePoster,
  dissolveBatch,
  type ExecFn,
  enqueueEntries,
  evictMembers,
  expandEvictionGroups,
  failingTest,
  findBatch,
  findEntry,
  handlePrConflict,
  IllegalTransitionError,
  type JournalEvent,
  type MemberFootprint,
  type MemberRange,
  memberRanges,
  parseBoundaryCommits,
  patchBatch,
  pruneMemberBranches,
  type RecoveryDeps,
  reprioritizeBatch,
  requeueMember,
  requeueParkedMember,
  resolveFixAttempt,
  type SchedState,
  type SuiteResult,
  transitionBatch,
  transitionIssue,
  transitionSlot,
  validateState,
} from '../index';
import { tailMembersRefusal } from '../state';
import { recording } from './helpers/recording-exec';

/**
 * Batch failure recovery (#472 AC2–AC5). Reverts run against REAL scratch
 * repos — a revert conflict is the one failure mode that must never be faked,
 * since the whole dissolve path hangs off it — while milestone posting, the
 * suite runner and the journal are fakes.
 */

const NOW = new Date('2026-08-29T12:00:00Z');
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- fixtures ---

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** A scratch repo with one commit per spec entry on top of a seeded base. */
function scratchRepo(commits: Array<{ subject: string; file: string; content: string }>): {
  repo: string;
  base: string;
  head: string;
} {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-recovery-'));
  dirs.push(repo);
  git(['init', '--initial-branch=main', '.'], repo);
  git(['config', 'user.email', 'sched@test'], repo);
  git(['config', 'user.name', 'sched test'], repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(['add', '.'], repo);
  git(['commit', '-m', 'base'], repo);
  const base = git(['rev-parse', 'HEAD'], repo).trim();
  for (const commit of commits) {
    fs.writeFileSync(path.join(repo, commit.file), commit.content);
    git(['add', '.'], repo);
    git(['commit', '-m', commit.subject], repo);
  }
  return { repo, base, head: git(['rev-parse', 'HEAD'], repo).trim() };
}

function rangesOf(repo: string, base: string): MemberRange[] {
  return memberRanges(
    parseBoundaryCommits(git(['log', '--reverse', '--format=%H%x09%s', `${base}..HEAD`], repo))
  );
}

/** A batch of `members` driven to `status`, with every member `committed`. */
function batchState(
  members: number[],
  status: 'validating' | 'attributing' | 'awaiting-merge' = 'attributing',
  opts: { anchor?: number; run?: string; groups?: number[][]; dispatch_profile?: string } = {}
): SchedState {
  let state = enqueueEntries(
    createEmptyState(),
    members.map((issue, i) => ({
      issue,
      mode: 'slot' as const,
      batch: 'b1',
      ...(i === 0
        ? {
            anchor: opts.anchor ?? 900,
            run_id: opts.run ?? 'r-900-aaaa',
            eviction_groups: opts.groups ?? [],
            dispatch: opts.dispatch_profile,
          }
        : {}),
    })),
    NOW
  );
  for (const issue of members) {
    for (const to of ['classified', 'batched', 'waiting', 'in-work', 'committed'] as const) {
      state = transitionIssue(state, issue, to, {}, NOW);
    }
  }
  state = transitionBatch(state, 'b1', 'executing', {}, NOW);
  state = transitionBatch(state, 'b1', 'validating', {}, NOW);
  if (status === 'attributing') state = transitionBatch(state, 'b1', 'attributing', {}, NOW);
  if (status === 'awaiting-merge') {
    state = transitionBatch(state, 'b1', 'reviewing', {}, NOW);
    state = transitionBatch(state, 'b1', 'shipping', {}, NOW);
    state = transitionBatch(state, 'b1', 'awaiting-merge', {}, NOW);
  }
  return state;
}

interface Harness {
  deps: RecoveryDeps;
  events: JournalEvent[];
  milestones: Array<{ anchor: number; run: string; milestone: BatchMilestone }>;
  suiteRuns: number;
}

function harness(
  opts: { exec?: ExecFn; suite?: SuiteResult | null; postOk?: boolean } = {}
): Harness {
  const events: JournalEvent[] = [];
  const milestones: Array<{ anchor: number; run: string; milestone: BatchMilestone }> = [];
  const h: Harness = {
    events,
    milestones,
    suiteRuns: 0,
    deps: {
      exec: opts.exec ?? (() => ''),
      repoDir: '/repo',
      journal: { append: (event) => events.push({ ts: NOW.toISOString(), ...event }) },
      postMilestone: (anchor, run, milestone) => {
        milestones.push({ anchor, run, milestone });
        return opts.postOk ?? true;
      },
      runSuite:
        opts.suite === null
          ? undefined
          : () => {
              h.suiteRuns += 1;
              return opts.suite ?? { ok: true, failing: [] };
            },
      now: () => NOW,
    },
  };
  return h;
}

const member = (issue: number, paths: string[], focused: string[] = []): MemberFootprint => ({
  issue,
  changedPaths: paths,
  focusedTests: focused,
});

const eventNames = (events: JournalEvent[]): string[] => events.map((e) => e.event);

/**
 * A scripted git for the bisect path: the test command DISCRIMINATES — it fails
 * while the checkout is detached at `badSha` and passes at the good end, which
 * is what `runAttributionBisect` demands before it will trust a bisect at all.
 */
function bisectScript(badSha: string, runOutput: string): ExecFn {
  let at = 'branch';
  return (file, args) => {
    if (file !== 'git') return at === 'bad' ? null : '';
    if (args[0] === 'symbolic-ref') return 'feature/batch';
    // The completed bisect leaves refs/bisect/bad at the first bad commit —
    // this is what the implementation reads, in preference to git's prose.
    if (args[0] === 'rev-parse') {
      return args.includes('refs/bisect/bad') ? badSha : 'f'.repeat(40);
    }
    if (args[0] === 'checkout') {
      at = args.includes(badSha) ? 'bad' : 'good';
      return '';
    }
    if (args[0] === 'bisect' && args[1] === 'run') return runOutput;
    return '';
  };
}

// --- AC1: attribution orchestration ---

describe('beginAttribution', () => {
  it('moves the batch to attributing and names the offender', () => {
    const state = batchState([201, 202], 'validating');
    const h = harness();
    const test = failingTest('src/a/impl.test.ts', 'a fails');
    const result = beginAttribution(
      state,
      'b1',
      {
        failing: [test],
        footprints: [member(201, ['src/a/impl.ts']), member(202, ['src/b/impl.ts'])],
      },
      h.deps
    );

    expect(findBatch(result.state, 'b1')?.status).toBe('attributing');
    expect(result.outcome.offenders).toEqual([201]);
    expect(result.outcome.method).toBe('overlap');
    expect(result.outcome.bisect).toBeNull();
    expect(eventNames(h.events)).toEqual(['suite-failed', 'attributed']);
  });

  it('does not reach for bisect when overlap answered everything', () => {
    const state = batchState([201], 'validating');
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return '';
      },
    });
    beginAttribution(
      state,
      'b1',
      {
        failing: [failingTest('src/a.test.ts', 'a')],
        footprints: [member(201, ['src/a.ts'])],
        bisect: { good: 'aaaaaaa', bad: 'bbbbbbb', testCommand: ['true'], boundary: [] },
      },
      h.deps
    );
    expect(calls.filter((c) => c.includes('bisect'))).toEqual([]);
  });

  it('falls back to bisect for an ambiguous failure and adopts its verdict', () => {
    const state = batchState([201, 202], 'validating');
    const badSha = 'b'.repeat(40);
    const h = harness({ exec: bisectScript(badSha, `${badSha} is the first bad commit\n`) });
    const test = failingTest('src/shared/util.test.ts', 'util');
    const result = beginAttribution(
      state,
      'b1',
      {
        failing: [test],
        footprints: [member(201, ['src/shared/a.ts']), member(202, ['src/shared/b.ts'])],
        bisect: {
          good: 'a'.repeat(40),
          bad: badSha,
          testCommand: ['node', 'check.cjs'],
          boundary: [{ sha: badSha, subject: 'feat: b (#202)', issue: 202 }],
        },
      },
      h.deps
    );

    expect(result.outcome.method).toBe('bisect');
    expect(result.outcome.offenders).toEqual([202]);
    expect(result.outcome.attributed.get(202)).toEqual([test]);
    expect(result.outcome.ambiguous).toHaveLength(1);
  });

  it('attributes nobody when bisect lands on a non-member commit', () => {
    const state = batchState([201, 202], 'validating');
    const badSha = 'c'.repeat(40);
    const h = harness({ exec: bisectScript(badSha, `${badSha} is the first bad commit\n`) });
    const result = beginAttribution(
      state,
      'b1',
      {
        failing: [failingTest('src/unknown.test.ts', 'x')],
        footprints: [member(201, ['src/a.ts']), member(202, ['src/b.ts'])],
        bisect: {
          good: 'a'.repeat(40),
          bad: badSha,
          testCommand: ['node', 'check.cjs'],
          boundary: [{ sha: badSha, subject: 'chore: no trailer', issue: null }],
        },
      },
      h.deps
    );
    expect(result.outcome.offenders).toEqual([]);
    expect(result.outcome.method).toBe('none');
    expect(result.outcome.bisect?.kind).toBe('unattributable');
  });

  // #503 finding 3 (superseded #472 review, carried into #498's implementation):
  // a red suite with zero parseable failures must not look identical to a
  // green one in the journal — `suite-failed`/`attributed` are both emitted
  // (never silently skipped) and the detail line says explicitly that
  // nothing could be read out of the report, so an operator (or, once
  // recovery is wired into tick() — out of scope here per the issue's
  // Non-goals — a future decision-pending router) can tell the two apart.
  it('journals an explicit empty-report detail when the suite reports zero failing tests', () => {
    const state = batchState([201, 202], 'validating');
    const h = harness();
    const result = beginAttribution(state, 'b1', { failing: [], footprints: [] }, h.deps);

    expect(result.outcome.offenders).toEqual([]);
    expect(result.outcome.method).toBe('none');
    expect(eventNames(h.events)).toEqual(['suite-failed', 'attributed']);
    const suiteFailed = h.events.find((e) => e.event === 'suite-failed');
    expect(suiteFailed?.detail).toMatch(/0 failing.*nothing to attribute/);
    const attributed = h.events.find((e) => e.event === 'attributed');
    expect(attributed?.detail).toMatch(/method=none offenders=none/);
  });
});

// --- AC2: the one bounded fix attempt ---

describe('fix attempts', () => {
  it('returns a mid-tier dispatch instruction and records the attempt', () => {
    const state = batchState([201, 202]);
    const h = harness();
    const tests = [failingTest('src/a.test.ts', 'a fails')];
    const result = beginFixAttempt(state, 'b1', 201, h.deps, { tests });

    expect(result.dispatch?.tier).toBe('mid');
    expect(result.dispatch?.command).toContain('sonnet');
    expect(result.dispatch?.prompt).toContain('#201');
    expect(result.dispatch?.prompt).toContain('src/a.test.ts::a fails');
    expect(findBatch(result.state, 'b1')?.status).toBe('fixing');
    expect(findBatch(result.state, 'b1')?.fix_attempts).toEqual([
      { issue: 201, tier: 'mid', outcome: 'dispatched', at: NOW.toISOString() },
    ]);
    expect(eventNames(h.events)).toEqual(['fix-dispatched']);
  });

  it("#771: a review=full member's fix attempt keeps the strong floor", () => {
    const base = batchState([201, 202]);
    const state = {
      ...base,
      entries: base.entries.map((e) => (e.issue === 201 ? { ...e, review: 'full' as const } : e)),
    };
    const h = harness();
    const result = beginFixAttempt(state, 'b1', 201, h.deps);
    expect(result.dispatch?.tier).toBe('strong');
    // A light member still fixes at the default mid tier.
    expect(beginFixAttempt(state, 'b1', 202, harness().deps).dispatch?.tier).toBe('mid');
  });

  it('refuses a second attempt for the same member — the next step is eviction', () => {
    const state = batchState([201, 202]);
    const h = harness();
    const first = beginFixAttempt(state, 'b1', 201, h.deps);
    const resolved = resolveFixAttempt(first.state, 'b1', 201, 'red', h.deps);
    const attributing = transitionBatch(resolved.state, 'b1', 'attributing', {}, NOW);

    const second = beginFixAttempt(attributing, 'b1', 201, h.deps);
    expect(second.dispatch).toBeNull();
    expect(second.state).toBe(attributing);
    expect(findBatch(attributing, 'b1')?.fix_attempts).toHaveLength(1);
  });

  it('records the outcome and returns the batch to validating', () => {
    const state = batchState([201]);
    const h = harness();
    const dispatched = beginFixAttempt(state, 'b1', 201, h.deps);
    const resolved = resolveFixAttempt(dispatched.state, 'b1', 201, 'green', h.deps);

    expect(findBatch(resolved.state, 'b1')?.status).toBe('validating');
    expect(findBatch(resolved.state, 'b1')?.fix_attempts[0].outcome).toBe('green');
    expect(eventNames(h.events)).toEqual(['fix-dispatched', 'fix-resolved']);
  });

  it('still allows another member its own attempt', () => {
    const state = batchState([201, 202]);
    const h = harness();
    const first = beginFixAttempt(state, 'b1', 201, h.deps);
    const second = beginFixAttempt(first.state, 'b1', 202, h.deps);
    expect(second.dispatch?.issue).toBe(202);
    expect(findBatch(second.state, 'b1')?.fix_attempts).toHaveLength(2);
  });
});

// --- AC2/AC3: eviction against real git ---

describe('evictMembers (real git reverts)', () => {
  const twoMembers = () =>
    scratchRepo([
      { subject: 'feat: a (#201)', file: 'a.txt', content: 'a\n' },
      { subject: 'feat: b (#202)', file: 'b.txt', content: 'b\n' },
    ]);

  it('reverts the member commits, requeues it as full-cycle with evidence, and re-runs the suite', () => {
    const { repo, base } = twoMembers();
    const state = batchState([201, 202, 203]);
    const h = harness({ exec: createExecFn(60_000), suite: { ok: true, failing: [] } });
    h.deps.repoDir = repo;
    const tests = [failingTest('a.test.ts', 'a fails')];

    const result = evictMembers(
      state,
      'b1',
      {
        issues: [201],
        reason: 'suite-red',
        attribution: 'overlap',
        ranges: rangesOf(repo, base),
        failingByMember: new Map([[201, tests]]),
      },
      h.deps
    );

    expect(result.conflict).toBe(false);
    expect(result.evicted).toEqual([201]);
    expect(result.requeued).toEqual([201]);
    expect(result.reverted).toHaveLength(1);
    // The member's file is really gone from the batch checkout; the other
    // member's work is untouched.
    expect(fs.existsSync(path.join(repo, 'a.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'b.txt'))).toBe(true);

    const entry = findEntry(result.state, 201);
    expect(entry?.status).toBe('requeued');
    expect(entry?.mode).toBe('full');
    expect(entry?.batch).toBeNull();
    expect(entry?.failure_evidence).toEqual({
      batch: 'b1',
      reason: 'suite-red',
      failing_tests: ['a.test.ts::a fails'],
      attribution: 'overlap',
      reverted_commits: result.reverted,
      at: NOW.toISOString(),
    });
    // the suite re-ran and the batch is back in validating
    expect(h.suiteRuns).toBe(1);
    expect(result.suite).toEqual({ ok: true, failing: [] });
    expect(findBatch(result.state, 'b1')?.status).toBe('validating');
    expect(findBatch(result.state, 'b1')?.evictions).toHaveLength(1);
  });

  it('a second eviction call for the same member is a no-op — one record, one journaled warning, no extra dissolve count (#595)', () => {
    const { repo, base } = twoMembers();
    const state = batchState([201, 202, 203]);
    const h = harness({ exec: createExecFn(60_000) });
    h.deps.repoDir = repo;
    const input = {
      issues: [201],
      reason: 'suite-red',
      attribution: 'overlap' as const,
      ranges: rangesOf(repo, base),
    };

    const first = evictMembers(state, 'b1', input, h.deps);
    expect(findBatch(first.state, 'b1')?.evictions).toHaveLength(1);

    // A real second eviction round re-enters via `attributing`, same as the
    // caller's normal validating → attributing → evicting cycle.
    const restarted = transitionBatch(first.state, 'b1', 'attributing', {}, NOW);
    const second = evictMembers(restarted, 'b1', input, h.deps);

    const batch = findBatch(second.state, 'b1');
    if (!batch) throw new Error('batch b1 not found');
    expect(batch.evictions).toHaveLength(1);
    expect(batch.evictions.filter((e) => e.issue === 201)).toHaveLength(1);
    expect(eventNames(h.events)).toContain('eviction-duplicate');
    // 1 of 3 members evicted stays well under the dissolve threshold either way.
    expect(checkDissolveTrigger(batch)).toBe(false);
    expect(second.dissolved).toBe(false);

    // The whole second call is a no-op, not just the record (#595 review): a
    // repeat requeue would overwrite the first eviction's `failure_evidence`
    // — leaving the queue entry and `evictions[]` disagreeing about why the
    // member went — and would take the `executing → evicted → requeued` rail
    // if the member had since been re-dispatched, killing that live run. So no
    // second `member-evicted` either: one eviction, one event.
    expect(second.requeued).toEqual([]);
    expect(h.events.filter((e) => e.event === 'member-evicted')).toHaveLength(1);
    const duplicate = h.events.find((e) => e.event === 'eviction-duplicate');
    // The warning names the record that already exists, so the operator does
    // not have to go read state.json to find out why the member first went.
    expect(duplicate?.detail).toContain('already recorded as evicted');
    expect(duplicate?.detail).toContain('first: suite-red');
  });

  it('evicts an eviction group together', () => {
    const { repo, base } = twoMembers();
    const state = batchState([201, 202, 203, 204], 'attributing', { groups: [[201, 202]] });
    const h = harness({ exec: createExecFn(60_000) });
    h.deps.repoDir = repo;

    const result = evictMembers(
      state,
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'bisect', ranges: rangesOf(repo, base) },
      h.deps
    );

    expect(result.evicted).toEqual([201, 202]);
    expect(fs.existsSync(path.join(repo, 'a.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'b.txt'))).toBe(false);
    expect(findEntry(result.state, 202)?.status).toBe('requeued');
    const record = findBatch(result.state, 'b1')?.evictions.find((e) => e.issue === 201);
    expect(record?.group).toEqual([202]);
  });

  it('posts a batch milestone naming the reason and the evicted members', () => {
    const { repo, base } = twoMembers();
    const state = batchState([201, 202, 203]);
    const h = harness({ exec: createExecFn(60_000) });
    h.deps.repoDir = repo;

    evictMembers(
      state,
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );

    expect(h.milestones).toHaveLength(1);
    expect(h.milestones[0].anchor).toBe(900);
    expect(h.milestones[0].run).toBe('r-900-aaaa');
    expect(h.milestones[0].milestone.phase).toBe('batch-validate');
    expect(h.milestones[0].milestone.status).toBe('blocked');
    expect(h.milestones[0].milestone.kv).toMatchObject({
      reason: 'suite-red',
      evicted: '201',
      requeued: '201',
      attribution: 'overlap',
    });
    expect(eventNames(h.events)).toContain('member-evicted');
  });

  it('#1310: drops the range of a reverted member, and marks a landed member with no commits to revert', () => {
    const { repo, base } = twoMembers();
    const all = rangesOf(repo, base);
    const evict = (groups: number[][], landed: number[]) => {
      let state = batchState([201, 202, 203, 204], 'attributing', { groups });
      for (const issue of landed) state = transitionIssue(state, issue, 'validated', {}, NOW);
      state = patchBatch(state, 'b1', { ranges: all }, NOW);
      const h = harness({ exec: createExecFn(60_000) });
      h.deps.repoDir = repo;
      // A floor of 3 keeps the batch below the dissolve threshold.
      h.deps.dissolvePolicy = { fraction: 1 / 3, min_evictions_before_dissolve: 3 };
      const result = evictMembers(
        state,
        'b1',
        { issues: [202], reason: 'suite-red', attribution: 'overlap', ranges: all },
        h.deps
      );
      const batch = findBatch(result.state, 'b1') as BatchEntry;
      expect(batch.status).toBe('validating');
      return batch;
    };

    const clean = evict([], [201, 202]);
    expect(clean.ranges.map((r) => r.issue)).toEqual([201]);
    expect(tailMembersRefusal(clean, [201])).toBeNull();

    // 203 leaves with its group. It had landed, yet no commit names it.
    const lost = evict([[202, 203]], [201, 202, 203]);
    expect(lost.evictions.map((e) => [e.issue, e.unreverted])).toEqual([
      [202, false],
      [203, true],
    ]);
    expect(tailMembersRefusal(lost, [201])).toBe('members-mismatch:unreverted-member-203');
    // A record from an older engine cannot tell, so it refuses as well.
    const old = lost.evictions.map(({ unreverted: _unreverted, ...rest }) => rest);
    expect(tailMembersRefusal({ ...lost, evictions: old }, [201])).toBe(
      'members-mismatch:unreverted-member-203'
    );

    // A partner that never landed has nothing on the branch to worry about.
    expect(tailMembersRefusal(evict([[202, 203]], [201, 202]), [201])).toBeNull();
    // Dropping the last range does not switch the check off.
    expect(tailMembersRefusal({ ...clean, ranges: [] }, [201])).toBe(
      'members-mismatch:no-boundary-commit-201'
    );
  });

  it('dissolves instead of half-reverting when a revert conflicts', () => {
    // Both members rewrite the same line, so reverting the first conflicts.
    const { repo, base } = scratchRepo([
      { subject: 'feat: a (#201)', file: 'shared.txt', content: 'a\n' },
      { subject: 'feat: b (#202)', file: 'shared.txt', content: 'b\n' },
    ]);
    const state = batchState([201, 202]);
    const h = harness({ exec: createExecFn(60_000) });
    h.deps.repoDir = repo;

    const result = evictMembers(
      state,
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );

    expect(result.conflict).toBe(true);
    expect(result.dissolved).toBe(true);
    expect(findBatch(result.state, 'b1')?.status).toBe('dissolved');
    expect(result.requeued.sort()).toEqual([201, 202]);
    // the worktree is left clean — no half-applied revert
    expect(git(['status', '--porcelain'], repo).trim()).toBe('');
    expect(eventNames(h.events)).toContain('revert-conflict');
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'revert-conflict' });
  });

  it('dissolves once more than a third of the members are evicted, and the survivor suite is red', () => {
    const { repo, base } = twoMembers();
    // 2 of 3 evicted (an eviction group) is over the ⅓ threshold.
    const state = batchState([201, 202, 203], 'attributing', { groups: [[201, 202]] });
    const h = harness({ exec: createExecFn(60_000), suite: { ok: false, failing: [] } });
    h.deps.repoDir = repo;

    const result = evictMembers(
      state,
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );

    expect(result.dissolved).toBe(true);
    expect(findBatch(result.state, 'b1')?.status).toBe('dissolved');
    // the survivor is requeued as full-cycle, not discarded
    expect(findEntry(result.state, 203)?.mode).toBe('full');
    expect(findEntry(result.state, 203)?.status).toBe('requeued');
    expect(eventNames(h.events)).toContain('batch-dissolved');
  });

  it('preserves the survivor instead of dissolving when its suite comes back green (#563)', () => {
    const { repo, base } = twoMembers();
    // Same 2-of-3 eviction as above, crossing the dissolve threshold — but
    // this time the re-run suite is green for the survivor, so #563's
    // partial-preserve strategy keeps it in the batch instead of discarding it.
    const state = batchState([201, 202, 203], 'attributing', { groups: [[201, 202]] });
    const h = harness({ exec: createExecFn(60_000) }); // default suite: { ok: true }
    h.deps.repoDir = repo;

    const result = evictMembers(
      state,
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );

    expect(result.dissolved).toBe(false);
    expect(result.dissolve?.newBatches).toEqual([]);
    expect(findBatch(result.state, 'b1')?.status).toBe('reviewing');
    expect(findBatch(result.state, 'b1')?.members).toEqual([203]);
    // the evicted members requeue as full-cycle...
    expect(findEntry(result.state, 201)?.mode).toBe('full');
    expect(findEntry(result.state, 201)?.status).toBe('requeued');
    expect(findEntry(result.state, 202)?.mode).toBe('full');
    // ...but the survivor is neither requeued nor discarded — it stays in the batch
    expect(findEntry(result.state, 203)?.status).not.toBe('requeued');
    expect(result.requeued.sort()).toEqual([201, 202]);
    expect(eventNames(h.events)).toContain('batch-preserved');
    expect(eventNames(h.events)).not.toContain('batch-dissolved');
    expect(h.milestones.at(-1)?.milestone.status).toBe('done');
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({
      strategy: 'partial',
      dissolved: 'false',
      preserved: '203',
    });
  });

  it('refuses to revert a sha that is not a sha', () => {
    const state = batchState([201, 202]);
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return '';
      },
    });
    const result = evictMembers(
      state,
      'b1',
      {
        issues: [201],
        reason: 'suite-red',
        attribution: 'overlap',
        ranges: [
          {
            issue: 201,
            from: '--exec=pwn',
            to: '--exec=pwn',
            commits: ['--exec=pwn'],
            positions: [0],
          },
        ],
      },
      h.deps
    );
    expect(result.conflict).toBe(true);
    expect(calls.some((c) => c.includes('revert'))).toBe(false);
  });
});

describe('checkDissolveTrigger', () => {
  const batchWith = (members: number[], evicted: number[]) => ({
    ...(findBatch(batchState(members), 'b1') as NonNullable<ReturnType<typeof findBatch>>),
    evictions: evicted.map((issue) => ({
      issue,
      reason: 'suite-red',
      attribution: 'overlap' as const,
      reverted_commits: [],
      group: [],
      at: NOW.toISOString(),
    })),
  });

  it('#810: a member hand-back never counts toward the threshold — only engine evictions do', () => {
    const base = batchWith([201, 202, 203], [201, 202]);
    const handedBack = {
      ...base,
      evictions: base.evictions.map((e) =>
        e.issue === 202 ? { ...e, kind: 'handed-back' as const } : e
      ),
    };
    // 2 records, but only one is an eviction: exactly ⅓, not over it.
    expect(checkDissolveTrigger(handedBack)).toBe(false);
    // An explicit `kind: 'evicted'` counts exactly like a pre-#810 record.
    const explicit = {
      ...base,
      evictions: base.evictions.map((e) => ({ ...e, kind: 'evicted' as const })),
    };
    expect(checkDissolveTrigger(explicit)).toBe(true);
  });

  it('is strictly more than a third, not at least', () => {
    expect(checkDissolveTrigger(batchWith([201, 202, 203], [201]))).toBe(false); // exactly ⅓
    expect(checkDissolveTrigger(batchWith([201, 202, 203], [201, 202]))).toBe(true);
  });

  it('counts each member once however often it was recorded', () => {
    expect(checkDissolveTrigger(batchWith([201, 202, 203], [201, 201]))).toBe(false);
  });

  // #563: ceil(N × fraction) raises the N=4 floor from 2 evictions to 3 —
  // one member failure is no longer the entire tolerance at the batch sizes
  // the pilot actually uses — while N=3 and N≥6 are unchanged (the AC's
  // stated default: "evictions > N/2 for N ≤ 4; the RFC's 1/3 at N ≥ 6").
  it.each([
    // [members, evictions, expected]
    [3, 0, false],
    [3, 1, false],
    [3, 2, true],
    [3, 3, true],
    [4, 0, false],
    [4, 1, false],
    [4, 2, false], // was `true` pre-#563 — the fix
    [4, 3, true],
    [4, 4, true],
    [6, 0, false],
    [6, 1, false],
    [6, 2, false],
    [6, 3, true],
    [6, 4, true],
    [6, 5, true],
    [6, 6, true],
  ])('N=%i, evictions=%i → dissolve=%s', (n, evictions, expected) => {
    const members = Array.from({ length: n }, (_, i) => 201 + i);
    const evicted = members.slice(0, evictions);
    expect(checkDissolveTrigger(batchWith(members, evicted))).toBe(expected);
  });

  it('honors a custom policy (fraction and floor are both load-bearing)', () => {
    const batch = batchWith([201, 202, 203, 204], [201, 202]);
    // A stricter fraction dissolves sooner than the default...
    expect(checkDissolveTrigger(batch, { fraction: 1 / 4, min_evictions_before_dissolve: 1 })).toBe(
      true
    );
    // ...and a higher floor tolerates more evictions than the fraction alone would.
    expect(checkDissolveTrigger(batch, { fraction: 1 / 3, min_evictions_before_dissolve: 3 })).toBe(
      false
    );
  });
});

describe('expandEvictionGroups', () => {
  it('pulls in every transitively grouped member', () => {
    const batch = findBatch(
      batchState([201, 202, 203, 204], 'attributing', {
        groups: [
          [201, 202],
          [202, 203],
        ],
      }),
      'b1'
    );
    expect(expandEvictionGroups(batch as NonNullable<typeof batch>, [201])).toEqual([
      201, 202, 203,
    ]);
  });

  it('leaves an ungrouped member alone', () => {
    const batch = findBatch(batchState([201, 202], 'attributing', { groups: [] }), 'b1');
    expect(expandEvictionGroups(batch as NonNullable<typeof batch>, [201])).toEqual([201]);
  });
});

// --- AC3: dissolve ---

describe('dissolveBatch', () => {
  it('preserves shipped members and requeues only the unshipped ones', () => {
    let state = batchState([201, 202, 203], 'validating');
    state = transitionIssue(state, 201, 'validated', {}, NOW);
    state = transitionIssue(state, 201, 'shipped-in-batch', {}, NOW);
    const h = harness();

    const result = dissolveBatch(state, 'b1', { strategy: 'full', reason: 'operator' }, h.deps);

    expect(result.preserved).toEqual([201]);
    expect(result.requeued).toEqual([202, 203]);
    expect(findEntry(result.state, 201)?.status).toBe('shipped-in-batch');
    expect(findEntry(result.state, 202)?.mode).toBe('full');
    expect(findEntry(result.state, 202)?.batch).toBeNull();
    expect(findBatch(result.state, 'b1')?.status).toBe('dissolved');
  });

  it('#635: leaves a member already redispatched as full-cycle untouched', () => {
    let state = batchState([201, 202], 'validating');
    state = requeueMember(state, 201, { mode: 'full', batch: null }, 'member-evicted', NOW).state;
    state = transitionIssue(state, 201, 'dispatched', {}, NOW);
    const assigned = assignToIdleSlot(state, 'issue:201', 'implement', NOW);
    state = transitionSlot(assigned.state, assigned.slotId, 'running', { pid: 201 }, NOW);
    const h = harness();

    const result = dissolveBatch(state, 'b1', { strategy: 'full', reason: 'threshold' }, h.deps);

    expect(result.requeued).toEqual([202]);
    expect(result.preserved).toEqual([201]);
    expect(findEntry(result.state, 201)).toMatchObject({
      mode: 'full',
      batch: null,
      status: 'dispatched',
    });
    expect(result.state.slots.find((slot) => slot.id === assigned.slotId)).toMatchObject({
      unit: 'issue:201',
      status: 'running',
    });
  });

  it('splits into two forming half-batches, retagging the entries', () => {
    const state = batchState([201, 202, 203], 'validating');
    const h = harness();

    const result = dissolveBatch(
      state,
      'b1',
      { strategy: 'halved', reason: 'pr-conflict-recurred' },
      h.deps
    );

    expect(result.newBatches).toEqual(['b1-a', 'b1-b']);
    expect(findBatch(result.state, 'b1-a')?.members).toEqual([201, 202]);
    expect(findBatch(result.state, 'b1-b')?.members).toEqual([203]);
    expect(findBatch(result.state, 'b1-a')?.status).toBe('forming');
    expect(findBatch(result.state, 'b1-a')?.anchor).toBe(900);
    expect(findBatch(result.state, 'b1-a')?.base_branch).toBe('main');

    expect(findEntry(result.state, 201)?.mode).toBe('slot');
    expect(findEntry(result.state, 201)?.batch).toBe('b1-a');
    expect(findEntry(result.state, 203)?.batch).toBe('b1-b');
    expect(eventNames(h.events)).toContain('batch-split');
  });

  it('keeps an eviction group only when it survives the split intact', () => {
    const state = batchState([201, 202, 203, 204], 'validating', {
      groups: [
        [201, 202],
        [202, 203],
      ],
    });
    const h = harness();
    const result = dissolveBatch(state, 'b1', { strategy: 'halved', reason: 'x' }, h.deps);

    // [201,202] lands wholly in the first half; [202,203] is split and drops.
    expect(findBatch(result.state, 'b1-a')?.eviction_groups).toEqual([[201, 202]]);
    expect(findBatch(result.state, 'b1-b')?.eviction_groups).toEqual([]);
  });

  it('creates a single half-batch when only one member is left', () => {
    const state = batchState([201], 'validating');
    const h = harness();
    const result = dissolveBatch(state, 'b1', { strategy: 'halved', reason: 'x' }, h.deps);
    expect(result.newBatches).toEqual(['b1-a']);
    expect(findEntry(result.state, 201)?.batch).toBe('b1-a');
  });

  it('#565: carries the parent batch priority forward onto both split halves', () => {
    let state = batchState([201, 202, 203, 204], 'validating');
    state = reprioritizeBatch(state, 'b1', 50);
    const h = harness();
    const result = dissolveBatch(state, 'b1', { strategy: 'halved', reason: 'x' }, h.deps);
    expect(findBatch(result.state, 'b1-a')?.priority).toBe(50);
    expect(findBatch(result.state, 'b1-b')?.priority).toBe(50);
  });

  it('#709: carries the parent dispatch profile forward onto both split halves', () => {
    const state = batchState([201, 202, 203, 204], 'validating', { dispatch_profile: 'glm' });
    const h = harness();
    const result = dissolveBatch(state, 'b1', { strategy: 'halved', reason: 'x' }, h.deps);

    expect(findBatch(result.state, 'b1-a')?.dispatch_profile).toBe('glm');
    expect(findBatch(result.state, 'b1-b')?.dispatch_profile).toBe('glm');
  });

  it('#810: a full dissolve with VALIDATED members blocks instead — validated work stays landed, nothing validated is requeued', () => {
    // b-20260924-02: the dissolve requeued the already-validated #4137 as
    // `mode=full, dispatch_profile=null`. Never again: block for the operator.
    let state = batchState([201, 202, 203], 'validating', { dispatch_profile: 'openai' });
    state = transitionIssue(state, 201, 'validated', {}, NOW);
    const h = harness();

    const result = dissolveBatch(
      state,
      'b1',
      { strategy: 'full', reason: 'unattributable-suite-failure' },
      h.deps
    );

    expect(result.blocked).toBe(true);
    expect(result.validated).toEqual([201]);
    expect(findBatch(result.state, 'b1')).toMatchObject({
      status: 'blocked',
      blocked_reason: 'dissolve-refused:unattributable-suite-failure',
    });
    // The validated member keeps its batch and its landing.
    expect(findEntry(result.state, 201)).toMatchObject({
      status: 'validated',
      mode: 'slot',
      batch: 'b1',
    });
    // The non-validated members (no member branch recorded — nothing to lose)
    // are released full-cycle on the batch profile, and recorded out of the
    // batch, so the blocked batch holds only its validated work.
    expect(result.requeued).toEqual([202, 203]);
    expect(findEntry(result.state, 202)).toMatchObject({
      mode: 'full',
      dispatch_profile: 'openai',
    });
    expect(findBatch(result.state, 'b1')?.evictions.map((e) => e.issue)).toEqual([202, 203]);
    expect(h.milestones.at(-1)?.milestone).toMatchObject({
      status: 'blocked',
      kv: {
        reason: 'dissolve-refused:unattributable-suite-failure',
        dissolved: 'false',
        validated: '201',
        requeued: '202,203',
      },
    });
    expect(h.events.map((e) => e.event)).toContain('batch-blocked');
    expect(h.events.map((e) => e.event)).not.toContain('batch-dissolved');
  });

  it('#810: a full dissolve PARKS an in-flight member with its branch, skips already-parked members, and requeues the rest on the batch profile', () => {
    let state = batchState([201, 202, 203], 'validating', { dispatch_profile: 'openai' });
    // 201: in flight on its member branch (the serial current member).
    state = patchBatch(state, 'b1', { executing_member: 1, member_branch: 'batch/b1-m1-201' }, NOW);
    // 202: already handed back earlier in the batch.
    state = transitionIssue(state, 202, 'handed-back', { reason: 'needs-operator-input' }, NOW);
    const h = harness();

    const result = dissolveBatch(state, 'b1', { strategy: 'full', reason: 'x' }, h.deps);

    expect(result.blocked).toBe(false);
    expect(result.parked).toEqual([201]);
    expect(result.requeued).toEqual([203]);
    expect(result.preserved).toEqual([202]);
    expect(findEntry(result.state, 201)).toMatchObject({
      status: 'evicted',
      mode: 'slot',
      dispatch_profile: 'openai',
      failure_evidence: expect.objectContaining({ branch: 'batch/b1-m1-201', reason: 'x' }),
    });
    // The earlier hand-back is the operator's decision — untouched.
    expect(findEntry(result.state, 202)).toMatchObject({
      status: 'handed-back',
      reason: 'needs-operator-input',
    });
    // #713 class on the requeue rail: the profile rides along.
    expect(findEntry(result.state, 203)).toMatchObject({
      mode: 'full',
      batch: null,
      dispatch_profile: 'openai',
    });
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ parked: '201', requeued: '203' });
  });

  it('#810: carryDispatchProfile=false requeues on the config default (the profile is what broke)', () => {
    const state = batchState([201], 'validating', { dispatch_profile: 'ghost' });
    const h = harness();
    const result = dissolveBatch(
      state,
      'b1',
      { strategy: 'full', reason: 'dispatch-profile-missing:ghost', carryDispatchProfile: false },
      h.deps
    );
    expect(findEntry(result.state, 201)).toMatchObject({ mode: 'full', dispatch_profile: null });
  });

  it('reports what was preserved on the milestone', () => {
    let state = batchState([201, 202, 203], 'validating');
    state = transitionIssue(state, 201, 'validated', {}, NOW);
    state = transitionIssue(state, 201, 'shipped-in-batch', {}, NOW);
    const h = harness();

    dissolveBatch(state, 'b1', { strategy: 'full', reason: 'eviction-threshold' }, h.deps);

    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({
      reason: 'eviction-threshold',
      dissolved: 'true',
      strategy: 'full',
      requeued: '202,203',
      preserved: '201',
    });
  });

  // #563: `strategy: 'partial'` — a distinct code path with its own edge cases.
  const evictionRecord = (issue: number) => ({
    issue,
    reason: 'suite-red',
    attribution: 'overlap' as const,
    reverted_commits: [`c${issue}`],
    group: [],
    at: NOW.toISOString(),
  });

  it('preserves the survivor and trims the batch (no requeue — the caller already did that)', () => {
    let state = batchState([201, 202, 203], 'validating');
    state = patchBatch(state, 'b1', { evictions: [evictionRecord(201), evictionRecord(202)] }, NOW);
    const h = harness();

    const result = dissolveBatch(
      state,
      'b1',
      { strategy: 'partial', reason: 'eviction-threshold' },
      h.deps
    );

    expect(result.requeued).toEqual([]); // this call requeues nothing — see the function's own doc
    expect(result.preserved).toEqual([203]);
    expect(result.newBatches).toEqual([]);
    expect(findBatch(result.state, 'b1')?.status).toBe('reviewing');
    expect(findBatch(result.state, 'b1')?.members).toEqual([203]);
    expect(eventNames(h.events)).toContain('batch-preserved');
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({
      strategy: 'partial',
      dissolved: 'false',
      requeued: 'none',
      evicted_total: '201,202',
      preserved: '203',
    });
  });

  it('drops stale eviction_groups and ranges naming a member that is no longer in the batch', () => {
    let state = batchState([201, 202, 203], 'validating', { groups: [[202, 203]] });
    state = patchBatch(
      state,
      'b1',
      {
        evictions: [evictionRecord(201)],
        ranges: [201, 202, 203].map((issue) => ({
          issue,
          from: 'a',
          to: 'b',
          commits: [`c${issue}`],
          positions: [0],
        })),
      },
      NOW
    );
    const h = harness();

    const result = dissolveBatch(
      state,
      'b1',
      { strategy: 'partial', reason: 'eviction-threshold' },
      h.deps
    );

    // 202/203 both survive, so the group is untouched here — but 201's own
    // range must not linger and name a non-member (`enqueue.ts` throws on
    // exactly that shape for eviction_groups; ranges follow the same rule).
    expect(findBatch(result.state, 'b1')?.eviction_groups).toEqual([[202, 203]]);
    expect(
      findBatch(result.state, 'b1')
        ?.ranges.map((r) => r.issue)
        .sort()
    ).toEqual([202, 203]);
  });

  it('falls through to a full dissolve when every member has been evicted — never ships an empty batch (#563)', () => {
    let state = batchState([201, 202], 'validating');
    state = patchBatch(state, 'b1', { evictions: [evictionRecord(201), evictionRecord(202)] }, NOW);
    const h = harness();

    const result = dissolveBatch(
      state,
      'b1',
      { strategy: 'partial', reason: 'eviction-threshold' },
      h.deps
    );

    expect(findBatch(result.state, 'b1')?.status).toBe('dissolved');
    expect(findBatch(result.state, 'b1')?.members.length).toBeGreaterThan(0); // membership list is untouched, not emptied
    expect(result.requeued.sort()).toEqual([201, 202]);
    expect(eventNames(h.events)).toContain('batch-dissolved');
    expect(eventNames(h.events)).not.toContain('batch-preserved');
    // The milestone reports the strategy actually taken (full), not the one requested (partial).
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({
      strategy: 'full',
      dissolved: 'true',
    });
  });

  it('`partial` on a 1-member batch dissolves rather than shipping an empty batch (N=1 threshold clamp)', () => {
    let state = batchState([201], 'validating');
    state = patchBatch(state, 'b1', { evictions: [evictionRecord(201)] }, NOW);
    const h = harness();

    // checkDissolveTrigger itself must agree the batch crossed the threshold
    // before a caller would ever request 'partial' here — verify the clamp
    // that makes that possible (pre-clamp, N=1's threshold equaled N and this
    // was never true).
    expect(
      checkDissolveTrigger(findBatch(state, 'b1') as NonNullable<ReturnType<typeof findBatch>>)
    ).toBe(true);

    const result = dissolveBatch(
      state,
      'b1',
      { strategy: 'partial', reason: 'eviction-threshold' },
      h.deps
    );
    expect(findBatch(result.state, 'b1')?.status).toBe('dissolved');
  });

  it('rejects `partial` from a status other than validating, naming the correct target', () => {
    const state = batchState([201, 202], 'awaiting-merge');
    const h = harness();
    expect(() => dissolveBatch(state, 'b1', { strategy: 'partial', reason: 'x' }, h.deps)).toThrow(
      IllegalTransitionError
    );
  });

  it('refuses to dissolve a batch that is already dissolved', () => {
    const state = batchState([201], 'validating');
    const h = harness();
    const once = dissolveBatch(state, 'b1', { strategy: 'full', reason: 'x' }, h.deps);
    // An illegal edge, not a missing batch: a caller catching SchedNotFoundError
    // to mean "unknown batch id" must not swallow this.
    expect(() =>
      dissolveBatch(once.state, 'b1', { strategy: 'full', reason: 'x' }, h.deps)
    ).toThrow(IllegalTransitionError);
  });
});

// --- #562: block on an unreadable suite report ---

describe('blockBatch', () => {
  it('moves the batch to blocked without touching any member', () => {
    const state = batchState([201, 202, 203], 'validating');
    const h = harness();

    const result = blockBatch(state, 'b1', { reason: 'suite-unreadable' }, h.deps);

    expect(findBatch(result.state, 'b1')?.status).toBe('blocked');
    // Unlike dissolveBatch: no member entry is touched — nothing requeued,
    // nothing reverted, the failure was in the suite report, not the code.
    for (const issue of [201, 202, 203]) {
      expect(findEntry(result.state, issue)?.mode).toBe('slot');
      expect(findEntry(result.state, issue)?.batch).toBe('b1');
    }
  });

  it('journals the block and posts a blocked milestone carrying the reason', () => {
    const state = batchState([201], 'validating');
    const h = harness();

    blockBatch(state, 'b1', { reason: 'suite-unreadable' }, h.deps);

    expect(eventNames(h.events)).toContain('batch-blocked');
    expect(h.milestones.at(-1)?.milestone).toMatchObject({
      phase: 'batch-validate',
      status: 'blocked',
      kv: { reason: 'suite-unreadable', dissolved: 'false' },
    });
  });

  it('refuses to block an already-terminal batch', () => {
    const state = batchState([201], 'validating');
    const h = harness();
    const dissolved = dissolveBatch(state, 'b1', { strategy: 'full', reason: 'x' }, h.deps);
    expect(() => blockBatch(dissolved.state, 'b1', { reason: 'suite-unreadable' }, h.deps)).toThrow(
      IllegalTransitionError
    );
  });

  it('a blocked batch can resume to validating or be abandoned', () => {
    const state = batchState([201], 'validating');
    const h = harness();
    const blocked = blockBatch(state, 'b1', { reason: 'suite-unreadable' }, h.deps);

    // Both are legal edges out of `blocked` (state.ts's BATCH_TRANSITIONS) —
    // an operator fixes the suite command and resumes, or gives up.
    expect(() => transitionBatch(blocked.state, 'b1', 'validating', {}, NOW)).not.toThrow();
    expect(() => transitionBatch(blocked.state, 'b1', 'dissolving', {}, NOW)).not.toThrow();
  });
});

// --- AC4: the batch PR conflict path ---

describe('handlePrConflict', () => {
  it('rebases, re-runs the suite and re-ships on the first occurrence', () => {
    const state = batchState([201, 202], 'awaiting-merge');
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return '';
      },
    });

    const result = handlePrConflict(state, 'b1', h.deps);

    expect(result.action).toBe('reship');
    expect(result.rebased).toBe(true);
    expect(h.suiteRuns).toBe(1);
    expect(findBatch(result.state, 'b1')?.status).toBe('shipping');
    expect(findBatch(result.state, 'b1')?.rebase_attempts).toBe(1);
    expect(calls).toContainEqual(['git', 'rebase', 'FETCH_HEAD']);
    expect(eventNames(h.events)).toContain('batch-rebased');
  });

  it('dissolves into halves on the second occurrence, without rebasing again', () => {
    const state = batchState([201, 202, 203], 'awaiting-merge');
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return '';
      },
    });

    const first = handlePrConflict(state, 'b1', h.deps);
    // the re-shipped PR lands back on awaiting-merge, still conflicting
    const reshipped = transitionBatch(first.state, 'b1', 'awaiting-merge', {}, NOW);
    calls.length = 0;
    const second = handlePrConflict(reshipped, 'b1', h.deps);

    expect(second.action).toBe('dissolved');
    expect(second.dissolve?.newBatches).toEqual(['b1-a', 'b1-b']);
    expect(calls.some((c) => c.includes('rebase'))).toBe(false);
    expect(h.milestones.at(-1)?.milestone.phase).toBe('batch-ship');
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'pr-conflict-recurred' });
  });

  it('aborts and dissolves when the rebase itself conflicts', () => {
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return args[0] === 'rebase' && args[1] !== '--abort' ? null : '';
      },
    });
    const result = handlePrConflict(batchState([201, 202], 'awaiting-merge'), 'b1', h.deps);

    expect(result.action).toBe('dissolved');
    expect(result.rebased).toBe(false);
    expect(calls).toContainEqual(['git', 'rebase', '--abort']);
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'rebase-conflict' });
  });

  it('dissolves when the suite is red after a clean rebase', () => {
    const h = harness({ suite: { ok: false, failing: [failingTest('a.test.ts', 'a')] } });
    const result = handlePrConflict(batchState([201, 202], 'awaiting-merge'), 'b1', h.deps);

    expect(result.action).toBe('dissolved');
    expect(result.rebased).toBe(true);
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'rebase-suite-red' });
  });

  it('refuses a base branch that is not a ref name', () => {
    let state = batchState([201], 'awaiting-merge');
    state = {
      ...state,
      batches: state.batches.map((b) => ({ ...b, base_branch: '--upload-pack=pwn' })),
    };
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return '';
      },
    });
    const result = handlePrConflict(state, 'b1', h.deps);

    expect(result.action).toBe('dissolved');
    expect(calls.some((c) => c.includes('rebase'))).toBe(false);
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'invalid-base-branch' });
  });
});

// --- AC5: milestone posting ---

describe('createExecMilestonePoster', () => {
  it('shells the runstate CLI with the phase, status and reason keys', () => {
    const { exec, calls } = recording(() => '');
    const poster = createExecMilestonePoster(exec, { repoDir: '/repo' });

    const ok = poster(900, 'r-900-aaaa', {
      phase: 'batch-validate',
      status: 'blocked',
      kv: { reason: 'suite red', evicted: '201,202' },
    });

    expect(ok).toBe(true);
    expect(calls[0].file).toBe('ai-dossier');
    expect(calls[0].args).toEqual([
      'runstate',
      'post',
      '--issue',
      '900',
      '--phase',
      'batch-validate',
      '--status',
      'blocked',
      '--run',
      'r-900-aaaa',
      // values carry no spaces — the dossier milestone rule
      '--kv',
      'reason=suite-red',
      '--kv',
      'evicted=201,202',
    ]);
  });

  it('reports a failed post rather than throwing', () => {
    const poster = createExecMilestonePoster(() => null);
    expect(poster(900, null, { phase: 'batch-ship', status: 'blocked', kv: {} })).toBe(false);
  });

  it('journals a failed post during an eviction', () => {
    const { repo, base } = scratchRepo([
      { subject: 'feat: a (#201)', file: 'a.txt', content: 'a\n' },
    ]);
    const h = harness({ exec: createExecFn(60_000), postOk: false });
    h.deps.repoDir = repo;
    evictMembers(
      batchState([201, 202, 203]),
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );
    expect(eventNames(h.events)).toContain('milestone-post-failed');
  });

  it('skips posting when the batch has no anchor', () => {
    const state = batchState([201, 202, 203], 'validating', { anchor: undefined });
    const anchorless = {
      ...state,
      batches: state.batches.map((b) => ({ ...b, anchor: null })),
    };
    const h = harness();
    dissolveBatch(anchorless, 'b1', { strategy: 'full', reason: 'x' }, h.deps);
    expect(h.milestones).toEqual([]);
    expect(eventNames(h.events)).toContain('batch-dissolved');
  });
});

describe('eviction integrity (regressions)', () => {
  it('reverts newest-first ACROSS members when their commits interleave', () => {
    // A1 B1 A2 B2 on one branch. Reverting member-by-member (B2,B1,A2,A1)
    // tries to revert B1 while A2 still sits on top of it — which is how a
    // clean eviction turns into a conflict and dissolves the whole batch.
    const { repo, base } = scratchRepo([
      { subject: 'feat: a1 (#201)', file: 'a1.txt', content: 'a1\n' },
      { subject: 'feat: b1 (#202)', file: 'b1.txt', content: 'b1\n' },
      { subject: 'feat: a2 (#201)', file: 'a2.txt', content: 'a2\n' },
      { subject: 'feat: b2 (#202)', file: 'b2.txt', content: 'b2\n' },
    ]);
    const ranges = rangesOf(repo, base);
    const calls: string[][] = [];
    const real = createExecFn(60_000);
    const h = harness({
      exec: (file, args, cwd) => {
        if (file === 'git' && args[0] === 'revert' && args[1] === '--no-edit')
          calls.push([...args]);
        return real(file, args, cwd);
      },
    });
    h.deps.repoDir = repo;

    const byPosition = ranges.flatMap((r) =>
      r.commits.map((sha, i) => ({ sha, p: r.positions[i] }))
    );
    const expected = [...byPosition].sort((x, y) => y.p - x.p).map((c) => c.sha);

    const result = evictMembers(
      state4(),
      'b1',
      { issues: [201, 202], reason: 'suite-red', attribution: 'overlap', ranges },
      h.deps
    );

    expect(result.conflict).toBe(false);
    expect(calls.map((c) => c[2])).toEqual(expected);
    // every evicted file is gone, none of the base survives changed
    for (const f of ['a1.txt', 'a2.txt', 'b1.txt', 'b2.txt']) {
      expect(fs.existsSync(path.join(repo, f))).toBe(false);
    }
  });

  it('dissolves instead of reverting when an eviction group pulls in a shipped member', () => {
    // 202 already shipped: reverting its commits would destroy merged work
    // while requeueMember (rightly) refuses to put it back on the queue.
    const { repo, base } = scratchRepo([
      { subject: 'feat: a (#201)', file: 'a.txt', content: 'a\n' },
      { subject: 'feat: b (#202)', file: 'b.txt', content: 'b\n' },
    ]);
    let state = batchState([201, 202, 203], 'attributing', { groups: [[201, 202]] });
    state = transitionIssue(state, 202, 'validated', {}, NOW);
    state = transitionIssue(state, 202, 'shipped-in-batch', {}, NOW);
    const h = harness({ exec: createExecFn(60_000) });
    h.deps.repoDir = repo;

    const result = evictMembers(
      state,
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );

    expect(result.dissolved).toBe(true);
    expect(result.reverted).toEqual([]);
    // the shipped member keeps both its status and its code
    expect(findEntry(result.state, 202)?.status).toBe('shipped-in-batch');
    expect(fs.existsSync(path.join(repo, 'b.txt'))).toBe(true);
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'evicts-shipped-member' });
  });

  it('does not re-revert a commit the branch already reverted', () => {
    const { repo, base } = scratchRepo([
      { subject: 'feat: a (#201)', file: 'a.txt', content: 'a\n' },
    ]);
    const ranges = rangesOf(repo, base);
    const h = harness({ exec: createExecFn(60_000) });
    h.deps.repoDir = repo;
    const input = {
      issues: [201],
      reason: 'suite-red',
      attribution: 'overlap' as const,
      ranges,
    };

    evictMembers(batchState([201, 202, 203]), 'b1', input, h.deps);
    const afterFirst = git(['rev-parse', 'HEAD'], repo).trim();
    // A crash between the revert and the state save: the same eviction re-runs.
    const second = evictMembers(batchState([201, 202, 203]), 'b1', input, h.deps);

    expect(second.conflict).toBe(false);
    // no second revert commit — a double revert would re-apply the broken change
    expect(git(['rev-parse', 'HEAD'], repo).trim()).toBe(afterFirst);
    expect(fs.existsSync(path.join(repo, 'a.txt'))).toBe(false);
  });

  it('treats a suite runner that throws as a red suite instead of losing the eviction', () => {
    const { repo, base } = scratchRepo([
      { subject: 'feat: a (#201)', file: 'a.txt', content: 'a\n' },
    ]);
    const h = harness({ exec: createExecFn(60_000) });
    h.deps.repoDir = repo;
    h.deps.runSuite = () => {
      throw new Error('vitest binary missing');
    };

    const result = evictMembers(
      batchState([201, 202, 203]),
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );

    // the eviction survives: state advanced, entry requeued, evidence recorded
    expect(result.suite).toMatchObject({ ok: false });
    expect(result.requeued).toEqual([201]);
    expect(findEntry(result.state, 201)?.status).toBe('requeued');
    expect(h.events.some((e) => e.detail?.includes('vitest binary missing'))).toBe(true);
  });

  it('names the member whose commits were not found on the branch', () => {
    const h = harness();
    const result = evictMembers(
      batchState([201, 202, 203]),
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: [] },
      h.deps
    );
    expect(result.reverted).toEqual([]);
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ no_commits: '201' });
    expect(h.events.some((e) => e.detail?.includes('was NOT reverted'))).toBe(true);
  });

  it('never partial-preserves when an evicted member has no commits on the branch, even with a green suite (#563)', () => {
    // 201 was already evicted (no commits found — nothing to revert, matching
    // the test above); this eviction of 202 (also no commits — `ranges: []`)
    // is what crosses the N=3 threshold (2 evictions). The suite comes back
    // green by default, but 202's "eviction" never actually removed anything
    // from the branch — shipping the survivor would ship 202's code too.
    let state = batchState([201, 202, 203], 'attributing');
    state = patchBatch(
      state,
      'b1',
      {
        evictions: [
          {
            issue: 201,
            reason: 'suite-red',
            attribution: 'overlap',
            reverted_commits: [],
            group: [],
            at: NOW.toISOString(),
          },
        ],
      },
      NOW
    );
    const h = harness(); // default suite: { ok: true }

    const result = evictMembers(
      state,
      'b1',
      { issues: [202], reason: 'suite-red', attribution: 'overlap', ranges: [] },
      h.deps
    );

    expect(result.dissolved).toBe(true);
    expect(findBatch(result.state, 'b1')?.status).toBe('dissolved');
    expect(eventNames(h.events)).not.toContain('batch-preserved');
  });

  it('ignores an eviction group member that is not in the batch', () => {
    const batch = findBatch(batchState([201, 202]), 'b1');
    // 999 is not a member: counting it would trip the dissolve threshold early.
    const withStray = { ...(batch as NonNullable<typeof batch>), eviction_groups: [[201, 999]] };
    expect(expandEvictionGroups(withStray, [201])).toEqual([201]);
  });
});

/** A four-member batch (the interleaved-revert fixture needs 201 and 202 evictable). */
function state4(): SchedState {
  return batchState([201, 202, 203, 204]);
}

describe('milestone posting gaps (regressions)', () => {
  it('journals the milestone it could not post when the batch has no run id', () => {
    const state = batchState([201, 202, 203], 'validating');
    const runless = { ...state, batches: state.batches.map((b) => ({ ...b, run_id: null })) };
    const h = harness();
    dissolveBatch(runless, 'b1', { strategy: 'full', reason: 'x' }, h.deps);

    expect(h.milestones).toEqual([]);
    const failed = h.events.find((e) => e.event === 'milestone-post-failed');
    expect(failed?.detail).toMatch(/no run id/);
    // the keys are in the journal line, so the post can be reconstructed
    expect(failed?.detail).toMatch(/reason=x/);
  });

  it('passes the run id to the poster as a plain string', () => {
    const calls: string[][] = [];
    const poster = createExecMilestonePoster((file, args) => {
      calls.push([file, ...args]);
      return '';
    });
    poster(900, 'r-900-aaaa', { phase: 'batch-ship', status: 'awaiting-merge', kv: {} });
    expect(calls[0]).toContain('--run');
    expect(calls[0]).toContain('r-900-aaaa');
  });
});

describe('PR conflict integrity (regressions)', () => {
  it('reports a re-ship as awaiting-merge, not blocked', () => {
    // `blocked` would stamp next=done on a run that is still going and count
    // toward the runstate resume-loop cap.
    const h = harness();
    handlePrConflict(batchState([201, 202], 'awaiting-merge'), 'b1', h.deps);
    expect(h.milestones.at(-1)?.milestone.status).toBe('awaiting-merge');
    expect(h.milestones.at(-1)?.milestone.phase).toBe('batch-ship');
  });

  it('is idempotent when the batch is already rebasing', () => {
    const state = batchState([201, 202], 'awaiting-merge');
    const rebasing = transitionBatch(state, 'b1', 'rebasing', {}, NOW);
    const h = harness();
    expect(() => handlePrConflict(rebasing, 'b1', h.deps)).not.toThrow();
  });

  it('dissolves with fetch-failed when the fetch fails, not rebase-conflict', () => {
    const h = harness({
      exec: (file, args) => (file === 'git' && args[0] === 'fetch' ? null : ''),
    });
    const result = handlePrConflict(batchState([201, 202], 'awaiting-merge'), 'b1', h.deps);
    expect(result.action).toBe('dissolved');
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'fetch-failed' });
  });

  it('refuses to rebase when the checkout is not on the batch branch', () => {
    const state = batchState([201, 202], 'awaiting-merge');
    const withBranch = {
      ...state,
      batches: state.batches.map((b) => ({ ...b, branch: 'batch/b1-20260928' })),
    };
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return args[0] === 'symbolic-ref' ? 'some/other-branch' : '';
      },
    });
    const result = handlePrConflict(withBranch, 'b1', h.deps);

    expect(result.action).toBe('dissolved');
    expect(calls.some((c) => c.includes('rebase'))).toBe(false);
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ reason: 'wrong-branch-checked-out' });
  });

  it('refuses to rebase an integration branch outside the batch namespace', () => {
    const state = batchState([201, 202], 'awaiting-merge');
    const unsafe = {
      ...state,
      batches: state.batches.map((b) => ({ ...b, branch: 'main' })),
    };
    const calls: string[][] = [];
    const h = harness({
      exec: (file, args) => {
        calls.push([file, ...args]);
        return '';
      },
    });

    const result = handlePrConflict(unsafe, 'b1', h.deps);

    expect(result.action).toBe('dissolved');
    expect(calls.some((call) => call.includes('fetch') || call.includes('rebase'))).toBe(false);
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({
      reason: 'invalid-integration-branch',
    });
  });
});

describe('halved dissolve integrity (regressions)', () => {
  it('does not mint a half-batch id that already exists', () => {
    let state = batchState([201, 202, 203], 'validating');
    // Something already owns `b1-a` — reusing it would make state.json
    // unloadable (validateState rejects duplicate batch ids).
    state = enqueueEntries(state, [{ issue: 301, mode: 'slot', batch: 'b1-a' }], NOW);
    const h = harness();

    const result = dissolveBatch(state, 'b1', { strategy: 'halved', reason: 'x' }, h.deps);

    expect(result.newBatches).not.toContain('b1-a');
    expect(new Set(result.state.batches.map((b) => b.id)).size).toBe(result.state.batches.length);
    expect(() => validateState(result.state)).not.toThrow();
  });

  it('leaves half-batch members able to re-enter the batch rail', () => {
    const h = harness();
    const result = dissolveBatch(
      batchState([201, 202, 203], 'validating'),
      'b1',
      { strategy: 'halved', reason: 'x' },
      h.deps
    );
    for (const issue of [201, 202, 203]) {
      expect(() => transitionIssue(result.state, issue, 'batched', {}, NOW)).not.toThrow();
    }
  });

  it('carries failure evidence onto every dissolve-requeued member', () => {
    const h = harness();
    const result = dissolveBatch(
      batchState([201, 202], 'validating'),
      'b1',
      { strategy: 'full', reason: 'eviction-threshold' },
      h.deps
    );
    expect(findEntry(result.state, 201)?.failure_evidence).toMatchObject({
      batch: 'b1',
      reason: 'eviction-threshold',
      attribution: 'none',
    });
  });

  it('journals which members were requeued and preserved, not just how many', () => {
    let state = batchState([201, 202, 203], 'validating');
    state = transitionIssue(state, 201, 'validated', {}, NOW);
    state = transitionIssue(state, 201, 'shipped-in-batch', {}, NOW);
    const h = harness();
    dissolveBatch(state, 'b1', { strategy: 'full', reason: 'x' }, h.deps);

    const dissolved = h.events.find((e) => e.event === 'batch-dissolved');
    expect(dissolved?.detail).toContain('requeued=202,203');
    expect(dissolved?.detail).toContain('preserved=201');
  });
});

// --- #840: member branches outlive landing; PR-conflict split keeps validated work ---

describe('#840 item 2: an aggregate-suite eviction parks the member on its live branch', () => {
  /** A scratch batch checkout with a bare `origin` holding the landed member's branch. */
  const withOrigin = () => {
    const scratch = scratchRepo([
      { subject: 'feat: a (#201)', file: 'a.txt', content: 'a\n' },
      { subject: 'feat: b (#202)', file: 'b.txt', content: 'b\n' },
    ]);
    const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-recovery-origin-'));
    dirs.push(origin);
    git(['init', '--bare', '--initial-branch=main', '.'], origin);
    git(['remote', 'add', 'origin', origin], scratch.repo);
    // Member 1's branch was pushed by its agent and — since #840 — kept on
    // origin after it landed. Another batch's branch for the same issue must
    // not be mistaken for it.
    git(['push', 'origin', `${scratch.head}:refs/heads/batch/b1-m1-201`], scratch.repo);
    git(['push', 'origin', `${scratch.head}:refs/heads/batch/b1-x-m1-201`], scratch.repo);
    return scratch;
  };

  it('parks it `evicted` with branch= recorded instead of requeueing full-cycle from the base', () => {
    const { repo, base } = withOrigin();
    let state = batchState([201, 202, 203]);
    state = transitionIssue(state, 201, 'validated', {}, NOW);
    const h = harness({ exec: createExecFn(60_000), suite: { ok: true, failing: [] } });
    h.deps.repoDir = repo;

    const result = evictMembers(
      state,
      'b1',
      {
        issues: [201],
        reason: 'suite-red-after-fix',
        attribution: 'overlap',
        ranges: rangesOf(repo, base),
        failingByMember: new Map([[201, [failingTest('a.test.ts', 'a fails')]]]),
      },
      h.deps
    );

    expect(result.evicted).toEqual([201]);
    expect(result.requeued).toEqual([]);
    expect(result.parked).toEqual([201]);
    const entry = findEntry(result.state, 201);
    expect(entry?.status).toBe('evicted');
    expect(entry?.failure_evidence).toMatchObject({
      batch: 'b1',
      reason: 'suite-red-after-fix',
      branch: 'batch/b1-m1-201',
      failing_tests: ['a.test.ts::a fails'],
    });
    expect(findBatch(result.state, 'b1')?.evictions[0]).toMatchObject({
      issue: 201,
      branch: 'batch/b1-m1-201',
    });
    expect(h.milestones.at(-1)?.milestone.kv).toMatchObject({ parked: '201', requeued: 'none' });

    // The operator's `sched requeue` continues it from that branch.
    const requeued = requeueParkedMember(result.state, 201, 'operator-requeue', NOW);
    expect(requeued.entry.status).toBe('requeued');
    expect(requeued.entry.mode).toBe('full');
    expect(requeued.entry.failure_evidence?.branch).toBe('batch/b1-m1-201');
  });

  it('falls back to the full-cycle requeue when the member branch is gone from origin', () => {
    const { repo, base } = withOrigin();
    git(['push', 'origin', '--delete', 'batch/b1-m1-201'], repo);
    const h = harness({ exec: createExecFn(60_000), suite: { ok: true, failing: [] } });
    h.deps.repoDir = repo;

    const result = evictMembers(
      batchState([201, 202, 203]),
      'b1',
      { issues: [201], reason: 'suite-red', attribution: 'overlap', ranges: rangesOf(repo, base) },
      h.deps
    );

    expect(result.requeued).toEqual([201]);
    expect(result.parked).toEqual([]);
    expect(findEntry(result.state, 201)?.mode).toBe('full');
  });
});

describe('#840 item 3: a PR-conflict split never re-batches a validated member', () => {
  /** 201 and 202 landed and validated; 203 never validated. */
  const mixed = () => {
    let state = batchState([201, 202, 203], 'awaiting-merge');
    state = transitionIssue(state, 201, 'validated', {}, NOW);
    state = transitionIssue(state, 202, 'validated', {}, NOW);
    return state;
  };

  it('rebase conflict: validated members stay landed (batch blocked, resumable); only the unvalidated member is split', () => {
    const h = harness({
      exec: (_file, args) => (args[0] === 'rebase' && args[1] !== '--abort' ? null : ''),
    });

    const result = handlePrConflict(mixed(), 'b1', h.deps);

    const batch = findBatch(result.state, 'b1');
    expect(batch?.status).toBe('blocked');
    expect(batch?.blocked_reason).toBe('dissolve-refused:rebase-conflict');
    expect(batch?.members).toEqual([201, 202]);
    for (const issue of [201, 202]) {
      expect(findEntry(result.state, issue)).toMatchObject({
        status: 'validated',
        batch: 'b1',
        mode: 'slot',
      });
    }
    // No other batch ever names a validated member.
    for (const other of result.state.batches.filter((b) => b.id !== 'b1')) {
      expect(other.members).not.toContain(201);
      expect(other.members).not.toContain(202);
    }
    expect(result.dissolve?.newBatches).toEqual(['b1-a']);
    expect(findBatch(result.state, 'b1-a')?.members).toEqual([203]);
    expect(findEntry(result.state, 203)?.batch).toBe('b1-a');
    expect(() => validateState(result.state)).not.toThrow();
  });

  it('suite red after a clean rebase: the gate re-runs over the landed members (validating), not a split of them', () => {
    const h = harness({ suite: { ok: false, failing: [failingTest('a.test.ts', 'a')] } });

    const result = handlePrConflict(mixed(), 'b1', h.deps);

    expect(result.rebased).toBe(true);
    const batch = findBatch(result.state, 'b1');
    expect(batch?.status).toBe('validating');
    expect(batch?.members).toEqual([201, 202]);
    expect(batch?.executing_member).toBe(2);
    expect(findEntry(result.state, 201)?.status).toBe('validated');
    expect(findEntry(result.state, 203)?.batch).toBe('b1-a');
  });
});

describe('#840: pruneMemberBranches (batch over → member branches deleted, live work kept)', () => {
  it('deletes the batch member branches no live entry continues from; keeps a parked member’s', () => {
    const { repo, head } = scratchRepo([]);
    const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-recovery-origin-'));
    dirs.push(origin);
    git(['init', '--bare', '--initial-branch=main', '.'], origin);
    git(['remote', 'add', 'origin', origin], repo);
    for (const b of [
      'batch/b1-m1-201',
      'batch/b1-m2-202',
      'batch/b1-m3-203',
      'batch/b1-a-m1-204',
      'batch/b1-20260925',
    ]) {
      git(['push', 'origin', `${head}:refs/heads/${b}`], repo);
    }
    let state = batchState([201, 202, 203]);
    // 202 parked on its branch (live work); 203 finished with a stale reference.
    state = {
      ...state,
      entries: state.entries.map((e) =>
        e.issue === 202 || e.issue === 203
          ? {
              ...e,
              failure_evidence: {
                batch: 'b1',
                reason: 'x',
                failing_tests: [],
                attribution: 'none' as const,
                reverted_commits: [],
                branch: `batch/b1-m${e.issue - 200}-${e.issue}`,
                at: NOW.toISOString(),
              },
            }
          : e
      ),
    };
    state = transitionIssue(state, 202, 'evicted', {}, NOW);
    state = transitionIssue(state, 203, 'stopped', {}, NOW);

    const pruned = pruneMemberBranches(createExecFn(60_000), repo, state, 'b1');

    expect(pruned).toEqual({
      deleted: ['batch/b1-m1-201', 'batch/b1-m3-203'],
      kept: ['batch/b1-m2-202'],
      failed: [],
    });
    const left = git(['ls-remote', '--heads', 'origin'], repo);
    expect(left).toContain('batch/b1-m2-202');
    // Another batch's member branch and the integration branch are never touched.
    expect(left).toContain('batch/b1-a-m1-204');
    expect(left).toContain('batch/b1-20260925');
    expect(left).not.toContain('batch/b1-m1-201');
  });

  it('returns null (deletes nothing) when origin cannot be listed', () => {
    expect(pruneMemberBranches(() => null, '/repo', batchState([201]), 'b1')).toBeNull();
  });
});

describe('#840 item 3 (review): a landed-but-unvalidated member is not split off', () => {
  it('stays in the batch — its commits are on the kept integration branch', () => {
    let state = batchState([201, 202, 203], 'awaiting-merge');
    state = transitionIssue(state, 201, 'validated', {}, NOW);
    state = patchBatch(
      state,
      'b1',
      {
        ranges: [201, 202].map((issue, i) => ({
          issue,
          from: String(i).repeat(40),
          to: String(i).repeat(40),
          commits: [String(i).repeat(40)],
          positions: [i],
        })),
      },
      NOW
    );
    const h = harness({
      exec: (_file, args) => (args[0] === 'rebase' && args[1] !== '--abort' ? null : ''),
    });

    const result = handlePrConflict(state, 'b1', h.deps);

    expect(findBatch(result.state, 'b1')?.members).toEqual([201, 202]);
    expect(findEntry(result.state, 202)?.batch).toBe('b1');
    expect(findEntry(result.state, 203)?.batch).toBe('b1-a');
  });
});
