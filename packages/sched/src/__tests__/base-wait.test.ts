/**
 * #1418: a unit whose PR is blocked only by its base branch waits without a slot and resumes
 * by itself. The proof and the re-check are the CLI's (`cli/src/base-wait.ts`); these tests
 * cover what the scheduler does with their answers.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareDispatchLog } from '../dispatch';
import {
  BASE_WAIT_CHECK_INTERVAL_MS,
  BASE_WAIT_GIVE_UP_MS,
  BASE_WAIT_TELL_MS,
  type BaseWaitCheck,
  buildStatusReport,
  createExecGroundTruth,
  type EngineDeps,
  enqueueEntries,
  type GroundTruthMilestone,
  Journal,
  type PrTruth,
  parseBaseWaitJson,
  type SchedConfig,
  SchedStore,
  tick,
} from '../index';
import { stubGroundTruth } from './helpers/ground-truth';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-base-wait-'));
  dirs.push(dir);
  return dir;
};

const ISSUE = 5680;
const PR = 5684;
const openPr = (over: Partial<PrTruth> = {}): PrTruth => ({
  state: 'OPEN',
  mergedAt: null,
  mergeable: 'MERGEABLE',
  blocked: false,
  autoMerge: true,
  ...over,
});

function harness(maxSlots = 1) {
  const dir = tempDir();
  const alive = new Set<number>();
  let pid = 100;
  let clock = Date.parse('2026-12-22T01:20:00Z');
  const milestones = new Map<number, GroundTruthMilestone>();
  const closed = new Set<number>();
  const labels = new Map<number, string[]>();
  const checks: number[] = [];
  const history = new Map<number, GroundTruthMilestone[]>();
  let down = false;
  let stopping = false;
  const told: string[] = [];
  let canTell = true;
  let onCheck: (() => void) | undefined;
  let pr: PrTruth = openPr();
  let answer: BaseWaitCheck | undefined = { verdict: 'waiting', reason: 'still red' };
  const store = new SchedStore(dir);
  const journal = new Journal(dir);
  const deps: EngineDeps = {
    store,
    journal,
    groundTruth: stubGroundTruth({
      latestMilestone: (i) => (down ? undefined : (milestones.get(i) ?? null)),
      milestonesSince: (i) => history.get(i),
      issueClosed: (i) => closed.has(i),
      prState: () => pr,
      issueLabels: (i) => labels.get(i) ?? [],
      baseWait: (i) => {
        checks.push(i);
        onCheck?.();
        return answer;
      },
      handToPerson: (_i, comment) => {
        told.push(comment);
        return canTell;
      },
    }),
    stopRequested: () => stopping,
    spawnDeps: {
      prepareLog: prepareDispatchLog,
      spawn: () => {
        alive.add(++pid);
        return pid;
      },
      kill: (p) => alive.delete(p),
      isAlive: (p) => alive.has(p),
      processStart: () => null,
    },
    now: () => new Date(clock),
    repoDir: dir,
    teardownExec: () => null,
    homeDir: tempDir(),
  };
  const config: SchedConfig = { max_slots: maxSlots };
  const h = {
    deps,
    config,
    alive,
    labels,
    closed,
    checks,
    milestones,
    history,
    told,
    setTold: (value: boolean) => {
      canTell = value;
    },
    setDown: (value: boolean) => {
      down = value;
    },
    setStopping: (value: boolean) => {
      stopping = value;
    },
    onCheck: (fn: () => void) => {
      onCheck = fn;
    },
    enqueue: (issue: number) =>
      store.withLock((s) => ({
        state: enqueueEntries(s, [{ issue, mode: 'full', tier: 'mid' }], new Date(clock)),
        result: undefined,
      })),
    entryOf: (issue: number) => store.load().entries.find((x) => x.issue === issue),
    tick: () => tick(deps, config),
    minutes: (n: number) => {
      clock += n * 60_000;
    },
    at: () => new Date(clock).toISOString(),
    entry: () => {
      const e = store.load().entries.find((x) => x.issue === ISSUE);
      if (!e) throw new Error('no entry');
      return e;
    },
    busySlots: () => store.load().slots.filter((s) => s.status !== 'idle').length,
    events: (name: string) =>
      fs
        .readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((e) => e.event === name),
    setPr: (over: Partial<PrTruth>) => {
      pr = openPr(over);
    },
    answer: (verdict: BaseWaitCheck['verdict'] | undefined, reason = 'why') => {
      answer = verdict && { verdict, reason };
    },
    /** The agent records a base failure and exits; the next tick sees it. */
    exitWaiting: (check = 'Security-Checks') => {
      milestones.set(ISSUE, {
        phase: 'ship',
        status: 'blocked',
        run: 'r-5680-ab12',
        at: new Date(clock).toISOString(),
        keys: { reason: 'base-red', pr: String(PR), check },
      });
      alive.clear();
    },
  };
  store.withLock((s) => ({
    state: enqueueEntries(s, [{ issue: ISSUE, mode: 'full', tier: 'mid' }], new Date(clock)),
    result: undefined,
  }));
  h.tick();
  expect(h.entry().status).toBe('dispatched');
  h.minutes(12);
  return h;
}

/** Let the interval pass, then run the tick that asks. */
function nextCheck(h: ReturnType<typeof harness>) {
  h.minutes(BASE_WAIT_CHECK_INTERVAL_MS / 60_000);
  return h.tick();
}

/** The check answers `ready`; the unit is dispatched on the tick after, like any queued issue. */
function resume(h: ReturnType<typeof harness>, reason?: string) {
  h.answer('ready', reason);
  expect(nextCheck(h).spawned).toEqual([]);
  expect(h.entry().status).toBe('queued');
  h.minutes(1);
  return h.tick();
}

describe('#1418 AC3/AC4: waiting for the base branch', () => {
  it('parks without a slot, a retry or an escalation, then resumes when the base is fixed', () => {
    const h = harness();
    h.exitWaiting();
    expect(h.tick().parked).toEqual([`issue:${ISSUE}`]);
    expect(h.entry()).toMatchObject({
      status: 'parked',
      pr: PR,
      reason: 'base-red:Security-Checks',
    });
    expect(h.busySlots()).toBe(0);
    for (const event of ['unverified-exit', 'suspect-dispatch', 'redispatched']) {
      expect(h.events(event)).toEqual([]);
    }

    // Bounded: ticks inside the interval ask nothing.
    for (let i = 0; i < 9; i++) {
      h.minutes(1);
      h.tick();
    }
    expect(h.checks).toEqual([]);
    h.minutes(1);
    h.tick();
    expect(h.checks).toEqual([ISSUE]);
    expect(h.entry().status).toBe('parked');

    expect(resume(h, 'Security-Checks passes on main').spawned).toEqual([`issue:${ISSUE}`]);
    expect(h.entry()).toMatchObject({ status: 'dispatched', tier: 'mid', reason: null });
    expect(h.entry().base_wait_checked_at).toBeNull();
    expect(h.events('requeued')[0].detail).toContain('base branch recovered');
  });

  it('starts a new wait for a second base failure (AC5)', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    resume(h);
    h.minutes(20);
    h.exitWaiting('Audit');
    expect(h.tick().parked).toEqual([`issue:${ISSUE}`]);
    expect(h.entry()).toMatchObject({ status: 'parked', tier: 'mid', reason: 'base-red:Audit' });
    expect(h.events('unverified-exit')).toEqual([]);
    expect(resume(h).spawned).toEqual([`issue:${ISSUE}`]);
  });

  it('treats a resumed agent that posted nothing new as an unverified exit', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    resume(h);
    h.minutes(5);
    h.alive.clear();
    expect(h.tick().parked).toEqual([]);
    expect(h.entry().status).not.toBe('parked');
  });

  it('fails the unit once when the wait reaches its limit', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.answer('expired', 'still red after 72h');
    expect(nextCheck(h).failed).toEqual([`issue:${ISSUE}`]);
    expect(h.entry()).toMatchObject({ status: 'failed', reason: 'base-wait-expired' });
    nextCheck(h);
    expect(h.checks).toHaveLength(1);
    expect(h.events('pr-watch-failed')).toHaveLength(1);
  });

  it.each(['unknown', undefined] as const)('keeps waiting when the check answers %s', (verdict) => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.answer(verdict);
    nextCheck(h);
    expect(h.entry().status).toBe('parked');
    nextCheck(h);
    expect(h.checks).toHaveLength(2);
  });

  it('keeps watching when someone runs the issue by hand', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.answer('none');
    nextCheck(h);
    expect(h.entry().status).toBe('parked');
    expect(resume(h).spawned).toEqual([`issue:${ISSUE}`]);
  });

  it('ends a wait whose check never answers, and does not flood the journal', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.answer(undefined);
    const asked = 22;
    for (let i = 0; i < asked; i++) nextCheck(h);
    expect(h.checks).toHaveLength(asked);
    expect(h.events('ground-truth-unreachable')).toHaveLength(2);
    expect(h.entry().status).toBe('parked');
    expect(h.told).toEqual([]);
    h.minutes(BASE_WAIT_GIVE_UP_MS / 60_000);
    h.setTold(false); // GitHub refuses the comment: try again before giving up
    nextCheck(h);
    expect(h.entry().status).toBe('parked');
    h.setTold(true);
    nextCheck(h);
    expect(h.entry()).toMatchObject({ status: 'failed', reason: 'base-wait-expired' });
    expect(h.told).toHaveLength(2);
    expect(h.told[1]).toContain(`PR #${PR}`);
    nextCheck(h);
    expect(h.told).toHaveLength(2);
  });

  it('ends an unanswered wait even when the issue can never be told', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.answer(undefined);
    h.setTold(false);
    h.minutes((BASE_WAIT_GIVE_UP_MS + BASE_WAIT_TELL_MS) / 60_000);
    nextCheck(h);
    expect(h.entry()).toMatchObject({ status: 'failed', reason: 'base-wait-expired' });
  });

  it('does not comment again when the check itself told the issue', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.answer('expired');
    h.minutes(BASE_WAIT_GIVE_UP_MS / 60_000);
    nextCheck(h);
    expect(h.entry().status).toBe('failed');
    expect(h.told).toEqual([]);
  });

  it('spends no retry when the exit could only be read behind the release fence', () => {
    const h = harness();
    h.exitWaiting();
    h.setDown(true);
    h.tick();
    // The engine's own release is now the latest milestone.
    const wait = h.milestones.get(ISSUE) as GroundTruthMilestone;
    h.history.set(ISSUE, [wait]);
    h.milestones.set(ISSUE, {
      ...wait,
      status: 'superseded',
      keys: { gen: '2', released: 'true' },
    });
    h.setDown(false);
    h.minutes(1);
    expect(h.tick().parked).toEqual([`issue:${ISSUE}`]);
    expect(h.entry().tier).toBe('mid');
    expect(h.events('unverified-exit')).toEqual([]);
  });

  it('reads other units after a slow check, so one that finished meanwhile is not respawned', () => {
    const h = harness(2);
    h.exitWaiting();
    h.tick();
    h.enqueue(7);
    h.minutes(1);
    h.tick();
    expect(h.entryOf(7)?.status).toBe('dispatched');
    h.onCheck(() => {
      h.milestones.set(7, {
        phase: 'ship',
        status: 'awaiting-merge',
        run: 'r-7-ab12',
        at: h.at(),
        keys: { pr: '9' },
      });
      h.alive.clear();
    });
    const result = nextCheck(h);
    expect(result.parked).toEqual(['issue:7']);
    expect(result.redispatched).toEqual([]);
  });

  it('starts no check while the engine is stopping', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.setStopping(true);
    nextCheck(h);
    expect(h.checks).toEqual([]);
    h.setStopping(false);
    h.tick();
    expect(h.checks).toEqual([ISSUE]);
  });
});

describe('#1418 AC6: nothing about merging gets easier', () => {
  it('ignores red, conflicting and label states of a waiting PR, but accepts its merge', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.setPr({ blocked: true, mergeable: 'CONFLICTING', autoMerge: false });
    h.minutes(5);
    h.tick();
    expect(h.entry().status).toBe('parked');
    h.setPr({ state: 'MERGED', mergedAt: h.at() });
    h.closed.add(ISSUE);
    h.minutes(5);
    expect(h.tick().mergeAccepted).toEqual([`issue:${ISSUE}`]);
  });

  it('fails the unit when its PR is closed unmerged', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.setPr({ state: 'CLOSED' });
    h.minutes(5);
    h.tick();
    expect(h.entry()).toMatchObject({ status: 'failed', reason: 'pr-closed-unmerged' });
  });

  it('does not resume over a hold label', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    h.labels.set(ISSUE, ['decision-pending']);
    expect(resume(h).spawned).toEqual([]);
    expect(h.entry().status).toBe('blocked');
  });

  it('does not park an ordinary blocked ship', () => {
    const h = harness();
    h.exitWaiting();
    const m = h.milestones.get(ISSUE);
    if (m) m.keys.reason = 'ci-failing';
    expect(h.tick().parked).toEqual([]);
    expect(h.checks).toEqual([]);
  });
});

describe('#1418: plumbing', () => {
  it('asks the CLI and rejects anything that is not a verdict', () => {
    const calls: string[][] = [];
    const truth = createExecGroundTruth((_file, args) => {
      calls.push(args);
      return '{"verdict":"ready","reason":"x"}';
    });
    expect(truth.baseWait?.(7)).toEqual({ verdict: 'ready', reason: 'x' });
    expect(calls[0]).toEqual([
      'runstate',
      'base-wait',
      'check',
      '--issue',
      '7',
      '--escalate',
      '--json',
    ]);
    for (const bad of [null, '', '[]', 'null', '{"verdict":"go"}']) {
      expect(parseBaseWaitJson(bad)).toBeUndefined();
    }
  });

  it('labels the issue, then comments, and reports a refused comment', () => {
    const calls: string[][] = [];
    let ok = true;
    const truth = createExecGroundTruth(
      (_file, args) => {
        calls.push(args);
        return ok || args[1] !== 'comment' ? '' : null;
      },
      { repo: 'o/r' }
    );
    expect(truth.handToPerson?.(7, 'text')).toBe(true);
    expect(calls).toEqual([
      ['issue', 'edit', '7', '-R', 'o/r', '--add-label', 'decision-pending'],
      ['issue', 'comment', '7', '-R', 'o/r', '--body', 'text'],
    ]);
    ok = false;
    expect(truth.handToPerson?.(7, 'text')).toBe(false);
  });

  it('shows the wait in sched status and survives a reload', () => {
    const h = harness();
    h.exitWaiting();
    h.tick();
    const report = buildStatusReport(h.deps.store.load(), h.config, 'p');
    expect(report.parked[0]).toMatchObject({ issue: ISSUE, pr: PR, base_wait_checked_at: h.at() });
  });
});
