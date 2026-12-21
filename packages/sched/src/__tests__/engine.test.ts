import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareDispatchLog } from '../dispatch';
import {
  buildStatusReport,
  createExecFn,
  type EngineDeps,
  type EnqueueInput,
  enqueueEntries,
  type GroundTruth,
  type GroundTruthMilestone,
  JOURNAL_DEDUP_REANNOUNCE_TICKS,
  Journal,
  type JournalEvent,
  type MergeMechanism,
  type PrTruth,
  type RunFenceBinder,
  type RunFenceReleaser,
  type RunFencer,
  requeueMember,
  runLoop,
  type SchedConfig,
  SchedStore,
  type SetupInfo,
  type SlotReleaseReason,
  type SpawnDeps,
  schedRunsLogPath,
  setPaused,
  stopIssue,
  tick,
  transitionIssue,
  transitionSlot,
} from '../index';
import { advanceStreak, patchEntry } from '../state';
import {
  writeAnnouncedWaitLog,
  writeApiErrorLog,
  writeFenceAbortLog,
  writeToolUseLog,
} from './helpers/dispatch-log';

function retryStrongTwice(h: ReturnType<typeof harness>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(h.tick().redispatched).toEqual(['issue:101']);
    expect(h.state().entries[0].tier).toBe('strong');
    h.advance(60 * 60_000);
  }
}

/**
 * Engine harness: a real SchedStore on a temp dir, fully fake process I/O
 * (spawn/kill/isAlive backed by a pid counter and a liveness set), and
 * scriptable ground truth. No subprocesses, no LLM calls. Since #468 the
 * ground truth is also scriptable for PR states and setup info, and the
 * teardown exec is a recording fake.
 */
function harness(
  opts?: {
    maxSlots?: number;
    stallTimeoutMs?: number;
    phaseStallTimeoutMs?: Record<string, number>;
    prPollIntervalMs?: number;
    labelPollIntervalMs?: number;
    fenceTakeoverTimeoutMs?: number;
    dispatch?: SchedConfig['dispatch'];
  },
  existingDir?: string
) {
  const dir = existingDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sched-engine-'));
  // Per-harness unique dir, removed in afterEach — never swept by name prefix,
  // which would delete a concurrent run's live dirs (#896).
  if (!existingDir) REGISTRIES.push(dir);
  const store = new SchedStore(dir);
  // Tracks whether the state lock is held, so a test can prove a read happens outside it (#887).
  let lockDepth = 0;
  const rawWithLock = store.withLock.bind(store);
  store.withLock = ((fn: Parameters<typeof rawWithLock>[0]) =>
    rawWithLock((state) => {
      lockDepth++;
      try {
        return fn(state);
      } finally {
        lockDepth--;
      }
    })) as typeof store.withLock;
  const journal = new Journal(dir);
  // #524: runs.jsonl telemetry writes under EngineDeps.homeDir — a fresh
  // tmp dir per harness, so no test ever touches the real machine's
  // ~/.dossier (every dead-pid/external-advance exit now appends an entry).
  // Registered for cleanup automatically — individual tests don't opt in.
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-engine-home-'));
  REGISTRIES.push(homeDir);

  let pidSeq = 4242;
  const alive = new Set<number>();
  const spawnCalls: Array<{ cmd: string[]; prompt: string; logFile: string; pid: number }> = [];
  const killedPids: number[] = [];
  const spawnDeps: SpawnDeps = {
    prepareLog: prepareDispatchLog,
    spawn: (cmd, prompt, logFile) => {
      const pid = pidSeq++;
      alive.add(pid);
      spawnCalls.push({ cmd, prompt, logFile, pid });
      return pid;
    },
    kill: (pid) => {
      killedPids.push(pid);
      return alive.delete(pid);
    },
    isAlive: (pid) => alive.has(pid),
    processStart: () => null, // no /proc in the fake — best-effort identity
  };

  const milestones = new Map<number, GroundTruthMilestone | null>();
  const closedIssues = new Set<number>();
  const branchHeads = new Map<string, string>();
  const unreachable = new Set<number>();
  const prStates = new Map<number, PrTruth | undefined>();
  const prUnreachable = new Set<number>();
  /** #596: open-PR-by-branch lookup — the terminal recovery check's ground truth. */
  const openPrs = new Map<string, number | null>();
  const openPrUnreachable = new Set<string>();
  /** Every branch the engine asked about — proves the guards that SKIP the lookup. */
  const openPrLookups: string[] = [];
  const setupInfos = new Map<number, SetupInfo | null | undefined>();
  const setupUnreachable = new Set<number>();
  /** #544: hard-block labels per issue (absent = no labels), and the read log. */
  const labelsByIssue = new Map<number, string[]>();
  const labelUnreachable = new Set<number>();
  const labelReads: number[] = [];
  let onLabelRead: ((issue: number) => void) | undefined;
  const teardownCalls: Array<{ file: string; args: string[]; cwd?: string }> = [];
  /** Scriptable teardown subprocess behavior (default: every call fails). */
  let teardownScript: (file: string, args: string[]) => string | null = () => null;
  let mergeMechanism: MergeMechanism | undefined;
  let onMechanismRead: (() => void) | undefined;
  const groundTruth: GroundTruth = {
    mergeMechanism: () => {
      onMechanismRead?.();
      return mergeMechanism;
    },
    latestMilestone: (issue) =>
      unreachable.has(issue) ? undefined : (milestones.get(issue) ?? null),
    issueClosed: (issue) => closedIssues.has(issue),
    branchHead: (branch) => branchHeads.get(branch) ?? null,
    prState: (pr) => (prUnreachable.has(pr) ? undefined : prStates.get(pr)),
    openPrForBranch: (branch) => {
      openPrLookups.push(branch);
      return openPrUnreachable.has(branch) ? undefined : (openPrs.get(branch) ?? null);
    },
    setupInfo: (issue) =>
      setupUnreachable.has(issue) ? undefined : (setupInfos.get(issue) ?? null),
    issueLabels: (issue) => {
      labelReads.push(issue);
      // #544: `pollLabels` runs OUTSIDE the lock, so a test needs a way to
      // mutate state between the read and the lock pass that consumes it.
      onLabelRead?.(issue);
      return labelUnreachable.has(issue) ? undefined : (labelsByIssue.get(issue) ?? []);
    },
  };
  const teardownExec = (file: string, args: string[], cwd?: string): string | null => {
    teardownCalls.push({ file, args, cwd });
    return teardownScript(file, args);
  };

  /**
   * Recording fake fencer (#504): monotonic per-run generations, and a switch to make
   * the fence fail so the degraded redispatch path is exercised. `spawnsBefore` is what
   * pins the ORDER the ladder must keep — the fence is written before the takeover
   * exists, so it survives the takeover dying too.
   */
  const fenceCalls: Array<{
    issue: number;
    run: string;
    phase: string;
    takeover: string;
    /** The generation the fence installed — null when the fencer was told to fail. */
    gen: number | null;
    spawnsBefore: number;
  }> = [];
  const fenceGens = new Map<string, number>();
  let fenceFails = false;
  const fencer: RunFencer = (issue, run, phase, takeover) => {
    if (fenceFails) {
      fenceCalls.push({ issue, run, phase, takeover, gen: null, spawnsBefore: spawnCalls.length });
      return { ok: false, reason: 'fake fencer told to fail' };
    }
    const gen = (fenceGens.get(run) ?? 0) + 1;
    fenceGens.set(run, gen);
    fenceCalls.push({ issue, run, phase, takeover, gen, spawnsBefore: spawnCalls.length });
    return { ok: true, gen };
  };

  /**
   * Recording fake binder (#683 AC2): the spawn-path pid bind. Fails on demand so the
   * degraded unbound-fence path is exercised.
   */
  const bindCalls: Array<{
    issue: number;
    run: string;
    phase: string;
    takeover: string;
    gen: number;
    pid: number;
    pidStart: number | null;
  }> = [];
  let bindFails = false;
  const fenceBinder: RunFenceBinder = (issue, run, phase, takeover, gen, pid, pidStart) => {
    bindCalls.push({ issue, run, phase, takeover, gen, pid, pidStart });
    if (bindFails) return { ok: false, reason: 'fake binder told to fail' };
    return { ok: true, gen };
  };

  /**
   * Recording fake releaser (#683 AC1): the exit-detected release. Fails on demand so
   * the stale-on-read backstop stays the only path that clears a ghost.
   */
  const releaseCalls: Array<{
    issue: number;
    run: string;
    phase: string;
    takeover: string;
    gen: number;
  }> = [];
  let releaseFails = false;
  const fenceReleaser: RunFenceReleaser = (issue, run, phase, takeover, gen) => {
    releaseCalls.push({ issue, run, phase, takeover, gen });
    if (releaseFails) return { ok: false, reason: 'fake releaser told to fail' };
    return { ok: true, gen };
  };

  let clock = new Date('2026-08-29T12:00:00Z');
  const deps: EngineDeps = {
    store,
    journal,
    groundTruth,
    spawnDeps,
    now: () => clock,
    repoDir: dir,
    teardownExec,
    fencer,
    fenceBinder,
    fenceReleaser,
    homeDir,
  };

  const config: SchedConfig = {
    max_slots: opts?.maxSlots ?? 3,
    ...(opts?.stallTimeoutMs !== undefined ? { stall_timeout_ms: opts.stallTimeoutMs } : {}),
    ...(opts?.prPollIntervalMs !== undefined ? { pr_poll_interval_ms: opts.prPollIntervalMs } : {}),
    ...(opts?.labelPollIntervalMs !== undefined
      ? { label_poll_interval_ms: opts.labelPollIntervalMs }
      : {}),
    ...(opts?.phaseStallTimeoutMs !== undefined ||
    opts?.fenceTakeoverTimeoutMs !== undefined ||
    opts?.dispatch !== undefined
      ? {
          dispatch: {
            ...opts?.dispatch,
            ...(opts?.phaseStallTimeoutMs !== undefined
              ? { phase_stall_timeout_ms: opts.phaseStallTimeoutMs }
              : {}),
            ...(opts?.fenceTakeoverTimeoutMs !== undefined
              ? { fence_takeover_timeout_ms: opts.fenceTakeoverTimeoutMs }
              : {}),
          },
        }
      : {}),
  };

  return {
    dir,
    homeDir,
    store,
    journal,
    spawnCalls,
    killedPids,
    alive,
    milestones,
    closedIssues,
    branchHeads,
    unreachable,
    prStates,
    prUnreachable,
    openPrs,
    openPrUnreachable,
    openPrLookups,
    setupInfos,
    setupUnreachable,
    labelsByIssue,
    labelUnreachable,
    labelReads,
    setOnLabelRead: (hook: (issue: number) => void) => {
      onLabelRead = hook;
    },
    teardownCalls,
    fenceCalls,
    setFenceFails: (fails: boolean) => {
      fenceFails = fails;
    },
    bindCalls,
    releaseCalls,
    setBindFails: (fails: boolean) => {
      bindFails = fails;
    },
    setReleaseFails: (fails: boolean) => {
      releaseFails = fails;
    },
    /** Drop the binder entirely — an engine built before #683. */
    removeFenceBinder: () => {
      deps.fenceBinder = undefined;
    },
    /** Drop the releaser entirely — an engine built before #683. */
    removeFenceReleaser: () => {
      deps.fenceReleaser = undefined;
    },
    /** Drop the fencer entirely — an engine built before #504, or misconfigured. */
    removeFencer: () => {
      deps.fencer = undefined;
    },
    setTeardownScript: (script: (file: string, args: string[]) => string | null) => {
      teardownScript = script;
    },
    /** A convention-valid worktree path for this harness's repo dir. */
    wt: (name: string) => path.join(dir, 'worktrees', name),
    config,
    deps,
    enqueue: (inputs: EnqueueInput[]) =>
      store.withLock((state) => ({ state: enqueueEntries(state, inputs, clock), result: null })),
    tick: () => tick(deps, config),
    state: () => store.load(),
    events: () => journal.read(),
    /** #525: whether a `slot-released` event for `issue` with `reason` was journaled. */
    hasSlotReleased: (issue: number, reason: SlotReleaseReason) =>
      journal
        .read()
        .some(
          (e: JournalEvent) =>
            e.event === 'slot-released' && e.issue === issue && e.reason === reason
        ),
    setMilestone: (
      issue: number,
      phase: string,
      status = 'done',
      at?: string,
      keys: Record<string, string> = {}
    ) =>
      milestones.set(issue, {
        phase,
        status,
        run: `r-${issue}-ab12`,
        at: at ?? clock.toISOString(),
        keys,
      }),
    onMechanismRead: (fn: () => void) => {
      onMechanismRead = fn;
    },
    lockHeld: () => lockDepth > 0,
    setMergeMechanism: (m: MergeMechanism | undefined) => {
      mergeMechanism = m;
    },
    setPr: (pr: number, truth: Partial<PrTruth> & { state: PrTruth['state'] }) =>
      prStates.set(pr, {
        mergedAt: null,
        mergeable: 'MERGEABLE',
        blocked: false,
        ...truth,
      }),
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    clock: () => clock,
  };
}

/** The milestone shape a detached ship run posts when parking its PR (#468). */
function parkMilestone(pr: number, at?: string): GroundTruthMilestone {
  return {
    phase: 'ship',
    status: 'awaiting-merge',
    run: 'r-1-x',
    at: at ?? new Date('2026-08-29T12:00:00Z').toISOString(),
    keys: { pr: String(pr), head: 'abc1234', ci_fix_attempts: '0' },
  };
}

const REGISTRIES: string[] = [];
afterEach(() => {
  for (const dir of REGISTRIES.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('dispatch (AC1: spawn with --model per tier; pid/phase/progress in state.json)', () => {
  it('dispatches a runnable unit as a spawned agent process with the tier model', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'strong' }]);

    const result = h.tick();

    expect(result.spawned).toEqual(['issue:101']);
    expect(h.spawnCalls).toHaveLength(1);
    // `--model` per tier: strong → opus on the default claude template
    expect(h.spawnCalls[0].cmd).toContain('opus');
    expect(h.spawnCalls[0].cmd.join(' ')).toMatch(/--model opus/);
    expect(h.spawnCalls[0].prompt).toContain('#101');

    // pid + phase + last-progress timestamp persisted in state.json (AC1)
    const state = h.state();
    const slot = state.slots.find((s) => s.unit === 'issue:101');
    expect(slot?.status).toBe('running');
    expect(slot?.pid).toBe(h.spawnCalls[0].pid);
    expect(slot?.phase).toBe('gate');
    expect(slot?.last_progress_at).toBe(h.clock().toISOString());
    expect(state.entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
    // durable on disk, not just in memory
    expect(JSON.parse(fs.readFileSync(h.store.statePath, 'utf8')).slots[0].pid).toBe(
      h.spawnCalls[0].pid
    );
  });

  it('#713: dispatches a full-cycle entry through its recorded profile', () => {
    const h = harness({
      dispatch: {
        dispatch_profiles: {
          openai: {
            command: ['opencode', 'run', '-m', '{model}'],
            tier_models: { mid: 'openai/gpt-5.6-luna' },
          },
        },
      },
    });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 713, mode: 'full', tier: 'mid', dispatch: 'openai' }]);

    h.tick();

    expect(h.spawnCalls[0]?.cmd).toEqual(['opencode', 'run', '-m', 'openai/gpt-5.6-luna']);
  });

  it('respects max_slots: a second runnable unit waits for a free slot', () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mid' },
      { issue: 102, mode: 'full', tier: 'mid' },
    ]);

    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.state().entries.find((e) => e.issue === 102)?.status).toBe('queued');
  });

  it('paused scheduler reconciles live units but makes no new assignments', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    h.store.withLock((state) => ({ state: { ...state, paused: true }, result: null }));

    const result = h.tick();
    expect(result.spawned).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(1);
  });
});

describe('#810: a requeued parked batch member continues from its member branch', () => {
  it('appends the PRIOR WORK instruction naming the recorded member branch to the cycle prompt', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 810, mode: 'full', tier: 'mid' }]);
    h.store.withLock((state) => ({
      state: {
        ...state,
        entries: state.entries.map((e) =>
          e.issue === 810
            ? {
                ...e,
                failure_evidence: {
                  batch: 'b-20260924-02',
                  reason: 'agent-exited-unverified',
                  failing_tests: [],
                  attribution: 'none' as const,
                  reverted_commits: [],
                  branch: 'batch/b-20260924-02-m1-810',
                  at: new Date().toISOString(),
                },
              }
            : e
        ),
      },
      result: null,
    }));

    h.tick();

    const prompt = h.spawnCalls[0]?.prompt ?? '';
    expect(prompt).toContain('PRIOR WORK');
    expect(prompt).toContain('git fetch origin batch/b-20260924-02-m1-810');
    // The exit reason is untrusted milestone text — never interpolated into
    // an engine-written instruction.
    expect(prompt).not.toContain('agent-exited-unverified');
  });

  it('adds nothing for an entry with no recorded branch', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 811, mode: 'full', tier: 'mid' }]);
    h.tick();
    expect(h.spawnCalls[0]?.prompt).not.toContain('PRIOR WORK');
  });
});

describe('#840 item 4: the ENGINE bases a requeued member on its recorded branch', () => {
  /** Issue 840 requeued full-cycle out of batch b-840 (base `develop`), its work on its member branch. */
  const requeuedMember = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) => {
    h.enqueue([
      { issue: 900, mode: 'slot', batch: 'b-840', anchor: 899, base_branch: 'develop' },
      { issue: 840, mode: 'full', tier: 'mid' },
    ]);
    h.store.withLock((state) => ({
      state: {
        ...state,
        entries: state.entries.map((e) =>
          e.issue === 840
            ? {
                ...e,
                failure_evidence: {
                  batch: 'b-840',
                  reason: 'suite-red-after-fix',
                  failing_tests: [],
                  attribution: 'overlap' as const,
                  reverted_commits: ['abcdef1234567890abcdef1234567890abcdef12'],
                  branch: 'batch/b-840-m1-840',
                  at: new Date().toISOString(),
                  ...extra,
                },
              }
            : e
        ),
      },
      result: null,
    }));
  };

  it('seeds the resume trail (setup on the member branch) BEFORE the first spawn, once', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    const seeds: Array<{ issue: number; seed: unknown; spawnsBefore: number }> = [];
    h.deps.resumeSeeder = (issue, seed) => {
      seeds.push({ issue, seed, spawnsBefore: h.spawnCalls.length });
      return { ok: true, run: 'r-840-5eed' };
    };
    requeuedMember(h);

    h.tick();

    expect(seeds).toEqual([
      {
        issue: 840,
        seed: expect.objectContaining({
          branch: 'batch/b-840-m1-840',
          baseBranch: 'develop',
          batch: 'b-840',
        }),
        spawnsBefore: 0,
      },
    ]);
    const entry = h.state().entries.find((e) => e.issue === 840);
    expect(entry?.failure_evidence?.resume_run).toBe('r-840-5eed');
    expect(h.spawnCalls[0]?.prompt).toContain('r-840-5eed');
    // #840 review: a post-landing eviction's reverted commits are named, so a
    // rebase onto a base carrying their reverts does not silently drop them.
    expect(h.spawnCalls[0]?.prompt).toContain('REVERTED');
    expect(h.spawnCalls[0]?.prompt).toContain('abcdef123456');
    expect(h.events().some((e) => e.event === 'resume-seeded')).toBe(true);
  });

  it('never re-seeds an entry whose trail was already seeded (a respawn resumes its own progress)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    let calls = 0;
    h.deps.resumeSeeder = () => {
      calls += 1;
      return { ok: true, run: 'r-840-other' };
    };
    requeuedMember(h, { resume_run: 'r-840-5eed' });

    h.tick();

    expect(calls).toBe(0);
    expect(h.spawnCalls).toHaveLength(1);
  });

  it('a failed seed is journaled and the dispatch still goes out (prompt fallback)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.deps.resumeSeeder = () => ({ ok: false, reason: 'gh down' });
    requeuedMember(h);

    h.tick();

    expect(h.spawnCalls).toHaveLength(1);
    expect(h.spawnCalls[0]?.prompt).toContain('PRIOR WORK');
    expect(h.events().find((e) => e.event === 'resume-seed-failed')?.detail).toContain('gh down');
    expect(
      h.state().entries.find((e) => e.issue === 840)?.failure_evidence?.resume_run
    ).toBeUndefined();
  });
});

describe('completion verification (AC2: an agent exiting is never proof of completion)', () => {
  it('exit + verified report-done milestone → complete; slot freed; entry done', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();

    // The agent exits (pid dies) AND ground truth confirms report done.
    h.alive.delete(h.spawnCalls[0].pid);
    h.setMilestone(101, 'report', 'done');

    const result = h.tick();
    expect(result.completed).toEqual(['issue:101']);
    const state = h.state();
    expect(state.entries.find((e) => e.issue === 101)?.status).toBe('done');
    const slot = state.slots.find((s) => s.id === 1);
    expect(slot?.status).toBe('idle');
    expect(slot?.unit).toBeNull();
    // #525: the most common release path — verified completion via a report-done
    // milestone (not external-advance) — journals `slot-released` with reason
    // 'verify-complete', matching the sibling `verify-complete` event, not 'completed'.
    expect(h.events().some((e) => e.event === 'verify-complete' && e.issue === 101)).toBe(true);
    expect(h.hasSlotReleased(101, 'verify-complete')).toBe(true);
  });

  it('exit WITHOUT a verified milestone → unit NOT complete → redispatched one tier stronger', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const firstPid = h.spawnCalls[0].pid;

    writeToolUseLog(h.spawnCalls[h.spawnCalls.length - 1].logFile);
    // Agent exits having done nothing verifiable — exit alone proves nothing.
    h.alive.delete(firstPid);

    const result = h.tick();

    expect(result.completed).toHaveLength(0);
    expect(result.redispatched).toEqual(['issue:101']);
    // tier escalated mechanical → mid, a new agent spawned with the mid model
    const state = h.state();
    expect(state.entries.find((e) => e.issue === 101)?.tier).toBe('mid');
    expect(state.entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
    expect(h.spawnCalls).toHaveLength(2);
    expect(h.spawnCalls[1].cmd).toContain('sonnet');
    expect(h.spawnCalls[1].pid).not.toBe(firstPid);
    expect(state.slots.find((s) => s.unit === 'issue:101')?.recoveries).toBe(1);
    // journal records the unverified exit
    const events = h.journal.read().map((e) => e.event);
    expect(events).toContain('exit-detected');
    expect(events).toContain('verify-incomplete');
    expect(events).toContain('redispatched');
  });

  it('exit on an issue that GitHub says is closed → complete (ground truth wins)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    h.alive.delete(h.spawnCalls[0].pid);
    h.closedIssues.add(101);

    const result = h.tick();
    expect(result.completed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
  });

  it('#610: the issue rail journals stale-milestone-ignored once per DISPATCH, not once per tick', () => {
    // The batch member rail was fixed in #610; the issue rail ran the same
    // per-tick emitter and fires far more often — a 40-minute unit carrying
    // one stale milestone emitted ~20 identical lines, each forwarded to
    // Telegram by tick.sh, burying the events an operator is watching for.
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick(); // dispatch 1
    const staleAt = new Date(h.clock().getTime() - 3 * 60 * 60 * 1000).toISOString();
    h.setMilestone(101, 'report', 'done', staleAt);

    h.tick();
    h.tick();
    h.tick();
    const perDispatch = () =>
      h.events().filter((e) => e.event === 'stale-milestone-ignored' && e.issue === 101);
    expect(perDispatch()).toHaveLength(1);

    // A FRESH dispatch re-arms it: the marker holds the `spawned_at` it was
    // decided for, so a new spawn invalidates it with no reset site. The unit
    // is redispatched by killing the agent and letting the ladder respawn it.
    // The clock must move first — the marker compares timestamps, so two
    // dispatches sharing one frozen test clock are indistinguishable.
    h.advance(60 * 1000);
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    h.tick(); // unverified exit → redispatch (new spawned_at)
    h.tick();
    h.tick();
    expect(perDispatch()).toHaveLength(2);
  });

  it('#575: a report/done milestone from a PREVIOUS run (predates this dispatch) does not external-advance — agent keeps running until a fresh report/done posts', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick(); // spawns; slot.spawned_at = current clock (T)
    const pid = h.spawnCalls[0].pid;

    // Re-enqueue scenario: the issue's latest milestone is its PREVIOUS run's
    // report/done, posted 3 hours before THIS dispatch spawned.
    const staleAt = new Date(h.clock().getTime() - 3 * 60 * 60 * 1000).toISOString();
    h.setMilestone(101, 'report', 'done', staleAt);

    const result = h.tick();
    expect(result.completed).toHaveLength(0);
    expect(h.alive.has(pid)).toBe(true); // the fresh agent was NOT killed
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.status).toBe('running');
    expect(h.events().some((e) => e.event === 'external-advance' && e.issue === 101)).toBe(false);
    expect(h.events().some((e) => e.event === 'stale-milestone-ignored' && e.issue === 101)).toBe(
      true
    );
    // #610: the event's `at` is the ENGINE's decision time, and the ignored
    // milestone's own timestamp is carried separately — the same shape the
    // batch member rail emits, so `events.jsonl` has one vocabulary, not one
    // per rail.
    const ignored = h.events().find((e) => e.event === 'stale-milestone-ignored');
    expect(ignored?.milestone_at).toBe(staleAt);
    expect(ignored?.at).not.toBe(staleAt);

    // A fresh report/done, posted at/after dispatch, DOES complete it.
    h.alive.delete(pid);
    h.setMilestone(101, 'report', 'done'); // at = current clock, >= spawned_at
    const result2 = h.tick();
    expect(result2.completed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
  });

  it('#575: agent exits with only a stale pre-dispatch report/done milestone → recovers via the escalation ladder (unverified exit), not done', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const firstPid = h.spawnCalls[0].pid;

    const staleAt = new Date(h.clock().getTime() - 3 * 60 * 60 * 1000).toISOString();
    h.setMilestone(101, 'report', 'done', staleAt);
    h.alive.delete(firstPid);

    const result = h.tick();
    expect(result.completed).toHaveLength(0);
    expect(result.redispatched).toEqual(['issue:101']);
    const events = h.journal.read().map((e) => e.event);
    expect(events).toContain('exit-detected');
    expect(events).toContain('verify-incomplete');
    expect(events).toContain('redispatched');
  });
});

describe('per-tier dispatch commands (#527 — mixed agent-CLI escalation ladders)', () => {
  it('a fake two-CLI ladder: mid spawns cmd A, an unverified exit escalates and strong spawns cmd B', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    // mid → a cheap fake "opencode" binary with its own model; strong → a
    // different fake "claude" binary with its own model — the AC2 scenario:
    // "a unit can start on one CLI+model and be rescued on another".
    h.config.dispatch = {
      tiers: {
        mid: { command: ['fake-opencode', 'run', '--model', '{model}'], model: 'fake-glm' },
        strong: { command: ['fake-claude', '-p', '--model', '{model}'], model: 'fake-opus' },
      },
    };
    h.enqueue([{ issue: 527, mode: 'full', tier: 'mid' }]);
    h.tick();
    const firstPid = h.spawnCalls[0].pid;

    // mid tier spawned cmd A, with cmd A's own model.
    expect(h.spawnCalls[0].cmd).toEqual(['fake-opencode', 'run', '--model', 'fake-glm']);

    // The agent exits having posted nothing verifiable — exit alone proves nothing,
    // and the ladder redispatches one tier stronger.
    writeToolUseLog(h.spawnCalls[h.spawnCalls.length - 1].logFile);
    h.alive.delete(firstPid);
    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:527']);
    expect(h.state().entries.find((e) => e.issue === 527)?.tier).toBe('strong');
    expect(h.spawnCalls).toHaveLength(2);
    // strong tier spawned a DIFFERENT binary (cmd B), not cmd A with a new model.
    expect(h.spawnCalls[1].cmd).toEqual(['fake-claude', '-p', '--model', 'fake-opus']);
    expect(h.spawnCalls[1].pid).not.toBe(firstPid);

    // AC3: the redispatched journal event records both the agent CLI and the model.
    const redispatchedEvent = h.events().find((e) => e.event === 'redispatched' && e.issue === 527);
    expect(redispatchedEvent?.cmd).toBe('fake-claude -p --model fake-opus');
    expect(redispatchedEvent?.model).toBe('fake-opus');

    // AC3: the spawned event for the mid-tier dispatch also recorded the model.
    const spawnedEvents = h.events().filter((e) => e.event === 'spawned' && e.issue === 527);
    expect(spawnedEvents[0]?.model).toBe('fake-glm');
    expect(spawnedEvents[1]?.model).toBe('fake-opus');
  });

  it('a per-tier prompt override actually reaches the spawned agent (AC1 — declared+validated+resolved is not enough, it must be consumed)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.config.dispatch = {
      tiers: { mid: { prompt: 'MID-TIER-CUSTOM-PROMPT for #{issue}' } },
    };
    h.enqueue([{ issue: 527, mode: 'full', tier: 'mid' }]);
    h.tick();

    expect(h.spawnCalls[0].prompt).toContain('MID-TIER-CUSTOM-PROMPT for #527');
    // a tier without its own override still gets the global default prompt
    const h2 = harness();
    REGISTRIES.push(h2.dir);
    h2.enqueue([{ issue: 528, mode: 'full', tier: 'strong' }]);
    h2.tick();
    expect(h2.spawnCalls[0].prompt).not.toContain('MID-TIER-CUSTOM-PROMPT');
  });
});

describe('reconciliation tick (AC3: external advance + orphaned pids after restart)', () => {
  it('externally-advanced state completes a unit whose agent is still alive', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    // Someone else finished the work; the spawned agent is still running.
    h.setMilestone(101, 'report', 'done');

    const result = h.tick();

    expect(result.externalAdvances).toEqual(['issue:101']);
    // the leftover agent is killed and the slot reclaimed
    expect(h.killedPids).toContain(h.spawnCalls[0].pid);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
    expect(h.state().slots.find((s) => s.id === 1)?.status).toBe('idle');
    // #525: the completion path journals a distinct slot-released event, not just
    // the completion event itself — a report reading the journal can see the slot
    // emptied at 11:38:06Z instead of inferring it from the next `assigned`.
    expect(h.hasSlotReleased(101, 'external-advance')).toBe(true);
    // #525: the cause event is journaled before its release, not after — a reader
    // scanning the trail forward sees why the slot emptied before seeing that it did.
    const events = h.events();
    const causeIdx = events.findIndex((e) => e.event === 'external-advance' && e.issue === 101);
    const releasedIdx = events.findIndex((e) => e.event === 'slot-released' && e.issue === 101);
    expect(causeIdx).toBeGreaterThanOrEqual(0);
    expect(releasedIdx).toBeGreaterThan(causeIdx);
  });

  it(
    '#525 regression: three independent units fill max_slots=3; one finishes via ' +
      'external-advance (issue closed) → a fourth runnable unit is assigned on the very next tick',
    () => {
      const h = harness({ maxSlots: 3 });
      REGISTRIES.push(h.dir);
      h.enqueue([
        { issue: 101, mode: 'full' },
        { issue: 102, mode: 'full' },
        { issue: 103, mode: 'full' },
      ]);
      h.tick();
      expect(h.spawnCalls).toHaveLength(3);
      expect(h.state().slots.every((s) => s.status === 'running')).toBe(true);

      // A fourth independent, runnable unit shows up once all three slots are full —
      // it has to wait for capacity (max_slots=3), same as the pilot's dependency-free
      // dispatch queue.
      h.enqueue([{ issue: 104, mode: 'full' }]);
      const waiting = h.tick();
      expect(waiting.spawned).toHaveLength(0);
      expect(h.state().entries.find((e) => e.issue === 104)?.status).toBe('queued');
      expect(h.spawnCalls).toHaveLength(3);

      // #101 reaches a terminal state via external-advance (its issue closed,
      // mirroring the pilot's #499 "issue closed" event) while its agent still
      // nominally holds the slot.
      h.closedIssues.add(101);

      const result = h.tick();

      expect(result.externalAdvances).toEqual(['issue:101']);
      // The freed slot was reused for #104 in the SAME tick — no 2h44m gap.
      expect(result.spawned).toEqual(['issue:104']);
      expect(h.state().entries.find((e) => e.issue === 104)?.status).toBe('dispatched');
      expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
      // sched status never shows the terminal unit as still running in a slot.
      expect(h.state().slots.some((s) => s.unit === 'issue:101')).toBe(false);
      expect(h.state().slots.filter((s) => s.status === 'running')).toHaveLength(3);
      expect(h.hasSlotReleased(101, 'external-advance')).toBe(true);
    }
  );

  it('orphaned pid after a sched restart: dead pid on a running slot → exit rail → verify', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    // Simulate the restart: every recorded pid belongs to a dead process.
    h.alive.clear();

    const result = h.tick();

    // exit detected, not trusted: no milestone → NOT complete, redispatched
    expect(result.completed).toHaveLength(0);
    expect(result.redispatched).toEqual(['issue:101']);
    const events = h.journal.read().map((e) => e.event);
    expect(events).toContain('exit-detected');
    expect(h.spawnCalls).toHaveLength(2); // respawned
  });

  it('updates the live phase from the milestone trail (AC6)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    h.setMilestone(101, 'implement', 'done');

    h.tick();

    const report = buildStatusReport(h.state(), h.config, 'test');
    expect(report.slots.find((s) => s.unit === 'issue:101')?.phase).toBe('implement');
    expect(h.journal.read().some((e) => e.event === 'phase-updated')).toBe(true);
  });

  it('captures the branch from the setup milestone and treats a new head as progress', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();

    // setup milestone carries branch=
    h.milestones.set(101, {
      phase: 'setup',
      status: 'done',
      run: 'r',
      at: h.clock().toISOString(),
      keys: { branch: 'feature/101-x' },
    });
    h.tick();
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.branch).toBe('feature/101-x');

    // a WIP push moves the remote head — that is progress even with NO new milestone
    const before = h.state().slots.find((s) => s.unit === 'issue:101')?.last_progress_at;
    h.advance(20 * 60 * 1000); // 20 min: under the 30-min stall timeout
    h.branchHeads.set('feature/101-x', 'aaabbb111');
    h.milestones.delete(101); // no new milestone at all
    h.tick();

    const slot = h.state().slots.find((s) => s.unit === 'issue:101');
    expect(slot?.last_head).toBe('aaabbb111');
    expect(slot?.last_progress_at).not.toBe(before);
    // and no stall fired
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
  });
});

describe('#682: progress journals once per distinct milestone (dedup + trigger attribution)', () => {
  function progressHarness() {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    return h;
  }

  const progressEvents = (h: ReturnType<typeof harness>) =>
    h.journal.read().filter((e) => e.event === 'progress');

  it('AC5: three consecutive ticks against one unchanged milestone produce exactly one entry; a new milestone produces a second', () => {
    const h = progressHarness();

    h.advance(60_000);
    h.setMilestone(101, 'setup', 'done', h.clock().toISOString());
    h.tick();
    const firstProgressStamp = h.clock().toISOString();
    h.advance(60_000);
    h.tick();
    h.advance(60_000);
    h.tick();

    let prog = progressEvents(h);
    expect(prog).toHaveLength(1);
    expect(prog[0]?.detail).toBe('milestone setup/done');

    // the stall anchor still advanced on the milestone signal — the dedup is
    // journal-only, it must never mask a live unit from the stall ladder
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.last_progress_at).toBe(
      firstProgressStamp
    );

    h.advance(60_000);
    h.setMilestone(101, 'plan', 'done', h.clock().toISOString());
    h.tick();

    prog = progressEvents(h);
    expect(prog).toHaveLength(2);
    expect(prog[1]?.detail).toBe('milestone plan/done');
  });

  it('AC2: the same phase/status re-reached under a NEW run id journals a fresh entry', () => {
    const h = progressHarness();

    h.advance(60_000);
    h.milestones.set(101, {
      phase: 'setup',
      status: 'done',
      run: 'r-101-first',
      at: h.clock().toISOString(),
      keys: {},
    });
    h.tick();
    expect(progressEvents(h)).toHaveLength(1);

    // a resumed/redispatched run legitimately re-reaches setup/done under a
    // new run id — de-duplication, not suppression
    h.advance(60_000);
    h.milestones.set(101, {
      phase: 'setup',
      status: 'done',
      run: 'r-101-second',
      at: h.clock().toISOString(),
      keys: {},
    });
    h.tick();

    const prog = progressEvents(h);
    expect(prog).toHaveLength(2);
    expect(prog[1]?.run).toBe('r-101-second');
    expect(prog[1]?.detail).toBe('milestone setup/done');
  });

  it('AC3: a persisting milestone re-announces every JOURNAL_DEDUP_REANNOUNCE_TICKS ticks with since/ticks_persisted, so "still at X after N ticks" is legible from one line', () => {
    const h = progressHarness();

    h.advance(60_000);
    h.setMilestone(101, 'implement', 'done', h.clock().toISOString());
    h.tick(); // streak tick 1 — journals
    for (let i = 0; i < JOURNAL_DEDUP_REANNOUNCE_TICKS - 1; i++) {
      h.advance(60_000);
      h.tick(); // silent under the dedup — except the window tick, which re-announces
    }

    const prog = progressEvents(h);
    expect(prog).toHaveLength(2);
    expect(prog[1]?.detail).toBe('milestone implement/done');
    expect(prog[1]?.since).toBe(prog[0]?.since);
    expect(prog[1]?.ticks_persisted).toBe(JOURNAL_DEDUP_REANNOUNCE_TICKS);
    // the marker persists: no third entry until the window elapses again
    h.advance(60_000);
    h.tick();
    expect(progressEvents(h)).toHaveLength(2);
  });

  it('a push-driven signal journals as "new pushed commit" with the head — never labelled with the unchanged milestone', () => {
    const h = progressHarness();

    h.advance(60_000);
    h.milestones.set(101, {
      phase: 'setup',
      status: 'done',
      run: 'r-101-ab12',
      at: h.clock().toISOString(),
      keys: { branch: 'feature/101-x' },
    });
    h.tick();
    expect(progressEvents(h)).toHaveLength(1);

    // a WIP push with NO new milestone: real motion, but the milestone did
    // not move — the old code labelled this entry "milestone setup/done"
    h.advance(60_000);
    h.branchHeads.set('feature/101-x', 'aaabbb111');
    h.tick();

    const prog = progressEvents(h);
    expect(prog).toHaveLength(2);
    expect(prog[1]?.detail).toBe('new pushed commit');
    expect(prog[1]?.head).toBe('aaabbb111');
    // and the stall anchor advanced — the dedup never touches it
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.last_progress_at).toBe(
      h.clock().toISOString()
    );
  });
});

describe('stall/escalation ladder (AC4)', () => {
  function stalledHarness() {
    const h = harness({ stallTimeoutMs: 30 * 60 * 1000 });
    REGISTRIES.push(h.dir);
    return h;
  }

  /** Spawns issue 101, posts a milestone naming `next` as the in-flight phase, and registers it as progress. */
  function startInPhase(h: ReturnType<typeof stalledHarness>, phase: string, next: string) {
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(101, phase, 'done', undefined, { next });
    h.advance(60_000);
    expect(h.tick().redispatched).toHaveLength(0);
  }

  function resumed(keys: Record<string, string> = {}) {
    const h = harness({
      stallTimeoutMs: 3600000 / 2,
      phaseStallTimeoutMs: { review: 90 * 60_000 },
    });
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick();
    h.advance(1000);
    h.setMilestone(101, 'gate', 'done', undefined, {
      next: 'setup',
      resumed_from: 'review',
      verified: 'branch,head',
      branch: 'work',
      ...keys,
    });
    h.branchHeads.set('work', 'a'.repeat(40));
    h.tick();
    h.tick();
    return h;
  }

  it('#1390 resumes an interrupted stall kill and isolates the replacement log', () => {
    const h = resumed();
    const log = h.spawnCalls[0].logFile;
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const old = fs.openSync(log, 'a');
    try {
      const kill = h.deps.spawnDeps.kill;
      h.deps.spawnDeps.kill = (pid) => {
        kill(pid);
        throw new Error('simulated restart');
      };
      h.advance(91 * 60000);
      expect(() => h.tick()).toThrow('simulated restart');
      expect(h.state().slots[0].stall_pending).toBe(true);
      h.deps.spawnDeps.kill = kill;
      expect(h.tick().redispatched).toEqual(['issue:101']);
      expect(h.state().entries[0].tier).toBe('mid');
      fs.writeSync(old, 'stale writer');
      expect(fs.readFileSync(log, 'utf8')).not.toContain('stale writer');
    } finally {
      fs.closeSync(old);
    }
  });
  it('#1390 rechecks reachability and closure after fencing is interrupted', () => {
    const h = resumed();
    h.deps.fencer = () => {
      throw new Error('fence interrupted');
    };
    h.advance(91 * 60000);
    expect(() => h.tick()).toThrow('fence interrupted');
    h.unreachable.add(101);
    expect(h.tick().redispatched).toEqual([]);
    h.unreachable.delete(101);
    h.closedIssues.add(101);
    expect(h.tick().externalAdvances).toEqual(['issue:101']);
    expect(h.spawnCalls).toHaveLength(1);
    expect(fs.readFileSync(schedRunsLogPath(h.homeDir), 'utf8').trim().split('\n')).toHaveLength(1);
  });
  it('#1390 parks recovery during shutdown', () => {
    const h = resumed();
    h.advance(91 * 60000);
    h.deps.stopRequested = () => true;
    expect(h.tick().redispatched).toEqual([]);
    expect(h.state().slots[0].status).toBe('recovering');
    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
  });
  it('#1390: a verified review resume outlives setup, then retries at the same tier', () => {
    const h = resumed();
    h.advance(31 * 60_000);
    expect(h.tick().redispatched).toEqual([]);
    expect(h.killedPids).toEqual([]);
    expect(h.state().slots[0].recoveries).toBe(0);
    h.advance(59 * 60_000);
    expect(h.tick().redispatched).toEqual(['issue:101']);
    expect(h.state().entries[0].tier).toBe('mid');
    expect(h.events().find((e) => e.event === 'stalled')).toMatchObject({
      active_phase: 'review',
      stall_timeout_ms: 90 * 60_000,
      tier_decision: 'same-tier',
      detail: 'stall',
      last_progress_at: expect.any(String),
    });
  });
  it.each([
    { resumed_from: 'none', verified: 'none' },
    { verified: 'branch' },
    { verified: 'branch,not-head' },
    { resumed_from: 'reviewing' },
    { verified: 'head,branch,garbage' },
  ])('#1390 ignores invalid review evidence %j', (keys) => {
    const h = resumed(keys);
    h.advance(31 * 60_000);
    expect(h.tick().redispatched).toEqual(['issue:101']);
    expect(h.events().find((e) => e.event === 'stalled')?.active_phase).toBe('setup');
  });
  it.each([1, 10800000])('#1390 rejects another issue’s resume at offset %i', (offset) => {
    const h = resumed();
    const m = h.milestones.get(101);
    if (!m) throw Error('missing fixture');
    m.run = 'r-102-ab12';
    m.at = new Date(h.clock().getTime() + offset).toISOString();
    h.advance(31 * 60_000);
    expect(h.tick().redispatched).toEqual(['issue:101']);
  });
  it.each([
    'task',
    'bash',
  ])('#1390: %s evidence delays recovery only until its own deadline', (tool) => {
    const h = resumed();
    const log = h.spawnCalls[0].logFile;
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const start = h.clock().getTime();
    const emit = (minutes: number, count: number, sessionID = 's') => {
      const at = start + minutes * 60_000;
      fs.appendFileSync(
        log,
        `${JSON.stringify({
          type: 'tool_use',
          sessionID,
          timestamp: at,
          part: {
            type: 'tool',
            sessionID: 's',
            callID: 'call1',
            tool,
            state: {
              status: tool === 'task' ? 'completed' : 'running',
              time: { start, end: at },
              input: { description: 'Security review', command: 'npm test' },
              metadata: { output: `Tests ${count} passed` },
            },
          },
        })}\n`
      );
    };
    for (let i = 0; i < 32; i++) emit(i + 1, 1);
    fs.writeFileSync(
      log,
      fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .map((line, i) => line.replace('call1', `old${i}`))
        .join('\n')
    );
    emit(70, 10);
    if (tool === 'bash') emit(80, 20);
    const minutes = tool === 'task' ? 70 : 80;
    h.advance(91 * 60_000);
    expect(h.tick().redispatched).toEqual([]);
    const at = new Date(start + minutes * 60_000).toISOString();
    expect(h.state().slots[0].last_progress_at).toBe(at);
    expect(h.events().at(-1)).toMatchObject({
      event: 'progress',
      active_phase: 'review',
      last_progress_at: at,
    });
    // Even after the first event rolls out of the bounded tail, replay
    // with a fresh observation time cannot earn a second extension.
    fs.writeFileSync(log, '');
    emit(120, 20);
    // Refresh the observation time of all 32 earlier calls, including
    // the one evicted when the 33rd call was credited.
    for (let i = 0; i < 32; i++) emit(120, 1);
    fs.writeFileSync(
      log,
      fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .map((line, i) => (i === 0 ? line : line.replace('call1', `old${i - 1}`)))
        .join('\n')
    );
    emit(130, 100, 'unrelated');
    fs.appendFileSync(log, 'still running\nTests 999 passed\n');
    h.advance((minutes - 1) * 60_000);
    expect(h.tick().redispatched).toEqual(['issue:101']);
    expect(h.events().find((e) => e.event === 'stalled')?.last_progress_at).toBe(at);
  });

  it('30 minutes without milestone or commit → redispatch at the same tier', () => {
    const h = stalledHarness();
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const firstPid = h.spawnCalls[0].pid;

    h.advance(31 * 60 * 1000);
    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:101']);
    expect(h.killedPids).toContain(firstPid); // stalled agent killed
    const state = h.state();
    expect(state.entries.find((e) => e.issue === 101)?.tier).toBe('mechanical');
    expect(h.spawnCalls[1].cmd).toContain('haiku');
    expect(state.slots.find((s) => s.unit === 'issue:101')?.process_retries).toBe(1);
    expect(h.journal.read().some((e) => e.event === 'stalled')).toBe(true);
    // #524: a stall-killed dispatch is a real, completed dispatch — it must
    // get its own runs.jsonl entry, not silently vanish (the stalled agent
    // never gets a chance to exit on its own, so the dead-pid rail alone
    // would never record it).
    const logFile = schedRunsLogPath(h.homeDir);
    expect(fs.existsSync(logFile)).toBe(true);
    const entries = fs
      .readFileSync(logFile, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ unit: 'issue:101' });
  });

  it('a new milestone inside the window prevents the stall', () => {
    const h = stalledHarness();
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick();
    h.advance(20 * 60 * 1000);
    h.setMilestone(101, 'implement', 'done');
    h.advance(20 * 60 * 1000); // 40 min total, but progress 20 min ago

    const result = h.tick();
    expect(result.redispatched).toHaveLength(0);
    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mid');
  });

  it('cap 2 retries, then failed + TRANSITIVE dependents blocked', () => {
    // One slot: 101 runs; 102/103 are dep-blocked on it; 104 waits in queue.
    const h = harness({ maxSlots: 1, stallTimeoutMs: 30 * 60 * 1000 });
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mechanical' },
      { issue: 102, mode: 'full', tier: 'mid', deps: [101] },
      { issue: 103, mode: 'full', tier: 'mid', deps: [102] },
      { issue: 104, mode: 'full', tier: 'mid' }, // independent: unaffected
    ]);
    h.tick();
    expect(h.spawnCalls).toHaveLength(1); // only 101 (102/103 dep-blocked, 104 waits)

    // Same-tier retry 1
    h.advance(31 * 60 * 1000);
    let result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mechanical');

    // Same-tier retry 2
    h.advance(31 * 60 * 1000);
    result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mechanical');

    // Stall 3: cap reached → failed, dependents blocked transitively
    h.advance(31 * 60 * 1000);
    result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    const state = h.state();
    expect(state.entries.find((e) => e.issue === 101)?.status).toBe('failed');
    expect(state.entries.find((e) => e.issue === 101)?.reason).toBe('recovery-cap');
    expect(state.entries.find((e) => e.issue === 102)?.status).toBe('blocked');
    expect(state.entries.find((e) => e.issue === 102)?.reason).toBe('dep-failed:101');
    expect(state.entries.find((e) => e.issue === 103)?.status).toBe('blocked');
    expect(state.entries.find((e) => e.issue === 103)?.reason).toBe('dep-failed:101');
    // the independent unit took over the freed slot in the same tick
    expect(state.entries.find((e) => e.issue === 104)?.status).toBe('dispatched');
    expect(state.slots.find((s) => s.unit === 'issue:101')).toBeUndefined();
    expect(h.journal.read().some((e) => e.event === 'dependents-blocked')).toBe(true);
    // #525: the failure rail journals a distinct slot-released event for #101 itself.
    // 102/103 never held a slot (blocked before ever being dispatched — a dependent
    // can only run once its dependency is SATISFIED, so `blockTransitiveDependents`'s
    // own slot-release branch is a defensive guard, not reachable via a simple chain
    // like this one): confirm no phantom `slot-released` was journaled for them.
    // The same reachability argument covers #524's `recordDispatchRunLog` call on
    // that branch — it is defensive for the same reason, so no runs.jsonl entry is
    // expected here either.
    expect(h.hasSlotReleased(101, 'unit-failed')).toBe(true);
    const events = h.events().filter((e) => e.event === 'slot-released');
    expect(events.every((e) => e.issue === 101)).toBe(true);
  });

  it('a strongest-tier stall gets two bounded same-tier retries', () => {
    const h = stalledHarness();
    h.enqueue([{ issue: 101, mode: 'full', tier: 'strong' }]);
    h.tick();
    h.advance(31 * 60 * 1000);

    retryStrongTwice(h);
    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe('recovery-cap');
  });

  it('an unverified exit at the strongest tier fails the unit and attributes last_tool from the dispatch log (#591)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'strong' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    // The agent armed Monitor to wait on a background command, then ended its
    // turn — exactly the #591 trap. The fake spawn never creates the runs dir.
    writeToolUseLog(spawn.logFile);
    h.alive.delete(spawn.pid);

    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe(
      'unverified-exit-at-strongest-tier'
    );
    const failedEvent = h.journal.read().find((e) => e.event === 'unit-failed' && e.issue === 101);
    expect(failedEvent?.last_tool).toBe('Monitor');
  });

  it('a same-tick verify-incomplete (ground truth reachable immediately) attributes last_tool (#591/#620 AC1)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    writeToolUseLog(spawn.logFile);
    h.alive.delete(spawn.pid); // ground truth stays reachable — no outage this time

    const result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    const viEvent = h.journal
      .read()
      .find((e) => e.event === 'verify-incomplete' && e.issue === 101);
    expect(viEvent?.last_tool).toBe('Monitor');
  });

  it('a verify-incomplete decision delayed by a ground-truth outage still attributes last_tool (#620)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    // The agent armed Monitor, then exited — but this time ground truth is
    // ALSO unreachable at the exact moment the dead pid is detected (a `gh`
    // outage overlapping the exit, not a hypothetical). #596/#524 already
    // proved this combination happens; #620's bug was that the tool name
    // read on THIS tick was silently dropped when the decision deferred.
    writeToolUseLog(spawn.logFile);
    h.alive.delete(spawn.pid);
    h.unreachable.add(101);

    const first = h.tick();
    expect(first.redispatched).toHaveLength(0);
    expect(
      h.journal.read().some((e) => e.event === 'ground-truth-unreachable' && e.issue === 101)
    ).toBe(true);
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.status).toBe('verifying');

    // Truth returns on a LATER tick — the slot is no longer `running`, so
    // `recordDispatchRunLog`'s exactly-once guard would refuse to re-read;
    // the fix re-derives it independently instead of losing it.
    h.unreachable.delete(101);
    const second = h.tick();
    expect(second.redispatched).toEqual(['issue:101']);
    const viEvent = h.journal
      .read()
      .find((e) => e.event === 'verify-incomplete' && e.issue === 101);
    expect(viEvent?.last_tool).toBe('Monitor');
  });

  it('a verify-incomplete with no parseable tool omits last_tool rather than defaulting it (#620 AC2)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];
    // No dispatch log at all — nothing to parse.
    h.alive.delete(spawn.pid);

    const result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    const viEvent = h.journal
      .read()
      .find((e) => e.event === 'verify-incomplete' && e.issue === 101);
    expect(viEvent).toBeDefined();
    expect(viEvent?.last_tool).toBeUndefined();
  });

  /**
   * #596's arrange: a strong-tier (= strongest, no escalation left) unit with
   * a branch recorded in slot.branch, whose agent has just exited unverified.
   * `kill()` last so a test can script ground truth in between.
   */
  function strongTierUnverifiedExit(branch = 'feature/101-x') {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'strong' }]);
    h.tick();
    // The setup milestone records the branch (captured into slot.branch).
    h.setMilestone(101, 'setup', 'done', undefined, { branch });
    writeToolUseLog(h.spawnCalls[h.spawnCalls.length - 1].logFile);
    h.tick();
    return {
      h,
      branch,
      kill: () => h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid),
    };
  }

  it('a strongest-tier unverified exit whose branch already has an open PR parks instead of failing (#596 AC2/AC3/AC6)', () => {
    const { h, kill } = strongTierUnverifiedExit();
    // The agent opened a PR but exited without posting the park milestone —
    // the #3985 shape: ground truth (branch → open PR) is the only record.
    h.openPrs.set('feature/101-x', 3999);
    kill();

    const result = h.tick();
    expect(result.failed).toHaveLength(0);
    expect(result.parked).toEqual(['issue:101']);
    const entry = h.state().entries.find((e) => e.issue === 101);
    expect(entry?.status).toBe('parked');
    expect(entry?.pr).toBe(3999);
    const parkedEvent = h.journal.read().find((e) => e.event === 'pr-parked' && e.issue === 101);
    expect(parkedEvent?.pr).toBe(3999);
    expect(parkedEvent?.detail).toBe('unverified-exit-recovered-open-pr');
    expect(parkedEvent?.branch).toBe('feature/101-x'); // which ref produced the PR
    expect(h.hasSlotReleased(101, 'parked')).toBe(true);
    // A unit that demonstrably opened a PR is proof the dispatch was healthy —
    // it must not be left counting toward a `dispatch-unhealthy` auto-pause,
    // exactly as the milestone-verified park resets the streak (#505).
    expect(h.state().consecutive_suspect_dispatches).toBe(0);
  });

  it('a strongest-tier unverified exit with a known branch but NO open PR still fails terminally (#596 AC4)', () => {
    // No entry in h.openPrs for this branch: a verified "no open PR".
    const { h, kill } = strongTierUnverifiedExit();
    kill();

    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe(
      'unverified-exit-at-strongest-tier'
    );
    // "we checked and there was none" is recorded, so it is distinguishable
    // from the unreachable case below on the SAME unit-failed reason.
    const failed = h.events().find((e) => e.event === 'unit-failed' && e.issue === 101);
    expect(failed?.pr_check).toBe('none');
  });

  it('a strongest-tier unverified exit fails closed when the open-PR lookup is unreachable (#596 AC5)', () => {
    const { h, kill } = strongTierUnverifiedExit();
    h.openPrUnreachable.add('feature/101-x'); // gh unreachable — never park on a guess
    kill();

    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(result.parked).toHaveLength(0);
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe(
      'unverified-exit-at-strongest-tier'
    );
    // Failing closed is correct, but silently failing closed is what stranded
    // imboard-monorepo#3999: the operator must be able to tell "we checked,
    // there was no PR" from "gh was down and we wrote this unit off anyway".
    const failed = h.events().find((e) => e.event === 'unit-failed' && e.issue === 101);
    expect(failed?.pr_check).toBe('unreachable');
    expect(
      h
        .events()
        .some(
          (e) =>
            e.event === 'ground-truth-unreachable' &&
            e.issue === 101 &&
            String(e.detail).includes('open-PR check')
        )
    ).toBe(true);
  });

  it('a STALLED unit at the strongest tier never adopts an open PR — the rescue is unverified-exit only (#596)', () => {
    // A hung agent never had the chance to open anything; a PR on its branch
    // belongs to an earlier dispatch. Widening the cause guard would silently
    // convert every strongest-tier stall into a park.
    const h = harness({ stallTimeoutMs: 1000 });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'strong' }]);
    h.tick();
    h.setMilestone(101, 'setup', 'done', undefined, { branch: 'feature/101-x' });
    h.tick();
    h.openPrs.set('feature/101-x', 3999);
    h.advance(60 * 60 * 1000); // well past the stall allowance; the agent stays ALIVE

    retryStrongTwice(h);
    const result = h.tick();
    expect(result.parked).toHaveLength(0);
    expect(result.failed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe('recovery-cap');
    expect(h.openPrLookups).toHaveLength(0); // never even asked
  });

  it('the phase now in flight (via next=) gets its own allowance — implement default is 90 min, not the 30-min global (#495)', () => {
    const h = stalledHarness(); // global stall_timeout_ms=30min; implement keeps its 90-min built-in default
    startInPhase(h, 'plan', 'implement');

    h.advance(31 * 60 * 1000); // ~31 min since last progress — past the 30-min global, well under 90 min
    let result = h.tick();
    expect(result.redispatched).toHaveLength(0);

    h.advance(60 * 60 * 1000); // ~91 min since last progress — past the implement allowance
    result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    // the journal records WHICH allowance fired, not just that one did (supportability)
    const stalled = h.journal.read().find((e) => e.event === 'stalled');
    expect(stalled?.active_phase).toBe('implement');
    expect(stalled?.stall_timeout_ms).toBe(90 * 60 * 1000);
  });

  it('a phase without a built-in override still stalls at the 30-min global default (no regression)', () => {
    const h = stalledHarness();
    startInPhase(h, 'implement', 'review');

    h.advance(30 * 60 * 1000); // ~31 min since last progress
    const result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
  });

  it('an operator override via dispatch.phase_stall_timeout_ms wins over the built-in default', () => {
    const h = harness({
      stallTimeoutMs: 30 * 60 * 1000,
      phaseStallTimeoutMs: { implement: 5 * 60 * 1000 },
    });
    REGISTRIES.push(h.dir);
    startInPhase(h, 'plan', 'implement');

    h.advance(5 * 60 * 1000); // ~6 min since last progress — past the 5-min override, well under the 90-min built-in default
    const result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
  });
});

describe('pushed-commit stall signal for a slot no milestone ever named (#684)', () => {
  // The issue:4156 shape: the slot's `branch` was never captured because the
  // setup milestone was no longer the LATEST milestone during any poll of this
  // slot's life (a redispatch, or a re-run of an issue with an existing
  // trail). Only the issue's setup milestone — via ground-truth `setupInfo` —
  // still knows the branch.
  function noBranchCapturedHarness() {
    const h = harness({ stallTimeoutMs: 30 * 60 * 1000 });
    REGISTRIES.push(h.dir);
    return h;
  }

  it('AC5/AC1: a unit that pushes a commit inside the window and posts no milestone is not stalled', () => {
    const h = noBranchCapturedHarness();
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'bug/101-x' });
    h.enqueue([{ issue: 101, mode: 'full', tier: 'strong' }]);
    h.tick();
    // Latest milestone: implement/done, `next=review` — a long review phase
    // legitimately posts nothing more until it ends.
    h.setMilestone(101, 'implement', 'done', undefined, { next: 'review' });

    // 20 min in, the agent pushes review WIP commits. No new milestone.
    h.advance(20 * 60 * 1000);
    h.branchHeads.set('bug/101-x', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(h.tick().redispatched).toHaveLength(0);

    // 40 min without a milestone — but the branch advanced on the remote
    // 20 min ago, inside the window: the AND of the documented rule holds.
    h.advance(20 * 60 * 1000);
    const result = h.tick();
    expect(result.redispatched).toHaveLength(0);
    expect(h.journal.read().some((e) => e.event === 'stalled')).toBe(false);
    expect(h.alive.size).toBe(1); // the working agent was NOT killed
  });

  it('AC2: the recovered branch is persisted and last_head is populated — None was "not yet observed"', () => {
    const h = noBranchCapturedHarness();
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'bug/101-x' });
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick();

    // First observation with the branch already on the remote (a previous
    // dispatch pushed it): the slot records what it sees.
    h.branchHeads.set('bug/101-x', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    h.tick();
    let slot = h.state().slots.find((s) => s.unit === 'issue:101');
    expect(slot?.branch).toBe('bug/101-x');
    expect(slot?.last_head).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    // A second push advances the signal; the progress journal names the push.
    h.advance(60_000);
    h.branchHeads.set('bug/101-x', 'cccccccccccccccccccccccccccccccccccccccc');
    h.tick();
    slot = h.state().slots.find((s) => s.unit === 'issue:101');
    expect(slot?.last_head).toBe('cccccccccccccccccccccccccccccccccccccccc');
    const progress = h.journal
      .read()
      .filter((e) => e.event === 'progress')
      .at(-1);
    expect(progress?.detail).toBe('new pushed commit');
    expect(progress?.head).toBe('cccccccccccccccccccccccccccccccccccccccc');
  });

  it('AC3: a stall verdict records what it checked — last milestone time, last observed head, head at decision time', () => {
    const h = noBranchCapturedHarness(); // no setupInfo branch anywhere
    h.enqueue([{ issue: 101, mode: 'full', tier: 'strong' }]);
    h.tick();
    h.setMilestone(101, 'implement', 'done');
    h.advance(31 * 60 * 1000);

    retryStrongTwice(h);
    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']); // strongest tier: terminal — the issue:4156 kill shape
    const failed = h.journal.read().find((e) => e.event === 'unit-failed' && e.issue === 101);
    expect(failed?.last_milestone_at).toBe(h.milestones.get(101)?.at);
    expect(failed?.last_head).toBeNull(); // the head was never observed — the #4156 signature
    expect(failed?.decision_head).toBeNull(); // and no head existed at decision time either
  });

  it('AC3: the same verdict evidence rides the non-terminal stalled event on a lower rung', () => {
    const h = noBranchCapturedHarness();
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick();
    h.advance(31 * 60 * 1000);

    const result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    const stalled = h.journal.read().find((e) => e.event === 'stalled');
    expect(stalled?.last_milestone_at).toBeNull(); // no milestone had ever posted
    expect(stalled?.last_head).toBeNull();
    expect(stalled?.decision_head).toBeNull();
  });
});

describe('slot refill (AC5: immediate and automatic)', () => {
  it('regression: a freed slot is refilled by the SAME tick — no runnable unit waits', () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mid' },
      { issue: 102, mode: 'full', tier: 'mid' },
    ]);

    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.state().slots.find((s) => s.unit === 'issue:101')).toBeDefined();

    // 101 finishes and its exit is verifiable
    h.alive.delete(h.spawnCalls[0].pid);
    h.setMilestone(101, 'report', 'done');

    const result = h.tick();

    // 101 completed AND 102 was spawned — in one tick
    expect(result.completed).toEqual(['issue:101']);
    expect(result.spawned).toEqual(['issue:102']);
    const state = h.state();
    expect(state.slots).toHaveLength(1); // the single slot, reused
    expect(state.slots[0].unit).toBe('issue:102');
    expect(state.slots[0].status).toBe('running');
    expect(state.entries.find((e) => e.issue === 101)?.status).toBe('done');
    expect(state.entries.find((e) => e.issue === 102)?.status).toBe('dispatched');
  });
});

describe('unit priority (#565): a ready batch reserves its slot over a competing issue', () => {
  it('reserves the sole free slot for the higher-priority ready batch WHEN the batch pass can actually claim it', () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    // Wire minimal batchExec/runBatchSuite stubs so the reservation gate
    // (engine.ts's `batchPassWillRun`) sees the batch pass as configured —
    // without this, reserving the slot would starve #101 forever, since
    // nothing would ever be able to claim it (the bug this test guards).
    h.deps.batchExec = () => null;
    h.deps.runBatchSuite = () => ({ ok: true, failing: [] });
    // #101 (full-cycle, default priority 0) enqueued first — older, but
    // lower priority than the batch's default (10).
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.enqueue([{ issue: 102, mode: 'slot', batch: 'b1', tier: 'mid' }]);
    expect(h.state().batches.find((b) => b.id === 'b1')?.status).toBe('ready');

    h.tick();

    // dispatchAssignments (issue-only) must NOT have spawned #101 — the dry
    // run over both kinds ranked the ready batch first and the reservation
    // left the slot free rather than handing it to the lower-priority issue.
    expect(h.spawnCalls).toHaveLength(0);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('queued');
  });

  it('does NOT reserve a slot for a ready batch when batch dispatch is not configured — the issue dispatches instead (no permanent starvation)', () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    // This harness configures no batchExec/runBatchSuite (the common case
    // for an engine that only drives full-cycle issues) — a ready batch
    // that nothing can ever claim must not withdraw capacity from issues
    // forever. Regression test for the bug the review of #565 found: the
    // reservation originally fired unconditionally.
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.enqueue([{ issue: 102, mode: 'slot', batch: 'b1', tier: 'mid' }]);
    expect(h.state().batches.find((b) => b.id === 'b1')?.status).toBe('ready');

    h.tick();

    expect(h.spawnCalls).toHaveLength(1);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
  });

  it('with no competing batch, the issue is dispatched as before (no regression)', () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);

    h.tick();

    expect(h.spawnCalls).toHaveLength(1);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
  });

  it('journals the priority on each issue assignment', () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid', priority: 3 }]);

    h.tick();

    const assigned = h.events().find((e) => e.event === 'assigned' && e.unit === 'issue:101');
    expect(assigned?.priority).toBe(3);
  });
});

describe('restart self-healing', () => {
  it('a slot left assigned by a crash between assign and spawn is spawned on the next tick', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();

    // Simulate the crash: roll the slot back to assigned with no pid — direct
    // state surgery, exactly what a crash between assign and spawn persists.
    h.store.withLock((state) => ({
      state: {
        ...state,
        slots: state.slots.map((s) =>
          s.unit === 'issue:101' ? { ...s, status: 'assigned' as const, pid: null, phase: null } : s
        ),
      },
      result: null,
    }));

    const result = h.tick();
    expect(result.spawned).toEqual(['issue:101']);
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.status).toBe('running');
  });

  it('does not spawn an assigned crash-recovery slot while paused', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    h.store.withLock((state) => ({
      state: {
        ...setPaused(state, true),
        slots: state.slots.map((slot) =>
          slot.unit === 'issue:101'
            ? { ...slot, status: 'assigned' as const, pid: null, phase: null }
            : slot
        ),
      },
      result: null,
    }));

    h.tick();

    expect(h.spawnCalls).toHaveLength(1);
    expect(h.state().slots.find((slot) => slot.unit === 'issue:101')?.status).toBe('assigned');
  });

  it('a dispatched entry no slot holds (crash window) returns to the queue', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();

    // Simulate the crash: slot vanished while the entry stayed dispatched.
    h.store.withLock((state) => ({
      state: { ...state, slots: [], next_slot_id: 1 },
      result: null,
    }));

    const result = h.tick();
    // requeued → reassigned → spawned again in the same tick
    expect(result.spawned).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.status).toBe('running');
  });
});

describe('runLoop post-tick handoff', () => {
  it('awaits an async callback and stops before the next tick when the callback requests shutdown', async () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    let callbacks = 0;
    let stopAfterTick = false;

    await runLoop(
      h.deps,
      { ...h.config, reconcile_interval_ms: 1 },
      () => stopAfterTick,
      async (result) => {
        callbacks += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(result.spawned).toEqual(['issue:101']);
        stopAfterTick = true;
      }
    );

    expect(callbacks).toBe(1);
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.state().slots.find((slot) => slot.unit === 'issue:101')?.status).toBe('running');
  });
});

describe('ground-truth outage pause (decision 2, option A)', () => {
  it('an unreachable poll pauses the stall decision — no kill, no redispatch, journaled', () => {
    const h = harness({ stallTimeoutMs: 30 * 60 * 1000 });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick();
    const pid = h.spawnCalls[0].pid;

    // Outage: the milestone poll fails, the stall window elapses.
    h.unreachable.add(101);
    h.advance(45 * 60 * 1000);
    const result = h.tick();

    expect(result.redispatched).toHaveLength(0);
    expect(result.failed).toHaveLength(0);
    expect(h.killedPids).toHaveLength(0); // the healthy agent was NOT killed
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
    expect(h.journal.read().some((e) => e.event === 'ground-truth-unreachable')).toBe(true);

    // Truth returns WITH progress made during the outage → progress, still no stall.
    h.unreachable.delete(101);
    h.setMilestone(101, 'implement', 'done');
    const after = h.tick();
    expect(after.redispatched).toHaveLength(0);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
    void pid;
  });

  it('an agent exit during an outage holds in verifying; truth returning completes it', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();

    // The agent exits DURING the outage — exit detection is local truth and
    // still fires; verification pauses because truth is unreachable.
    h.alive.delete(h.spawnCalls[0].pid);
    h.unreachable.add(101);
    let result = h.tick();
    expect(result.completed).toHaveLength(0);
    expect(result.redispatched).toHaveLength(0); // NOT failed as unverified — paused
    const slot = h.state().slots.find((s) => s.unit === 'issue:101');
    expect(slot?.status).toBe('verifying');

    // Truth returns and confirms report done → the held exit completes.
    h.unreachable.delete(101);
    h.setMilestone(101, 'report', 'done');
    result = h.tick();
    expect(result.completed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
  });

  it('an agent exit during an outage, with truth returning empty, rides the recovery ladder once', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.alive.delete(h.spawnCalls[0].pid);
    h.unreachable.add(101);
    h.tick(); // paused in verifying

    h.unreachable.delete(101); // truth returns: no milestone exists (known-absent)
    const result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']); // NOW the ladder decides
    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mechanical');
  });
});

describe('dispatch-health pause (#505: quota/auth walls never ride the per-unit ladder alone)', () => {
  it('one instant unverified exit is journaled suspect-dispatch but does not pause', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();

    // Exits immediately (same tick, zero elapsed) with nothing verifiable —
    // exactly what a quota wall killing the very first request looks like.
    h.alive.delete(h.spawnCalls[0].pid);
    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:101']); // the ladder is unchanged
    expect(h.journal.read().some((e) => e.event === 'suspect-dispatch')).toBe(true);
    expect(h.state().paused).toBe(false);
    expect(h.state().consecutive_suspect_dispatches).toBe(1);
    expect(h.state().last_suspect_dispatch_unit).toBe('issue:101');
  });

  it('a slow unverified exit (>= the window) is never flagged suspect', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();

    h.advance(90 * 1000); // 90s: past SUSPECT_DISPATCH_WINDOW_MS (60s)
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();

    expect(h.journal.read().some((e) => e.event === 'suspect-dispatch')).toBe(false);
    expect(h.state().consecutive_suspect_dispatches).toBe(0);
  });

  it('repeated instant exits of the SAME unit riding its own ladder never pause', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();

    // mechanical → mid → strong → escalation-cap, every exit instant.
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();
    h.alive.delete(h.spawnCalls[1].pid);
    h.tick();
    h.alive.delete(h.spawnCalls[2].pid);
    h.tick();

    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('failed');
    expect(h.state().paused).toBe(false); // same unit throughout — no cross-unit correlation
    expect(h.state().consecutive_suspect_dispatches).toBe(1);
    expect(h.state().last_suspect_dispatch_unit).toBe('issue:101');
  });

  it('two instant unverified exits from DIFFERENT units pause new assignments and journal dispatch-unhealthy', () => {
    const h = harness({ maxSlots: 2 });
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mechanical' },
      { issue: 102, mode: 'full', tier: 'mechanical' },
      { issue: 103, mode: 'full', tier: 'mechanical' }, // queued, waits for a slot
    ]);
    h.tick();
    expect(h.spawnCalls).toHaveLength(2); // 101, 102 — 103 waits (maxSlots: 2)

    h.alive.delete(h.spawnCalls[0].pid); // issue:101 quick-exits
    h.tick();
    expect(h.state().paused).toBe(false); // one suspect isn't enough yet

    h.alive.delete(h.spawnCalls[1].pid); // issue:102 quick-exits — a DIFFERENT unit
    h.tick();

    expect(h.state().paused).toBe(true);
    expect(h.state().consecutive_suspect_dispatches).toBe(2);
    const unhealthyEvent = h.journal.read().find((e) => e.event === 'dispatch-unhealthy');
    expect(unhealthyEvent).toBeDefined();
    // both units are named — not just the one that tipped the count over.
    expect(unhealthyEvent?.detail).toContain('issue:101');
    expect(unhealthyEvent?.detail).toContain('issue:102');
    // 103 never dispatches while paused, even though a slot is free again.
    expect(h.state().entries.find((e) => e.issue === 103)?.status).not.toBe('dispatched');
    // the already-recovering units 101/102 are untouched by the pause.
    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mechanical');
    expect(h.state().entries.find((e) => e.issue === 102)?.tier).toBe('mechanical');
  });

  it('a verified completion resets the consecutive-suspect counter', () => {
    const h = harness({ maxSlots: 2 });
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mechanical' },
      { issue: 102, mode: 'full', tier: 'mechanical' },
    ]);
    h.tick();

    h.alive.delete(h.spawnCalls[0].pid); // issue:101 suspect-exits
    h.tick();
    expect(h.state().consecutive_suspect_dispatches).toBe(1);

    // issue:102 finishes for real (verified) before any second suspect exit.
    h.alive.delete(h.spawnCalls[1].pid);
    h.setMilestone(102, 'report', 'done');
    h.tick();

    expect(h.state().entries.find((e) => e.issue === 102)?.status).toBe('done');
    expect(h.state().consecutive_suspect_dispatches).toBe(0);
    expect(h.state().last_suspect_dispatch_unit).toBeNull();
    expect(h.state().paused).toBe(false);
  });

  it('already paused: a further suspect exit does not re-journal dispatch-unhealthy', () => {
    const h = harness({ maxSlots: 3 });
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mechanical' },
      { issue: 102, mode: 'full', tier: 'mechanical' },
      { issue: 103, mode: 'full', tier: 'mechanical' },
    ]);
    h.tick();
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();
    h.alive.delete(h.spawnCalls[1].pid);
    h.tick();
    expect(h.state().paused).toBe(true);
    const unhealthyCount = h.journal.read().filter((e) => e.event === 'dispatch-unhealthy').length;
    expect(unhealthyCount).toBe(1);

    h.alive.delete(h.spawnCalls[2].pid); // issue:103, a third distinct unit, also suspect
    h.tick();

    expect(h.state().paused).toBe(true); // still paused, unchanged
    const unhealthyCountAfter = h.journal
      .read()
      .filter((e) => e.event === 'dispatch-unhealthy').length;
    expect(unhealthyCountAfter).toBe(1); // not re-journaled — already paused
  });

  it('a verified park also resets the consecutive-suspect counter, same as a completion', () => {
    const h = harness({ maxSlots: 2 });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.alive.delete(h.spawnCalls[0].pid); // issue:101 suspect-exits
    h.tick();
    expect(h.state().consecutive_suspect_dispatches).toBe(1);

    parkUnit(h, 102, 77); // issue:102 dispatches and parks cleanly (a healthy dispatch)

    expect(h.state().consecutive_suspect_dispatches).toBe(0);
    expect(h.state().last_suspect_dispatch_unit).toBeNull();
  });

  it('report-agent dispatch is also paused — a report is a NEW assignment too', () => {
    const h = harness({ maxSlots: 3 });
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mechanical' },
      { issue: 102, mode: 'full', tier: 'mechanical' },
    ]);
    h.tick();
    h.alive.delete(h.spawnCalls[0].pid); // issue:101 suspect-exits
    h.tick();
    h.alive.delete(h.spawnCalls[1].pid); // issue:102 suspect-exits — pauses
    h.tick();
    expect(h.state().paused).toBe(true);

    // A third, unrelated unit ships and is ready for its report agent.
    h.enqueue([{ issue: 103, mode: 'full', tier: 'mid' }]);
    h.store.withLock((state) => ({
      state: {
        ...state,
        entries: state.entries.map((e) =>
          e.issue === 103
            ? { ...e, status: 'shipped' as const, pr: 55, cleanup: 'done' as const }
            : e
        ),
      },
      result: null,
    }));
    const spawnCountBefore = h.spawnCalls.length;
    const result = h.tick();

    expect(result.reportDispatched).toHaveLength(0);
    expect(h.spawnCalls).toHaveLength(spawnCountBefore); // no new agent spawned
    expect(result.reportWaiting).toBe(1);
    expect(h.state().slots.find((s) => s.unit === 'issue:103')).toBeUndefined();
  });
});

describe('confirmed dispatch failures (#629: a 429 spend/rate wall is not an unverified exit)', () => {
  it('a 429 result does not escalate the tier or consume a recovery, and journals dispatch-failure not verify-incomplete', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    writeApiErrorLog(spawn.logFile);
    h.alive.delete(spawn.pid); // exits instantly, exactly like the real incident

    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:101']); // still respawned...
    // ...but WITHOUT escalating: tier and recoveries both unchanged.
    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mechanical');
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.recoveries).toBe(0);

    const events = h.journal.read();
    expect(events.some((e) => e.event === 'dispatch-failure')).toBe(true);
    expect(events.some((e) => e.event === 'verify-incomplete')).toBe(false);
    expect(events.some((e) => e.event === 'suspect-dispatch')).toBe(false);
    const failureEvent = events.find((e) => e.event === 'dispatch-failure');
    expect(failureEvent?.detail).toContain('spend limit');
    expect(failureEvent?.api_error_status).toBe(429);
    expect(failureEvent?.terminal_reason).toBe('api_error');

    // Never touches the timing-based suspect-dispatch streak.
    expect(h.state().consecutive_suspect_dispatches).toBe(0);
    expect(h.state().consecutive_dispatch_api_errors).toBe(1);
  });

  it('three consecutive 429s from the SAME unit pause the project (AC6) and STOP respawning — unlike suspect-dispatch, no cross-unit correlation is required', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();

    writeApiErrorLog(h.spawnCalls[0].logFile);
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();
    expect(h.state().paused).toBe(false);
    expect(h.state().consecutive_dispatch_api_errors).toBe(1);
    expect(h.spawnCalls).toHaveLength(2); // held below false so far — respawned once already

    writeApiErrorLog(h.spawnCalls[1].logFile);
    h.alive.delete(h.spawnCalls[1].pid);
    h.tick();
    expect(h.state().paused).toBe(true); // threshold (2) reached — the SAME unit both times
    expect(h.state().consecutive_dispatch_api_errors).toBe(2);
    expect(h.journal.read().some((e) => e.event === 'dispatch-unhealthy')).toBe(true);

    // #629: the pause must actually STOP the respawn loop, not just report it —
    // the exact incident (nine respawns against a spend wall) reproduced one
    // rail over if this doesn't hold. The slot parks in `recovering`;
    // `spawnCalls` never grows a third entry no matter how many more ticks run.
    const spawnCountAtPause = h.spawnCalls.length;
    h.tick();
    h.tick();
    expect(h.spawnCalls).toHaveLength(spawnCountAtPause);
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.status).toBe('recovering');
    // Never rode the per-unit escalation ladder — same tier throughout, and
    // never failed the issue (ESCALATION_CAP is 2 for `mechanical`, which a
    // normal unverified exit would have hit).
    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mechanical');
    expect(h.state().entries.find((e) => e.issue === 101)?.status).not.toBe('failed');

    // `sched resume` is the unwedge path: the held unit respawns on the very
    // next tick once the pause clears (via `reconcileRecovering`'s own
    // `spawnUnit` call, not `enterRecovery` — the unit was already parked in
    // `recovering`, so this is a plain respawn, not a fresh redispatch).
    h.store.withLock((state) => ({ state: setPaused(state, false), result: null }));
    const resumed = h.tick();
    expect(resumed.spawned).toEqual(['issue:101']);
    expect(h.spawnCalls).toHaveLength(spawnCountAtPause + 1);
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.status).toBe('running');
  });

  it('a healthy dispatch after a 429 resets the confirmed-failure streak', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();

    writeApiErrorLog(h.spawnCalls[0].logFile);
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();
    expect(h.state().consecutive_dispatch_api_errors).toBe(1);

    h.alive.delete(h.spawnCalls[1].pid); // exits with a genuine verified completion
    h.setMilestone(101, 'report', 'done');
    h.tick();

    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
    expect(h.state().consecutive_dispatch_api_errors).toBe(0);
    expect(h.state().dispatch_pause_reset_at).toBeNull();
  });

  it('`modelUsage: {}` + `is_error` alone, with no api_error_status/terminal_reason, does NOT classify as a dispatch failure (AC5)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    writeApiErrorLog(spawn.logFile, {
      api_error_status: undefined,
      terminal_reason: undefined,
    });
    h.alive.delete(spawn.pid);
    h.tick();

    // Falls through to the ordinary unverified-exit path instead.
    expect(h.journal.read().some((e) => e.event === 'dispatch-failure')).toBe(false);
    expect(h.journal.read().some((e) => e.event === 'verify-incomplete')).toBe(true);
    expect(h.state().consecutive_dispatch_api_errors).toBe(0);
  });

  it('a genuine unverified exit (agent ran, non-empty modelUsage, no api error) still rides the escalation ladder exactly as today (AC1 negative case)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    writeToolUseLog(spawn.logFile);
    h.alive.delete(spawn.pid);
    h.tick();

    expect(h.state().entries.find((e) => e.issue === 101)?.tier).toBe('mid'); // escalated
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.recoveries).toBe(1);
    expect(h.journal.read().some((e) => e.event === 'verify-incomplete')).toBe(true);
    expect(h.journal.read().some((e) => e.event === 'dispatch-failure')).toBe(false);
    expect(h.state().consecutive_dispatch_api_errors).toBe(0);
  });

  it('a no-usage, no-progress exit redispatches at the same tier without consuming recovery', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();

    fs.mkdirSync(path.dirname(h.spawnCalls[0].logFile), { recursive: true });
    fs.writeFileSync(h.spawnCalls[0].logFile, 'scheduler preamble\nagent startup output\n');
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();

    expect(h.state().entries.find((entry) => entry.issue === 101)?.tier).toBe('mechanical');
    expect(h.state().slots.find((slot) => slot.unit === 'issue:101')?.recoveries).toBe(0);
    expect(h.spawnCalls).toHaveLength(2);
  });

  it('holds an escalated recovery while paused and spawns it only after resume', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    writeToolUseLog(h.spawnCalls[0].logFile);
    h.store.withLock((state) => ({ state: setPaused(state, true), result: null }));
    h.alive.delete(h.spawnCalls[0].pid);

    h.tick();

    expect(h.state().entries.find((entry) => entry.issue === 101)?.tier).toBe('mid');
    expect(h.state().slots.find((slot) => slot.unit === 'issue:101')?.status).toBe('recovering');
    expect(h.spawnCalls).toHaveLength(1);

    h.store.withLock((state) => ({ state: setPaused(state, false), result: null }));
    h.tick();
    expect(h.spawnCalls).toHaveLength(2);
  });

  it('records the reset time when the provider supplies one (AC4)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    writeApiErrorLog(spawn.logFile, { reset_at: '2026-09-06T20:40:00Z' });
    h.alive.delete(spawn.pid);
    h.tick();

    expect(h.state().dispatch_pause_reset_at).toBe('2026-09-06T20:40:00Z');
    const failureEvent = h.journal.read().find((e) => e.event === 'dispatch-failure');
    expect(failureEvent?.reset_at).toBe('2026-09-06T20:40:00Z');
  });

  it('`sched resume` clears the confirmed-failure streak, mirroring the suspect-dispatch reset (#505)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    writeApiErrorLog(h.spawnCalls[0].logFile);
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();
    writeApiErrorLog(h.spawnCalls[1].logFile);
    h.alive.delete(h.spawnCalls[1].pid);
    h.tick();
    expect(h.state().paused).toBe(true);

    h.store.withLock((state) => ({ state: setPaused(state, false), result: null }));

    expect(h.state().paused).toBe(false);
    expect(h.state().consecutive_dispatch_api_errors).toBe(0);
    expect(h.state().dispatch_pause_reset_at).toBeNull();
  });
});

describe('spawn failures (supportability)', () => {
  it('a throwing spawn fails the unit visibly instead of aborting the whole tick', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mid' },
      { issue: 102, mode: 'full', tier: 'mid' },
    ]);

    // The FIRST spawn throws (bad dispatch command); the second unit still dispatches.
    let calls = 0;
    const realSpawn = h.deps.spawnDeps.spawn;
    const throwingSpawn = (cmd: string[], prompt: string, logFile: string): number => {
      calls++;
      if (calls === 1) throw new Error("failed to spawn 'claude' — is it on PATH?");
      return realSpawn(cmd, prompt, logFile);
    };
    h.deps.spawnDeps = { ...h.deps.spawnDeps, spawn: throwingSpawn };

    const result = h.tick();

    expect(result.failed).toEqual(['issue:101']);
    expect(result.spawned).toEqual(['issue:102']);
    const state = h.state();
    expect(state.entries.find((e) => e.issue === 101)?.status).toBe('failed');
    expect(state.entries.find((e) => e.issue === 101)?.reason).toMatch(/spawn-error/);
    expect(state.entries.find((e) => e.issue === 102)?.status).toBe('dispatched');
    expect(h.journal.read().some((e) => e.event === 'unit-failed')).toBe(true);
    expect(h.hasSlotReleased(101, 'unit-failed')).toBe(true);
  });
});

describe('status surface (AC6)', () => {
  it('sched status renders live phase per running unit', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    h.setMilestone(101, 'review', 'done');
    h.tick();

    const report = buildStatusReport(h.state(), h.config, 'proj');
    const slot = report.slots.find((s) => s.unit === 'issue:101');
    expect(slot?.status).toBe('running');
    expect(slot?.phase).toBe('review');
    expect(slot?.pid).toBe(h.spawnCalls[0].pid);
    expect(slot?.last_progress_at).not.toBeNull();
  });
});

describe('tier progression across the ladder', () => {
  it('models are mechanical→mid→strong across successive redispatches', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();

    // The model follows `--model`, not the last argv element — #591 appends
    // `--disallowedTools Monitor` after it by default.
    const modelOf = (cmd: string[]): string => cmd[cmd.indexOf('--model') + 1];
    const models: string[] = [modelOf(h.spawnCalls[0].cmd)];
    for (let i = 0; i < 2; i++) {
      writeToolUseLog(h.spawnCalls[h.spawnCalls.length - 1].logFile);
      h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid); // agent exits, nothing done
      h.tick();
      models.push(modelOf(h.spawnCalls[h.spawnCalls.length - 1].cmd));
    }
    expect(models).toEqual(['haiku', 'sonnet', 'opus']);

    // third unverified exit hits the cap
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
  });
});

// --- #468: PR watching + script-based tail work ---

/** Drive one unit to parked: enqueue → dispatch → agent parks PR #pr → exits. */
function parkUnit(h: ReturnType<typeof harness>, issue: number, pr: number): void {
  h.enqueue([{ issue, mode: 'full', tier: 'mid' }]);
  h.tick(); // dispatch
  h.setMilestone(issue, 'setup', 'done', undefined, {
    branch: `feature/${issue}-x`,
    worktree: `/tmp/wt-${issue}`,
    pool_claimed: 'false',
  });
  h.milestones.set(issue, parkMilestone(pr));
  h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid); // agent exits after parking
  const result = h.tick();
  expect(result.parked).toEqual([`issue:${issue}`]);
  const entry = h.state().entries.find((e) => e.issue === issue);
  expect(entry?.status).toBe('parked');
  expect(entry?.pr).toBe(pr);
}

/** A teardown script that removes `worktree` from git's listing on `git worktree remove`. */
function removingTeardown(worktree: string): (file: string, args: string[]) => string | null {
  let removed = false;
  return (file, args) => {
    if (file === 'git' && args[0] === 'worktree' && args[1] === 'list') {
      return removed
        ? 'worktree /repo/main\nHEAD abc\n'
        : `worktree /repo/main\nworktree ${worktree}\n`;
    }
    if (file === 'git' && args[1] === 'remove') {
      removed = true;
      return '';
    }
    return null;
  };
}

describe('#468 AC1/AC5: parking and the PR watcher', () => {
  it('an agent exiting on an awaiting-merge milestone parks the unit and frees its slot', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    // AC5: a waiting unit consumes zero slots
    const state = h.state();
    expect(state.slots.filter((s) => s.unit === 'issue:101')).toHaveLength(0);
    expect(state.slots.every((s) => s.status === 'idle')).toBe(true);
    // the park is journaled
    expect(h.events().some((e) => e.event === 'pr-parked' && e.issue === 101)).toBe(true);
    // #525: parking under detached ship also journals slot-released.
    expect(h.hasSlotReleased(101, 'parked')).toBe(true);
  });

  it('a parked PR never unblocks dependents; MERGE does (AC4)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mid' },
      { issue: 102, mode: 'full', tier: 'mid', deps: [101] },
    ]);
    h.tick(); // 101 dispatched (102 dep-blocked)
    expect(h.spawnCalls).toHaveLength(1);

    // 101 parks
    h.milestones.set(101, parkMilestone(55));
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');

    // while parked: 102 still blocked (parking is not merging)
    h.setPr(55, { state: 'OPEN' });
    h.advance(200_000);
    h.tick();
    expect(h.spawnCalls).toHaveLength(1); // 102 never dispatched
    expect(h.state().entries.find((e) => e.issue === 102)?.status).toBe('queued');

    // the PR merges and the issue closes → 102 becomes runnable
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
    const result = h.tick();
    expect(result.mergeAccepted).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('shipped');
    // 102 dispatched in the same tick (or the report agent holds the slot first)
    const later = h.spawnCalls.map((c) => c.prompt).join('\n');
    expect(later).toContain('#102');
  });

  it('merge acceptance requires the issue to be closed too (AC1)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);

    // PR merged, issue still open → NOT accepted, and the wait is journaled
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.advance(200_000);
    let result = h.tick();
    expect(result.mergeAccepted).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');
    expect(h.events().some((e) => e.event === 'pr-watch-waiting' && e.issue === 101)).toBe(true);

    // issue closes → accepted
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
    result = h.tick();
    expect(result.mergeAccepted).toEqual(['issue:101']);
  });

  it('a report that cannot get a slot waits visibly and consumes zero slots', () => {
    const h = harness({ maxSlots: 1 });
    REGISTRIES.push(h.dir);
    // 101 parks first (its park frees the only slot)…
    parkUnit(h, 101, 55);
    // …and a long full-cycle unit takes it over before the merge lands
    h.enqueue([{ issue: 201, mode: 'full', tier: 'mid' }]);
    h.tick(); // dispatch 201

    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);

    const result = h.tick();
    expect(result.mergeAccepted).toEqual(['issue:101']);
    expect(result.teardownDone).toEqual(['issue:101']);
    expect(result.reportDispatched).toEqual([]); // no free slot
    expect(result.reportWaiting).toBe(1); // visible, not silent
    // the merged unit holds NO slot while waiting (AC5)
    expect(h.state().slots.filter((s) => s.unit === 'issue:101')).toHaveLength(0);
  });

  it('the poll cadence is honored: no PR poll before pr_poll_interval_ms elapses', () => {
    const h = harness({ prPollIntervalMs: 150_000 });
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN' });

    // first poll happens (last_pr_poll_at was null)
    const first = h.tick();
    expect(first.parked).toEqual([]);
    expect(h.state().last_pr_poll_at).toBe(h.clock().toISOString());
    const polledAt = h.state().last_pr_poll_at;

    // before the interval elapses, a MERGED PR is not even looked at
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.advance(60_000);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');
    expect(h.state().last_pr_poll_at).toBe(polledAt);

    // after the interval, the merge is seen
    h.advance(120_000);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    const result = h.tick();
    expect(result.mergeAccepted).toEqual(['issue:101']);
  });

  it('an unreachable PR poll pauses the watcher (decision 2, option A)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.prUnreachable.add(55);
    h.advance(200_000);
    const result = h.tick();
    expect(result.mergeAccepted).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');
    expect(h.events().some((e) => e.event === 'ground-truth-unreachable' && e.issue === 101)).toBe(
      true
    );
  });
});

describe('#468 AC2: teardown + report dispatch on merge', () => {
  /** Park 101 (PR 55), then merge + close + provide setup info. */
  function mergedUnit(h: ReturnType<typeof harness>): void {
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
  }

  it('merged → teardown script runs (verified) → cheap-tier report agent dispatched', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    mergedUnit(h);

    const result = h.tick();
    expect(result.mergeAccepted).toEqual(['issue:101']);

    const state = h.state();
    const entry = state.entries.find((e) => e.issue === 101);
    expect(entry?.status).toBe('shipped');
    expect(entry?.cleanup).toBe('done'); // verified before claimed

    // teardown ran as a script: git worktree remove --force
    const removeCall = h.teardownCalls.find((c) => c.file === 'git' && c.args[1] === 'remove');
    expect(removeCall?.args).toContain('--force');
    expect(removeCall?.args).toContain(h.wt('wt-101'));
    expect(removeCall?.cwd).toBe(h.dir); // repoDir

    // teardown-done journaled
    expect(h.events().some((e) => e.event === 'teardown-done' && e.issue === 101)).toBe(true);

    // a report agent was dispatched on a slot in the SAME tick
    expect(result.reportDispatched).toEqual(['issue:101']);
    const reportSpawn = h.spawnCalls[h.spawnCalls.length - 1];
    expect(reportSpawn.cmd.join(' ')).toMatch(/haiku/); // cheap tier (mechanical)
    expect(reportSpawn.prompt).toContain('report');
    expect(reportSpawn.prompt).toContain('#101');
    expect(reportSpawn.prompt).toContain('#55');
    expect(reportSpawn.prompt).toContain('done');
    const slot = state.slots.find((s) => s.unit === 'issue:101');
    expect(slot?.status).toBe('running');
    expect(slot?.phase).toBe('report');
  });

  it('#527 AC4: report/mechanical tier can point at a cheaper CLI+model independently of mid/strong', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.config.dispatch = {
      tiers: {
        mechanical: { command: ['fake-haiku-cli', '--model', '{model}'], model: 'fake-cheap' },
      },
    };
    mergedUnit(h);

    const result = h.tick();
    expect(result.reportDispatched).toEqual(['issue:101']);

    const reportSpawn = h.spawnCalls[h.spawnCalls.length - 1];
    expect(reportSpawn.cmd).toEqual(['fake-haiku-cli', '--model', 'fake-cheap']);
    // AC3: the spawned event records the model the report agent used.
    const spawnedEvent = h.events().find((e) => e.event === 'spawned' && e.pid === reportSpawn.pid);
    expect(spawnedEvent?.model).toBe('fake-cheap');
  });

  it('pool-claimed worktrees return to the pool (verified via the pool self-check)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: '/pool/wt-101', poolClaimed: true, branch: 'f/101' });
    h.advance(200_000);
    h.setTeardownScript((file, args) => {
      if (file === 'npx' && args[2] === 'status') {
        return JSON.stringify({ worktrees: [] });
      }
      if (file === 'npx' && args[2] === 'return') {
        return JSON.stringify({
          id: 'wt-9',
          path: '/pool/wt-9',
          verification: {
            entry_status: 'warm',
            directory_clean: true,
            checked_out_branch: 'pool/spare-9',
            expected_branch: 'pool/spare-9',
          },
        });
      }
      return null;
    });

    const result = h.tick();
    expect(result.mergeAccepted).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.cleanup).toBe('done');
    const returnCall = h.teardownCalls.find((c) => c.file === 'npx' && c.args[2] === 'return');
    expect(returnCall?.args).toContain('--path');
    expect(returnCall?.args).toContain('/pool/wt-101');
  });

  it('a failed teardown records cleanup=failed-<step> and the report still dispatches', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.advance(200_000);
    // the remove keeps failing AND the worktree stays listed → failed step
    h.setTeardownScript((file, args) => {
      if (file === 'git' && args[1] === 'list')
        return `worktree /repo/main\nworktree ${h.wt('wt-101')}\n`;
      if (file === 'git' && args[1] === 'remove') return '';
      return null;
    });

    const result = h.tick();
    expect(result.reportDispatched).toEqual(['issue:101']); // report regardless
    const entry = h.state().entries.find((e) => e.issue === 101);
    expect(entry?.status).toBe('shipped');
    expect(entry?.cleanup).toBe('failed-worktree-remove');
    expect(h.events().some((e) => e.event === 'teardown-failed' && e.issue === 101)).toBe(true);
    // the failure is surfaced to the report agent
    const reportSpawn = h.spawnCalls[h.spawnCalls.length - 1];
    expect(reportSpawn.prompt).toContain('failed-worktree-remove');
  });

  it('missing setup info records failed-missing-setup-info; unreachable defers to the next tick', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.advance(200_000);

    // verifiably no setup milestone → failed step, report dispatched
    h.setupInfos.set(101, null);
    let result = h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.cleanup).toBe(
      'failed-missing-setup-info'
    );
    expect(result.reportDispatched).toEqual(['issue:101']);

    // unreachable → teardown deferred (cleanup stays null), retried later
    parkUnit(h, 202, 66);
    h.setPr(66, { state: 'MERGED', mergedAt: '2026-08-29T12:40:00Z' });
    h.closedIssues.add(202);
    h.advance(200_000);
    h.setupUnreachable.add(202);
    result = h.tick();
    const entry202 = h.state().entries.find((e) => e.issue === 202);
    expect(entry202?.status).toBe('shipped');
    expect(entry202?.cleanup).toBeNull(); // deferred, not failed
    expect(result.reportDispatched).toEqual([]); // no report before teardown is attempted
    expect(h.events().some((e) => e.event === 'ground-truth-unreachable' && e.issue === 202)).toBe(
      true
    );
  });

  it('the report agent completes the unit: report-done milestone → shipped → done', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    mergedUnit(h);
    h.tick(); // merge accepted + teardown + report dispatched

    // the report agent posts its final milestone and exits
    h.milestones.set(101, {
      phase: 'report',
      status: 'done',
      run: 'r-101-x',
      at: h.clock().toISOString(),
      keys: {},
    });
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    const result = h.tick();
    expect(result.completed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true);
  });

  it('a dead report agent is redispatched up the report ladder, then fails WITHOUT blocking dependents', () => {
    const h = harness({ stallTimeoutMs: 1000 });
    REGISTRIES.push(h.dir);
    mergedUnit(h);
    h.tick(); // report agent #1 (mechanical/haiku)

    // report agent dies without posting anything — redispatched at mid
    writeToolUseLog(h.spawnCalls[h.spawnCalls.length - 1].logFile);
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    let result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    expect(h.spawnCalls[h.spawnCalls.length - 1].cmd.join(' ')).toMatch(/sonnet/);

    // dies again → strong
    writeToolUseLog(h.spawnCalls[h.spawnCalls.length - 1].logFile);
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    result = h.tick();
    expect(result.redispatched).toEqual(['issue:101']);
    expect(h.spawnCalls[h.spawnCalls.length - 1].cmd.join(' ')).toMatch(/opus/);

    // dies a third time → cap → the REPORT failed but the unit is MERGED:
    // entry completes (done, reason recorded), dependents stay released
    h.enqueue([{ issue: 102, mode: 'full', tier: 'mid', deps: [101] }]);
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(result.blocked).toEqual([]); // merged — dependents stay released
    expect(h.events().some((e) => e.event === 'report-failed' && e.issue === 101)).toBe(true);
    const entry101 = h.state().entries.find((e) => e.issue === 101);
    expect(entry101?.status).toBe('done'); // work is merged — the unit completes
    expect(entry101?.reason).toBe('report-escalation-cap');
    // 102 was never blocked by the report failure — it dispatches against the merged dep
    expect(h.state().entries.find((e) => e.issue === 102)?.status).toBe('dispatched');
    // #596 AC7: a report agent has no branch of its own and its unit's PR is
    // already merged — the open-PR rescue must never fire here, or
    // `report-escalation-cap` stops meaning what it says.
    expect(h.openPrLookups).toHaveLength(0);
    const reportFailed = h.events().find((e) => e.event === 'unit-failed' && e.issue === 101);
    expect(reportFailed?.pr_check).toBeUndefined(); // the check does not apply
  });

  it('a running report agent is never killed by the already-closed issue (report completion is milestone-only)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    mergedUnit(h);
    h.tick(); // report dispatched; issue 101 is closed (merged) the whole time

    // the report agent is alive and mid-work; the issue being closed must NOT
    // external-advance it (its completion is the report milestone only)
    const result = h.tick();
    expect(result.externalAdvances).toEqual([]);
    const slot = h.state().slots.find((s) => s.unit === 'issue:101');
    expect(slot?.status).toBe('running');
    expect(h.killedPids).toHaveLength(0);
  });

  it('#500: an exit after phase-updated corrupts slot.phase still requires the report milestone (role survives the resync)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    mergedUnit(h); // leaves issue 101's latest milestone at ship/awaiting-merge (the park milestone)
    h.tick(); // report agent A dispatched — slot.phase = slot.role = 'report'

    // No report milestone is ever posted. A reconcile tick while agent A is
    // still alive resyncs slot.phase to the issue's latest (still
    // ship/awaiting-merge) milestone — the `phase-updated` corruption from
    // the bug report's events.jsonl (`phase-updated issue:3891 phase=ship`).
    h.tick();
    expect(h.events().some((e) => e.event === 'phase-updated' && e.issue === 101)).toBe(true);
    const corrupted = h.state().slots.find((s) => s.unit === 'issue:101');
    expect(corrupted?.phase).toBe('ship'); // phase drifted off 'report'...
    expect(corrupted?.role).toBe('report'); // ...but role did not

    // Agent A now exits WITHOUT ever posting a report milestone (crash,
    // #497-style exit-while-waiting) — exactly `exit-detected (agent B exits
    // "waiting for the deploy run") → verify-complete` from the bug report.
    // Completion must still require the report milestone, not silently fall
    // back to the issue's already-closed status.
    writeToolUseLog(h.spawnCalls[h.spawnCalls.length - 1].logFile);
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    const result = h.tick();
    expect(result.completed).toEqual([]);
    expect(result.externalAdvances).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('shipped'); // not done
    // unverified exit → redispatched up the report ladder, not silently completed
    expect(result.redispatched).toEqual(['issue:101']);

    // AC3: the redispatch itself exercises the other two role-vs-phase call
    // sites (`enterRecovery`'s report ladder, `spawnUnit`'s respawn check) —
    // both must still recognize this as a report agent despite the phase
    // corruption. A cycle-path misfire would spawn a full-cycle `gate` agent
    // with a completely different prompt/tier-selection instead.
    const respawn = h.spawnCalls[h.spawnCalls.length - 1];
    expect(respawn.prompt).toContain('report');
    expect(respawn.cmd.join(' ')).toMatch(/sonnet/); // report ladder: mechanical → mid, not the cycle ladder
    const redispatchedSlot = h.state().slots.find((s) => s.unit === 'issue:101');
    expect(redispatchedSlot?.phase).toBe('report'); // respawn re-sets phase to 'report'
    expect(redispatchedSlot?.role).toBe('report');

    // The real report milestone still completes it normally.
    h.milestones.set(101, {
      phase: 'report',
      status: 'done',
      run: 'r-101-x',
      at: h.clock().toISOString(),
      keys: {},
    });
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    const final = h.tick();
    expect(final.completed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
  });
});

describe('#468 AC3: watcher failure paths', () => {
  it('CONFLICTING → failed with reason + transitive dependents blocked', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mid' },
      { issue: 102, mode: 'full', tier: 'mid', deps: [101] },
      { issue: 103, mode: 'full', tier: 'mid', deps: [102] }, // transitive
    ]);
    h.tick(); // 101 dispatched
    h.milestones.set(101, parkMilestone(55));
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick(); // parked

    h.setPr(55, { state: 'OPEN', mergeable: 'CONFLICTING' });
    h.advance(200_000);
    const result = h.tick();

    expect(result.failed).toEqual(['issue:101']);
    expect(result.blocked).toEqual([102, 103]); // transitive
    const state = h.state();
    expect(state.entries.find((e) => e.issue === 101)?.reason).toBe('pr-conflicting');
    expect(state.entries.find((e) => e.issue === 102)?.status).toBe('blocked');
    expect(state.entries.find((e) => e.issue === 103)?.status).toBe('blocked');
    expect(h.events().some((e) => e.event === 'pr-watch-failed' && e.issue === 101)).toBe(true);
  });

  it('closed-unmerged → failed with reason', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'CLOSED' });
    h.advance(200_000);
    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe('pr-closed-unmerged');
  });

  it('auto-merge-blocked label → failed with reason', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN', blocked: true });
    h.advance(200_000);
    const result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe('auto-merge-blocked');
  });

  describe('#887: a PR parked where nothing can merge it', () => {
    // ai-dossier's own shape: native auto-merge ALLOWED on the repo, no watcher — and #878 parked forever.
    const NO_WATCHER: MergeMechanism = {
      nativeAutoMerge: true,
      watcherWorkflow: false,
      allowedMethods: ['squash'],
    };
    const GRACE = 11 * 60 * 1000;

    const parkedPolls = (h: ReturnType<typeof harness>, polls: number) => {
      let last = h.tick();
      for (let i = 1; i < polls; i++) {
        h.advance(GRACE);
        last = h.tick();
      }
      return last;
    };

    it('native auto-merge allowed but never requested: fails no-merge-mechanism only after it PERSISTS (never parked forever)', () => {
      const h = harness();
      parkUnit(h, 101, 55);
      h.setMergeMechanism(NO_WATCHER);
      h.setPr(55, { state: 'OPEN', autoMergeRequested: false });
      h.advance(200_000);
      // first sighting only arms the marker
      expect(h.tick().failed).toEqual([]);
      expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');
      // a second poll inside the grace window still holds
      h.advance(200_000);
      expect(h.tick().failed).toEqual([]);
      h.advance(GRACE);
      const result = h.tick();
      expect(result.failed).toEqual(['issue:101']);
      expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe('no-merge-mechanism');
    });

    it.each([
      ['a watcher workflow exists', { ...NO_WATCHER, watcherWorkflow: true }, false],
      [
        'watcher detection unknown (Mergify, remote workflow, unreadable)',
        { ...NO_WATCHER, watcherWorkflow: null },
        false,
      ],
      ['detection unavailable', undefined, false],
      ['GitHub holds an auto-merge request', NO_WATCHER, true],
    ] as const)('%s → keeps watching indefinitely (unchanged park path)', (_name, mechanism, requested) => {
      const h = harness();
      parkUnit(h, 101, 55);
      h.setMergeMechanism(mechanism);
      h.setPr(55, { state: 'OPEN', autoMergeRequested: requested });
      h.advance(200_000);
      const result = parkedPolls(h, 3);
      expect(result.failed).toEqual([]);
      expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');
    });

    it('the streak resets when a request appears (a request that lands late is honoured)', () => {
      const h = harness();
      parkUnit(h, 101, 55);
      h.setMergeMechanism(NO_WATCHER);
      h.setPr(55, { state: 'OPEN', autoMergeRequested: false });
      h.advance(200_000);
      h.tick(); // armed
      h.setPr(55, { state: 'OPEN', autoMergeRequested: true });
      h.advance(GRACE);
      expect(h.tick().failed).toEqual([]);
      expect(
        h.state().entries.find((e) => e.issue === 101)?.no_merge_mechanism_since ?? null
      ).toBeNull();
      h.setPr(55, { state: 'OPEN', autoMergeRequested: false });
      h.advance(GRACE);
      expect(h.tick().failed).toEqual([]); // re-armed, not failed off the old onset
    });

    it('a payload with no autoMergeRequest field never trips the backstop', () => {
      const h = harness();
      parkUnit(h, 101, 55);
      h.setMergeMechanism(NO_WATCHER);
      h.setPr(55, { state: 'OPEN' });
      h.advance(200_000);
      expect(parkedPolls(h, 3).failed).toEqual([]);
    });

    it('the dispatched prompt carries the detected facts: attached when none, detached when confirmed', () => {
      const none = harness();
      none.setMergeMechanism({
        nativeAutoMerge: false,
        watcherWorkflow: false,
        allowedMethods: [],
      });
      none.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
      none.tick();
      expect(none.spawnCalls[0].prompt).toContain('ship_mode=attached');
      expect(none.spawnCalls[0].prompt).not.toContain('{ship_clause}');

      const native = harness();
      native.setMergeMechanism(NO_WATCHER);
      native.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
      native.tick();
      expect(native.spawnCalls[0].prompt).toContain('ship_mode=detached');
      expect(native.spawnCalls[0].prompt).toContain('autoMergeRequest');
    });

    it('the mechanism is read once per tick, before the state lock', () => {
      const h = harness();
      let reads = 0;
      let underLock = false;
      h.setMergeMechanism(NO_WATCHER);
      h.onMechanismRead(() => {
        reads++;
        if (h.lockHeld()) underLock = true;
      });
      h.enqueue([
        { issue: 101, mode: 'full', tier: 'mid' },
        { issue: 102, mode: 'full', tier: 'mid' },
      ]);
      h.tick();
      expect(reads).toBe(1);
      expect(underLock).toBe(false);
    });

    it('an exit on an ATTACHED ship awaiting-merge is NOT parked — it is an unverified exit (redispatch)', () => {
      const h = harness();
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
      h.tick();
      h.milestones.set(101, {
        phase: 'ship',
        status: 'awaiting-merge',
        run: 'r-101-ab12',
        at: h.clock().toISOString(),
        keys: { pr: '55', ship_mode: 'attached' },
      });
      h.alive.delete(h.spawnCalls[0].pid);
      h.tick();
      expect(h.state().entries.find((e) => e.issue === 101)?.status).not.toBe('parked');
    });
  });

  it('OPEN and mergeable keeps watching (no failure, no slots)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN' });
    h.advance(200_000);
    const result = h.tick();
    expect(result.failed).toEqual([]);
    expect(result.mergeAccepted).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true);
  });
});

describe('#501: stale auto-merge-blocked failures reconcile after a later merge', () => {
  it('a failed auto-merge-blocked unit reconciles to shipped once the PR merges and the issue closes', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN', blocked: true });
    h.advance(200_000);
    let result = h.tick();
    expect(result.failed).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('failed');

    // Operator re-queues the PR and it merges. No `parked` entries exist any
    // more at this point — this also proves the pollParkedPrs poll-skip
    // guard fix, since the poll must still run for a stale-failed-only tick.
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T13:00:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
    result = h.tick();

    expect(result.staleReconciled).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('shipped');
    const ev = h.events().find((e) => e.event === 'stale-failure-reconciled' && e.issue === 101);
    expect(ev).toMatchObject({
      issue: 101,
      pr: 55,
      mergedAt: '2026-08-29T13:00:00Z',
      reason: 'auto-merge-blocked',
    });
    expect(String(ev?.detail)).toContain('MERGED');
  });

  it('does not reconcile while the PR merged but the issue is still open, and journals pr-watch-waiting', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN', blocked: true });
    h.advance(200_000);
    h.tick();

    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T13:00:00Z' });
    h.advance(200_000);
    const result = h.tick();

    expect(result.staleReconciled).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('failed');
    expect(h.events().some((e) => e.event === 'pr-watch-waiting' && e.issue === 101)).toBe(true);
  });

  it('#686: reconciles a failed entry for ANY stale verdict once its PR merges — the reason gate is gone (ground truth beats the ledger)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN', mergeable: 'CONFLICTING' });
    h.advance(200_000);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.reason).toBe('pr-conflicting');

    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T13:00:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
    const result = h.tick();

    expect(result.staleReconciled).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('shipped');
    // The journal names the verdict that WAS stale — not a constant.
    const ev = h.events().find((e) => e.event === 'stale-failure-reconciled' && e.issue === 101);
    expect(ev).toMatchObject({ issue: 101, pr: 55, reason: 'pr-conflicting' });
  });

  it('an unreachable PR poll on a stale-failed entry journals ground-truth-unreachable, not silence', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN', blocked: true });
    h.advance(200_000);
    h.tick(); // 101 fails, auto-merge-blocked

    h.prUnreachable.add(55);
    h.advance(200_000);
    const result = h.tick();

    expect(result.staleReconciled).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('failed');
    expect(h.events().some((e) => e.event === 'ground-truth-unreachable' && e.issue === 101)).toBe(
      true
    );
  });

  it('stops watching (and re-polling) a stale-failed entry once the reconcile window elapses', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN', blocked: true });
    h.advance(200_000);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('failed');

    // 8 days later the PR merges, but the (7-day) reconcile window has elapsed —
    // the entry is no longer watchable at all, so the poll itself never runs.
    h.advance(8 * 24 * 60 * 60 * 1000);
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-09-06T13:00:00Z' });
    h.closedIssues.add(101);
    const result = h.tick();

    expect(result.staleReconciled).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('failed');
  });

  it('a PR that is MERGED but still carries a stale auto-merge-blocked label is accepted, never failed', () => {
    // Regression: reconcileParked used to check `blocked` before `MERGED`, so
    // a PR merged while the label was still attached would fail the unit and
    // block its dependents in the same tick reconcileStaleFailedParks would
    // have immediately un-failed it — a noisy, dependent-wedging round trip.
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mid' },
      { issue: 102, mode: 'full', tier: 'mid', deps: [101] },
    ]);
    h.tick();
    h.milestones.set(101, parkMilestone(55));
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick(); // 101 parked

    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T13:00:00Z', blocked: true });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
    const result = h.tick();

    expect(result.mergeAccepted).toEqual(['issue:101']);
    expect(result.failed).toEqual([]);
    expect(result.blocked).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('shipped');
    expect(h.state().entries.find((e) => e.issue === 102)?.status).not.toBe('blocked');
  });

  it('reconciling a stale failure also unblocks its transitively-dependent entries', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([
      { issue: 101, mode: 'full', tier: 'mid' },
      { issue: 102, mode: 'full', tier: 'mid', deps: [101] },
      { issue: 103, mode: 'full', tier: 'mid', deps: [102] }, // transitive
    ]);
    h.tick(); // 101 dispatched
    h.milestones.set(101, parkMilestone(55));
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick(); // 101 parked

    h.setPr(55, { state: 'OPEN', blocked: true });
    h.advance(200_000);
    let result = h.tick(); // 101 fails, 102+103 blocked transitively
    expect(result.failed).toEqual(['issue:101']);
    expect(result.blocked.slice().sort()).toEqual([102, 103]);
    expect(h.state().entries.find((e) => e.issue === 102)?.status).toBe('blocked');
    expect(h.state().entries.find((e) => e.issue === 103)?.status).toBe('blocked');

    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T13:00:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
    result = h.tick();

    expect(result.staleReconciled).toEqual(['issue:101']);
    expect(result.dependentsUnblocked.slice().sort()).toEqual(['issue:102', 'issue:103']);
    // 102's only dep (101) is now shipped, so it's runnable and dispatches in
    // this same tick; 103 still depends on 102 (not yet satisfied) and stays queued.
    expect(h.state().entries.find((e) => e.issue === 102)?.status).toBe('dispatched');
    expect(h.state().entries.find((e) => e.issue === 103)?.status).toBe('queued');
  });
});

describe('#468 AC6: restart mid-watch', () => {
  it('a fresh engine instance resumes the watch from state.json alone', () => {
    const first = harness();
    REGISTRIES.push(first.dir);
    parkUnit(first, 101, 55);
    // engine "dies" — a brand-new instance (new store/journal/fakes) takes over
    const h = harness({}, first.dir);
    REGISTRIES.push(h.dir);

    // state survived: parked, pr recorded, zero live slots
    const loaded = h.state();
    expect(loaded.entries.find((e) => e.issue === 101)?.status).toBe('parked');
    expect(loaded.entries.find((e) => e.issue === 101)?.pr).toBe(55);

    // the new instance watches from the persisted state — merge accepted on its tick
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(200_000);
    const result = h.tick();
    expect(result.mergeAccepted).toEqual(['issue:101']);
    expect(h.state().entries.find((e) => e.issue === 101)?.cleanup).toBe('done');
    expect(result.reportDispatched).toEqual(['issue:101']);

    // report completes
    h.milestones.set(101, {
      phase: 'report',
      status: 'done',
      run: 'r-101-x',
      at: h.clock().toISOString(),
      keys: {},
    });
    h.alive.delete(h.spawnCalls[h.spawnCalls.length - 1].pid);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('done');
  });

  it('the PR poll cadence survives the restart (last_pr_poll_at persisted)', () => {
    const first = harness({ prPollIntervalMs: 150_000 });
    REGISTRIES.push(first.dir);
    parkUnit(first, 101, 55);
    first.setPr(55, { state: 'OPEN' });
    first.tick(); // polls now
    const polledAt = first.state().last_pr_poll_at;
    expect(polledAt).not.toBeNull();

    // restart + only 60s pass: no re-poll (the merge is invisible)
    const h = harness({ prPollIntervalMs: 150_000 }, first.dir);
    REGISTRIES.push(h.dir);
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(101);
    h.advance(60_000);
    h.tick();
    expect(h.state().last_pr_poll_at).toBe(polledAt);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');

    // after the interval: seen
    h.advance(120_000);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    expect(h.tick().mergeAccepted).toEqual(['issue:101']);
  });
});

describe('zombie-run fencing on redispatch (#504)', () => {
  /**
   * A stalling unit: dispatched, one milestone posted, then silence. The stall timeout
   * is an hour and the fence window fifteen minutes, so the two are trivially
   * distinguishable by how far the clock is advanced.
   */
  function stalling(opts: { fenceTakeoverTimeoutMs?: number } = {}) {
    const h = harness({ stallTimeoutMs: 60 * 60 * 1000, ...opts });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 504, mode: 'full', tier: 'mechanical' }]);
    h.tick(); // dispatch
    h.setMilestone(504, 'gate', 'done', undefined, { next: 'setup' });
    return h;
  }

  const HOUR = 60 * 60 * 1000;

  it('writes the takeover record BEFORE the replacement agent is spawned (AC1)', () => {
    const h = stalling();
    h.advance(HOUR + 1000);

    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:504']);
    expect(h.fenceCalls).toHaveLength(1);
    const fence = h.fenceCalls[0];
    expect(fence.issue).toBe(504);
    // The run id and phase come off the polled trail, not from local bookkeeping.
    expect(fence.run).toBe('r-504-ab12');
    expect(fence.phase).toBe('gate');
    // The ordering is the point: `killUnitAgent` only reaches a pid this process can
    // signal, so the durable record has to exist before the takeover does.
    expect(fence.spawnsBefore).toBe(1);
    expect(h.spawnCalls).toHaveLength(2);
    expect(h.events().some((e) => e.event === 'fence-written')).toBe(true);
  });

  /** A real repo at the harness repoDir with a linked worktree at h.wt(name), holding leftover work. */
  function realTakeoverRepo(h: ReturnType<typeof stalling>, name = 'wt-504') {
    const g = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd,
        encoding: 'utf8',
      }).trim();
    g(h.dir, 'init', '-q');
    fs.writeFileSync(path.join(h.dir, 'README'), 'r\n');
    g(h.dir, 'add', 'README');
    g(h.dir, 'commit', '-q', '-m', 'init');
    fs.mkdirSync(path.dirname(h.wt(name)), { recursive: true });
    const worktree = h.wt(name);
    g(h.dir, 'worktree', 'add', '-q', '-b', `f/${name}`, worktree);
    const real = fs.realpathSync(worktree);
    return { g, worktree: real };
  }

  it('#945: a takeover onto a registered worktree with leftover work preserves it first (outside the lock, real git) and is told to resume from the rescue ref', () => {
    const h = stalling();
    const { g, worktree } = realTakeoverRepo(h);
    fs.writeFileSync(path.join(worktree, 'gated-fix.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(worktree, '.env'), 'SECRET=1\n');
    h.setupInfos.set(504, { worktree, poolClaimed: false, branch: 'f/wt-504' });
    const real = createExecFn(30_000);
    const lockHeldDuring: boolean[] = [];
    h.deps.rescueExec = (file, args, cwd) => {
      lockHeldDuring.push(fs.existsSync(path.join(h.dir, '.sched-lock')));
      return real(file, args, cwd);
    };
    h.advance(HOUR + 1000);

    // Tick 1: the stall enters recovery; the takeover is HELD (no rescue under the lock).
    expect(h.tick().redispatched).toEqual(['issue:504']);
    expect(h.spawnCalls).toHaveLength(1);
    expect(lockHeldDuring).toEqual([]);
    // Tick 2: the rescue runs before the lock pass, then the takeover spawns.
    h.tick();
    expect(h.spawnCalls).toHaveLength(2);
    expect(lockHeldDuring.length).toBeGreaterThan(0);
    expect(lockHeldDuring.some(Boolean)).toBe(false);

    const takeover = h.spawnCalls[1].prompt;
    expect(takeover).toContain('PRESERVED WORK');
    expect(takeover).toMatch(/refs\/sched-rescue\/issue-504-\d{8}T\d{6}Z/);
    expect(takeover).toContain('secret pattern');
    const ev = h.events().find((e) => e.event === 'work-preserved');
    expect(ev).toMatchObject({ unit: 'issue:504', worktree });
    const ref = String(ev?.branch);
    expect(g(h.dir, 'ls-tree', '-r', '--name-only', ref)).toContain('gated-fix.ts');
    expect(g(h.dir, 'ls-tree', '-r', '--name-only', ref)).not.toContain('.env');
    expect(h.spawnCalls[0].prompt).not.toContain('PRESERVED WORK');
    // held ticks do not pile up rescue events
    h.tick();
    expect(h.events().filter((e) => e.event === 'work-preserved')).toHaveLength(1);
  });

  it('#945: a worktree path git does not list is never acted on (setup milestones are issue comments)', () => {
    const h = stalling();
    realTakeoverRepo(h);
    h.setupInfos.set(504, { worktree: '/etc', poolClaimed: false, branch: 'f/504' });
    const calls: string[] = [];
    const real = createExecFn(30_000);
    h.deps.rescueExec = (file, args, cwd) => {
      calls.push(file);
      return real(file, args, cwd);
    };
    h.advance(HOUR + 1000);

    expect(h.tick().redispatched).toEqual(['issue:504']);
    h.tick();

    expect(h.spawnCalls).toHaveLength(2); // a refused rescue never blocks the takeover
    expect(calls.filter((c) => c === 'sh')).toHaveLength(0);
    expect(h.spawnCalls[1].prompt).not.toContain('PRESERVED WORK');
    expect(h.events().find((e) => e.event === 'work-preserve-failed')?.detail).toMatch(
      /not-a-registered-worktree/
    );
  });

  it('#945: a takeover never touches the main checkout, even when the milestone names it', () => {
    const h = stalling();
    realTakeoverRepo(h);
    fs.writeFileSync(path.join(h.dir, 'dirty.txt'), 'x');
    h.setupInfos.set(504, { worktree: fs.realpathSync(h.dir), poolClaimed: false, branch: 'main' });
    h.deps.rescueExec = createExecFn(30_000);
    h.advance(HOUR + 1000);
    h.tick();
    h.tick();
    expect(h.spawnCalls).toHaveLength(2);
    expect(h.events().find((e) => e.event === 'work-preserve-failed')?.detail).toMatch(
      /main-checkout/
    );
    expect(h.events().some((e) => e.event === 'work-preserved')).toBe(false);
  });

  it('#945: a paused scheduler makes no rescue git/gh calls and never respawns without one', () => {
    const h = stalling();
    const calls: string[] = [];
    h.deps.rescueExec = (file) => {
      calls.push(file);
      return null;
    };
    h.advance(HOUR + 1000);
    h.tick(); // stall enters recovery
    h.store.withLock((state) => ({ state: setPaused(state, true), result: null }));
    calls.length = 0;
    h.tick();
    h.tick();
    expect(calls).toEqual([]);
    expect(h.spawnCalls).toHaveLength(1);
  });

  it('#976: repeated takeover probes refuse another issue’s alias and journal once per reason', () => {
    const h = stalling();
    const { worktree } = realTakeoverRepo(h);
    fs.appendFileSync(path.join(worktree, 'README'), 'private changes');
    const alias = h.wt('alias-505');
    fs.symlinkSync(worktree, alias, 'junction');
    h.setupInfos.set(504, { worktree, poolClaimed: false, branch: 'f/wt-504' });
    h.setupInfos.set(505, { worktree: alias, poolClaimed: false, branch: 'f/505' });
    const real = createExecFn(30_000);
    const calls: string[] = [];
    h.deps.rescueExec = (file, args, cwd) => {
      calls.push(args.join(' '));
      // Pause during the outside-lock probe so recovery persists until the next tick.
      if (args[0] === 'worktree')
        h.store.withLock((state) => ({ state: setPaused(state, true), result: null }));
      return real(file, args, cwd);
    };
    h.advance(HOUR + 1000);
    h.enqueue([{ issue: 505, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    expect(h.state().slots.some((slot) => slot.unit === 'issue:505')).toBe(true);
    let probes = 0;
    const lookup = h.deps.groundTruth.setupInfo;
    h.deps.groundTruth.setupInfo = (issue) => {
      if (issue === 505 && h.state().paused) probes++;
      return lookup(issue);
    };
    const retry = () => {
      h.store.withLock((state) => ({ state: setPaused(state, false), result: null }));
      h.tick();
    };
    for (let i = 1; i <= 3; i++) {
      retry();
      expect(probes).toBe(i);
    }
    const failures = () =>
      h
        .events()
        .filter((e) => e.event === 'work-preserve-failed')
        .map((e) => e.detail);
    expect(failures()).toEqual([expect.stringContaining('claimed-by-issue:505')]);
    h.setupUnreachable.add(505);
    retry();
    expect(failures()).toEqual([
      expect.stringContaining('claimed-by-issue:505'),
      expect.stringContaining('unverifiable claim: issue:505'),
    ]);
    expect(calls.filter((c) => /commit-tree|push|update-ref/.test(c))).toEqual([]);
  });

  it('#976: Git identifies the competing branch even if setup is absent and the requester claims a different branch', () => {
    const h = stalling();
    const { worktree } = realTakeoverRepo(h, 'wt-505');
    h.setupInfos.set(504, { worktree, poolClaimed: false, branch: 'f/504' });
    fs.appendFileSync(path.join(worktree, 'README'), 'private changes');
    h.deps.rescueExec = createExecFn(30_000);
    h.advance(HOUR + 1000);
    h.enqueue([{ issue: 505, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.store.withLock((state) => {
      const slot = state.slots.find((s) => s.unit === 'issue:505');
      if (!slot) throw new Error('missing competing slot');
      slot.branch = 'f/wt-505';
      return { state, result: null };
    });
    h.tick();
    expect(h.events().find((e) => e.event === 'work-preserve-failed')?.detail).toContain(
      'claimed-by-issue:505'
    );
    expect(h.events().some((e) => e.event === 'work-preserved')).toBe(false);
  });

  it('#945: rescue refs are pruned daily, outside the lock — baseline on the first tick, then once per 24h', () => {
    const h = stalling();
    const lockHeld: boolean[] = [];
    const prunes: number[] = [];
    h.deps.rescueExec = (file, args) => {
      if (file === 'git' && args[0] === 'for-each-ref' && args.includes('refs/sched-rescue/')) {
        prunes.push(1);
        lockHeld.push(fs.existsSync(path.join(h.dir, '.sched-lock')));
      }
      return null;
    };
    h.tick();
    expect(prunes).toHaveLength(0); // baseline (the CLI pruned at start)
    h.advance(HOUR);
    h.tick();
    expect(prunes).toHaveLength(0);
    h.advance(24 * HOUR);
    h.tick();
    expect(prunes).toHaveLength(1);
    expect(lockHeld).toEqual([false]);
    h.advance(HOUR);
    h.tick();
    expect(prunes).toHaveLength(1);
  });

  it('without a rescueExec a takeover respawns immediately, exactly as before (no hold)', () => {
    const h = stalling();
    h.advance(HOUR + 1000);
    expect(h.tick().redispatched).toEqual(['issue:504']);
    expect(h.spawnCalls).toHaveLength(2);
  });

  it('records the installed generation on the slot and hands it to the takeover', () => {
    const h = stalling();
    h.advance(HOUR + 1000);
    h.tick();

    const slot = h.state().slots.find((s) => s.unit === 'issue:504');
    expect(slot?.gen).toBe(1);
    expect(slot?.fenced_at).toBe(h.clock().toISOString());

    // The agent has to learn its generation, or its own posts are refused by the CLI.
    const takeoverPrompt = h.spawnCalls[1].prompt;
    expect(takeoverPrompt).toContain('TAKEOVER');
    expect(takeoverPrompt).toContain('--gen 1');
    expect(takeoverPrompt).toContain('runstate check');
    // A first dispatch is unchanged.
    expect(h.spawnCalls[0].prompt).not.toContain('TAKEOVER');
  });

  it('redispatches unfenced, loudly, when the fence cannot be written', () => {
    const h = stalling();
    h.setFenceFails(true);
    h.advance(HOUR + 1000);

    const result = h.tick();

    // Degraded, never blocked: refusing to redispatch would strand the unit forever.
    expect(result.redispatched).toEqual(['issue:504']);
    expect(h.spawnCalls).toHaveLength(2);
    expect(h.events().some((e) => e.event === 'fence-failed')).toBe(true);
    const slot = h.state().slots.find((s) => s.unit === 'issue:504');
    expect(slot?.gen).toBe(0);
    // No fence landed, so the short takeover watch never arms — one failure must not
    // compound into a shortened allowance.
    expect(slot?.fenced_at).toBeNull();
    expect(h.spawnCalls[1].prompt).not.toContain('TAKEOVER');
  });

  it('redispatches unfenced when the trail carries no run id to fence', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 504, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    // No milestone at all: an agent that has posted nothing has also written nothing
    // to race over.
    h.advance(HOUR + 1000);

    expect(h.tick().redispatched).toEqual(['issue:504']);
    expect(h.fenceCalls).toHaveLength(0);
    expect(
      h.events().some((e) => e.event === 'fence-failed' && e.detail?.includes('no run id'))
    ).toBe(true);
  });

  it('re-enters the ladder on the short fence window when a takeover posts nothing (AC4)', () => {
    const h = stalling({ fenceTakeoverTimeoutMs: 15 * 60 * 1000 });
    h.advance(HOUR + 1000);
    h.tick(); // first stall → fence gen 1

    // Twenty minutes: past the 15-minute fence window, nowhere near the 1-hour phase
    // allowance. Without the short window this takeover's death goes unnoticed for
    // another 40 minutes.
    h.advance(20 * 60 * 1000);
    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:504']);
    // Recovery-of-recovery: the second fence supersedes the first takeover in turn.
    expect(h.fenceCalls).toHaveLength(2);
    expect(h.fenceCalls[1].takeover).not.toBe(h.fenceCalls[0].takeover);
    const slot = h.state().slots.find((s) => s.unit === 'issue:504');
    expect(slot?.gen).toBe(2);
    expect(slot?.process_retries).toBe(2);
    expect(h.spawnCalls[2].prompt).toContain('--gen 2');
  });

  it('gives a takeover that IS working the phase allowance again', () => {
    const h = stalling({ fenceTakeoverTimeoutMs: 15 * 60 * 1000 });
    h.advance(HOUR + 1000);
    h.tick(); // fence gen 1

    // The takeover posts: it is demonstrably alive, so the short watch disarms.
    h.advance(10 * 60 * 1000);
    h.setMilestone(504, 'setup', 'done', undefined, { next: 'plan' });
    h.tick();
    expect(h.state().slots.find((s) => s.unit === 'issue:504')?.fenced_at).toBeNull();

    // Twenty more minutes would have stalled it under the fence window; under the
    // phase allowance it is still healthy.
    h.advance(20 * 60 * 1000);
    expect(h.tick().redispatched).toEqual([]);
    expect(h.fenceCalls).toHaveLength(1);
  });

  it('fences an unverified exit too, not only a stall', () => {
    const h = stalling();
    // The agent exits without ever reaching `report done` — an unverified exit.
    h.alive.clear();

    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:504']);
    expect(h.fenceCalls).toHaveLength(1);
    expect(h.fenceCalls[0].run).toBe('r-504-ab12');
  });

  it('never fences a unit that fails at the escalation cap', () => {
    const h = stalling();
    h.advance(HOUR + 1000);
    h.tick(); // recovery 1 (mechanical → mid)
    h.advance(HOUR + 1000);
    h.tick(); // recovery 2 (mid → strong)
    expect(h.fenceCalls).toHaveLength(2);

    h.advance(HOUR + 1000);
    const result = h.tick(); // cap reached → failed, no takeover to announce

    expect(result.failed).toEqual(['issue:504']);
    expect(h.fenceCalls).toHaveLength(2);
  });

  it('refuses to fence a run id that does not belong to this issue', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 504, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    // A milestone is an issue comment, so its `run=` is network data. Fencing a
    // well-formed run id belonging to some OTHER issue is worse than not fencing: it
    // would journal success while the real zombie stayed free to write.
    h.milestones.set(504, {
      phase: 'gate',
      status: 'done',
      run: 'r-999-dead',
      at: h.clock().toISOString(),
      keys: { next: 'setup' },
    });
    h.advance(HOUR + 1000);

    expect(h.tick().redispatched).toEqual(['issue:504']);
    expect(h.fenceCalls).toHaveLength(0);
    expect(
      h.events().some((e) => e.event === 'fence-failed' && e.detail?.includes('r-999-dead'))
    ).toBe(true);
  });

  it('journals the fencer’s own reason when the fence write fails', () => {
    const h = stalling();
    h.setFenceFails(true);
    h.advance(HOUR + 1000);
    h.tick();

    const failure = h.events().find((e) => e.event === 'fence-failed');
    // The cause has to survive into the journal — "it failed" is not something an
    // operator can act on.
    expect(failure?.detail).toContain('fake fencer told to fail');
    expect(failure?.detail).toContain('gen=0');
  });

  it('hands a fenced report agent its generation too', () => {
    // A report slot rides the same ladder. Without the generation its `report done`
    // milestone is refused by the CLI and it recovers to the cap on a merged PR.
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 504, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.milestones.set(504, parkMilestone(77));
    h.alive.clear();
    h.tick(); // verified park → entry parked, slot released
    h.setPr(77, { state: 'MERGED', mergedAt: '2026-08-29T13:00:00Z' });
    h.closedIssues.add(504);
    h.setTeardownScript(() => 'ok');
    h.advance(10 * 60 * 1000);
    h.tick(); // merge accepted → teardown → report agent dispatched

    const reportSpawn = h.spawnCalls.at(-1);
    expect(reportSpawn?.prompt).toContain('report phase');
    // A first report dispatch is generation 0 and reads as it always did.
    expect(reportSpawn?.prompt).not.toContain('TAKEOVER');

    h.setMilestone(504, 'ship', 'done', undefined, { next: 'report' });
    h.advance(HOUR + 1000);
    h.tick(); // the report agent stalls → fenced and redispatched

    expect(h.fenceCalls).toHaveLength(1);
    const takeoverReport = h.spawnCalls.at(-1);
    expect(takeoverReport?.prompt).toContain('report phase');
    expect(takeoverReport?.prompt).toContain('--gen 1');
  });

  it('runs the pre-#504 redispatch path when no fencer is configured', () => {
    const h = stalling();
    h.removeFencer();
    h.advance(HOUR + 1000);

    expect(h.tick().redispatched).toEqual(['issue:504']);
    expect(h.fenceCalls).toHaveLength(0);
    expect(
      h.events().some((e) => e.event === 'fence-failed' && e.detail?.includes('no fencer'))
    ).toBe(true);
  });
});

describe('#683: fence lifecycle — write → bind → release, and the defer classification', () => {
  const HOUR = 60 * 60 * 1000;
  const RUN = 'r-683-ab12';

  /** A takeover in flight: dispatched, one milestone posted, stalled, re-fenced at gen 1. */
  function takeover() {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 683, mode: 'full', tier: 'mechanical' }]);
    h.tick(); // gen-0 dispatch
    h.setMilestone(683, 'gate', 'done', undefined, { next: 'setup' });
    h.advance(HOUR + 1000);
    h.tick(); // stall → fence gen 1 → takeover spawned (bound, since the fencer ran)
    return h;
  }

  it('binds the takeover’s fence to its spawned pid right after the spawn (AC2)', () => {
    const h = takeover();

    expect(h.bindCalls).toHaveLength(1);
    const bind = h.bindCalls[0];
    expect(bind.issue).toBe(683);
    // The fence the bind describes is the one the recovery just wrote — same run,
    // same generation, same label the fence announced.
    expect(bind.run).toBe(RUN);
    expect(bind.gen).toBe(1);
    expect(bind.takeover).toBe('slot-1-r1');
    expect(bind.pid).toBe(h.spawnCalls[1].pid);
    expect(h.events().some((e) => e.event === 'fence-bound' && e.fence_gen === 1)).toBe(true);
  });

  it('journals fence-bind-failed and dispatches anyway when the bind cannot land', () => {
    // Degraded, never blocked: an unbound fence reads fail-closed (still fences), which
    // is exactly the pre-#683 behavior — the spawn must not be held hostage by gh.
    const h = takeover();
    expect(h.state().slots.find((s) => s.unit === 'issue:683')?.status).toBe('running');
    expect(h.spawnCalls).toHaveLength(2);

    const h2 = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h2.dir);
    h2.enqueue([{ issue: 683, mode: 'full', tier: 'mechanical' }]);
    h2.tick();
    h2.setMilestone(683, 'gate', 'done', undefined, { next: 'setup' });
    h2.setBindFails(true);
    h2.advance(HOUR + 1000);
    h2.tick();

    expect(h2.spawnCalls).toHaveLength(2);
    const failure = h2.events().find((e) => e.event === 'fence-bind-failed');
    expect(failure?.detail).toContain('fake binder told to fail');
  });

  it('releases the fence at the exit-detected hook when the owning dispatch dies (AC1)', () => {
    const h = takeover();
    const takeoverSpawn = h.spawnCalls[1];
    h.alive.delete(takeoverSpawn.pid); // abnormal end — the exact shape that stranded fences

    const result = h.tick();

    // The exit is still an unverified exit (the agent posted nothing) — but the fence
    // did not outlive its owner.
    expect(result.redispatched).toEqual(['issue:683']);
    expect(h.releaseCalls).toHaveLength(1);
    const release = h.releaseCalls[0];
    expect(release.issue).toBe(683);
    expect(release.run).toBe(RUN);
    expect(release.gen).toBe(1);
    expect(release.takeover).toBe('slot-1-r1');
    expect(h.events().some((e) => e.event === 'fence-released' && e.fence_gen === 1)).toBe(true);
    // Ordering is the point of the hook: the release lands BEFORE the classification's
    // own re-fence, so no path leaves a dead run's fence governing the trail.
    expect(h.fenceCalls).toHaveLength(2);
    expect(h.fenceCalls[1].spawnsBefore).toBe(2);
  });

  it('never releases for a gen-0 dispatch — it never held a fence', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 683, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(683, 'gate', 'done');
    h.alive.delete(h.spawnCalls[0].pid);
    h.tick();

    expect(h.releaseCalls).toHaveLength(0);
    expect(h.events().some((e) => e.event.startsWith('fence-release'))).toBe(false);
  });

  it('journals fence-release-failed and still recovers when the release cannot land', () => {
    const h = takeover();
    h.setReleaseFails(true);
    h.alive.delete(h.spawnCalls[1].pid);

    const result = h.tick();

    // The release is best-effort: the trail keeps the fence and every reader falls back
    // to the bind-based stale-on-read check — but the recovery itself is never blocked.
    expect(result.redispatched).toEqual(['issue:683']);
    expect(h.events().some((e) => e.event === 'fence-release-failed')).toBe(true);
    expect(h.spawnCalls).toHaveLength(3);
  });

  it('works without a binder or releaser — an engine predating #683 degrades to today’s behavior', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    // Dropped BEFORE the recovery runs: this engine predates #683, so neither the
    // spawn-path bind nor the exit-path release can ever fire.
    h.removeFenceBinder();
    h.removeFenceReleaser();
    h.enqueue([{ issue: 683, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(683, 'gate', 'done', undefined, { next: 'setup' });
    h.advance(HOUR + 1000);
    h.tick(); // stall → fence gen 1 → takeover spawned, UNBOUND (no binder)
    expect(h.spawnCalls).toHaveLength(2);
    h.alive.delete(h.spawnCalls[1].pid);

    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:683']);
    expect(h.bindCalls).toHaveLength(0);
    expect(h.releaseCalls).toHaveLength(0);
    expect(
      h
        .events()
        .some((e) => e.event.startsWith('fence-bind') || e.event.startsWith('fence-release'))
    ).toBe(false);
  });

  it('tells the takeover its slot identity and the own-generation rule (AC6/AC7)', () => {
    const h = takeover();

    const prompt = h.spawnCalls[1].prompt;
    expect(prompt).toContain("your takeover label is 'slot-1-r1'");
    expect(prompt).toContain('A fence at YOUR generation (1) is your own');
    expect(prompt).toContain('never a slot label');
  });

  it('classifies a gen-0 dispatch’s fence defer as deferred-to-owner — same tier, no rung (AC3)', () => {
    // The #4153 shape: a fresh re-enqueued dispatch (generation 0) reads the fence a
    // PREVIOUS engine's recovery left on the trail, correctly steps aside, and exits
    // cleanly. Its log carries its own supersession-checkpoint verdict for the trail run.
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 683, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(683, 'gate', 'done');
    writeFenceAbortLog(h.spawnCalls[0].logFile, RUN, 3, 'slot-1-r1');
    h.alive.delete(h.spawnCalls[0].pid);

    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:683']);
    const defer = h.events().find((e) => e.event === 'deferred-to-owner');
    expect(defer).toBeDefined();
    expect(defer?.fence_gen).toBe(3);
    expect(defer?.fence_takeover).toBe('slot-1-r1');
    // Never an unverified failure, never a suspect dispatch, never an API-error rail.
    expect(h.events().some((e) => e.event === 'verify-incomplete')).toBe(false);
    expect(h.events().some((e) => e.event === 'suspect-dispatch')).toBe(false);
    // Zero rungs consumed: tier and recoveries both unchanged...
    expect(h.state().entries.find((e) => e.issue === 683)?.tier).toBe('mechanical');
    expect(h.state().slots.find((s) => s.unit === 'issue:683')?.recoveries).toBe(0);
    // ...and the recovery still re-fences: the successor owns the NEXT generation, so
    // the ghost the defer stepped aside for cannot be resurrected by a stale record.
    expect(h.fenceCalls).toHaveLength(1);
    expect(h.fenceCalls[0].gen).toBe(1);
    expect(h.spawnCalls[1].prompt).toContain('--gen 1');
  });

  it('breaks the exact #683 livelock: a takeover deferring to a ghost is not failed at the cap (AC3/AC5)', () => {
    // Two process retries, each recovery re-fencing. The gen-2 takeover then
    // DEFERS (its log carries the checkpoint verdict for the trail run). Before #683
    // this defer read as a third unverified exit — `unverified-exit-at-strongest-tier`,
    // unit failed, the issue's work untouched. Now it is a no-op that redispatches.
    const h = takeover(); // process_retries=1, tier=mechanical, fence gen 1, takeover bound
    h.advance(HOUR + 1000);
    h.tick(); // retry 2: fence gen 2, same tier
    expect(h.state().entries.find((e) => e.issue === 683)?.tier).toBe('mechanical');

    const deferringTakeover = h.spawnCalls[2];
    writeFenceAbortLog(deferringTakeover.logFile, RUN, 2, 'slot-1-r2');
    h.alive.delete(deferringTakeover.pid);

    const result = h.tick();

    // Proceeds — redispatched, not failed.
    expect(result.failed).toEqual([]);
    expect(result.redispatched).toEqual(['issue:683']);
    expect(h.events().some((e) => e.detail === 'unverified-exit-at-strongest-tier')).toBe(false);
    expect(h.events().some((e) => e.event === 'deferred-to-owner')).toBe(true);
    // The defer consumed NO rung: still mechanical, still 2 retries — the ladder the
    // issue watched climb to its cap never moved.
    expect(h.state().entries.find((e) => e.issue === 683)?.tier).toBe('mechanical');
    expect(h.state().slots.find((s) => s.unit === 'issue:683')?.process_retries).toBe(2);
    // The successor owns generation 3 and is bound to its own pid — the loop cannot
    // recur on this trail (AC8: the takeover for the new fence proceeds).
    expect(h.fenceCalls).toHaveLength(3);
    expect(h.fenceCalls[2].takeover).toBe('slot-1-r3');
    expect(h.bindCalls).toHaveLength(3);
    expect(h.bindCalls[2].gen).toBe(3);
    expect(h.bindCalls[2].takeover).toBe(h.fenceCalls[2].takeover);
    expect(h.spawnCalls[3].prompt).toContain('--gen 3');
  });

  it('does not fake a defer off text naming ANOTHER run — an unverified exit stays on the no-usage rail (AC3 guard)', () => {
    // The classification keys on the dispatch's OWN checkpoint output. An agent that
    // merely read a historical incident (docs quote `r-999-dead`, not this trail's run)
    // must keep riding the ordinary unverified-exit ladder — a false defer would skip
    // escalation forever, the worse direction to fail in.
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 683, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(683, 'gate', 'done');
    writeFenceAbortLog(h.spawnCalls[0].logFile, 'r-999-dead', 3, 'slot-1-r1');
    h.alive.delete(h.spawnCalls[0].pid);

    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:683']);
    expect(h.events().some((e) => e.event === 'deferred-to-owner')).toBe(false);
    expect(h.events().some((e) => e.event === 'verify-incomplete')).toBe(true);
    expect(h.state().entries.find((e) => e.issue === 683)?.tier).toBe('mechanical');
  });
});

describe('#685: the announce-then-exit signature — a cheap retry, never a capability failure', () => {
  const HOUR = 60 * 60 * 1000;
  // harness setMilestone derives the trail run id as `r-${issue}-ab12`.
  const RUN = 'r-685-ab12';
  // The exact wording of incident `issue:4156` — at the ship step after a clean review.
  const INCIDENT_MESSAGE =
    "I'll wait for the ci-parity.sh background task to complete (notification will arrive " +
    'automatically) before continuing to Steps 1–3c of Ship.';

  function waitingAgent(h: ReturnType<typeof harness>, backgroundToolUse = false) {
    h.enqueue([{ issue: 685, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(685, 'gate', 'done');
    writeAnnouncedWaitLog(h.spawnCalls[0].logFile, INCIDENT_MESSAGE, { backgroundToolUse });
    h.alive.delete(h.spawnCalls[0].pid);
  }

  it('classifies a clean announce-then-exit as announced-wait — same tier, no rung (AC2)', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    waitingAgent(h);

    const result = h.tick();

    expect(result.redispatched).toEqual(['issue:685']);
    const wait = h.events().find((e) => e.event === 'announced-wait');
    expect(wait).toBeDefined();
    expect(wait?.wait_signal).toBe('wait for');
    expect(wait?.wait_excerpt).toBe(INCIDENT_MESSAGE);
    // Never an unverified failure, never a suspect dispatch, never an API-error rail.
    expect(h.events().some((e) => e.event === 'verify-incomplete')).toBe(false);
    expect(h.events().some((e) => e.event === 'unit-failed')).toBe(false);
    expect(h.events().some((e) => e.event === 'suspect-dispatch')).toBe(false);
    // Zero rungs consumed: tier and recoveries both unchanged.
    expect(h.state().entries.find((e) => e.issue === 685)?.tier).toBe('mechanical');
    expect(h.state().slots.find((s) => s.unit === 'issue:685')?.recoveries).toBe(0);
  });

  it('REGRESSION (AC4): an agent that starts a long background command and returns is not failed', () => {
    // The issue's ask verbatim: dispatch a headless agent that starts a long
    // background command and returns; the run must not be classified as a
    // capability failure — it is redispatched at the same tier instead.
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    waitingAgent(h, true);

    const result = h.tick();

    expect(result.failed).toEqual([]);
    expect(result.redispatched).toEqual(['issue:685']);
    expect(h.events().some((e) => e.event === 'unit-failed')).toBe(false);
    expect(h.events().some((e) => e.detail === 'unverified-exit-at-strongest-tier')).toBe(false);
    expect(h.state().entries.find((e) => e.issue === 685)?.tier).toBe('mechanical');
  });

  it('preserves and resumes partial work: the recovery re-fences and the successor is told to resume (AC3)', () => {
    // No new mechanism — the generation/fence machinery #504/#683 built already
    // does this; the test pins it so the cheap-retry path can never silently
    // abandon the abandoned run's work.
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    waitingAgent(h);

    h.tick();

    expect(h.fenceCalls).toHaveLength(1);
    expect(h.fenceCalls[0].gen).toBe(1);
    const successor = h.spawnCalls[1];
    expect(successor.prompt).toContain('--gen 1');
    // The takeover instruction resumes rather than restarts: the trail and the
    // pushed branch are the durable state.
    expect(successor.prompt).toContain('Resume the existing work');
  });

  it('a clean exit that announces NO wait stays on the no-usage rail (the classification does not swallow it)', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 685, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(685, 'gate', 'done');
    writeAnnouncedWaitLog(h.spawnCalls[0].logFile, 'All steps completed and verified.');
    h.alive.delete(h.spawnCalls[0].pid);

    h.tick();

    expect(h.events().some((e) => e.event === 'announced-wait')).toBe(false);
    expect(h.events().some((e) => e.event === 'verify-incomplete')).toBe(true);
    expect(h.state().entries.find((e) => e.issue === 685)?.tier).toBe('mechanical');
  });

  it('a confirmed provider API error wins over a wait announcement (deterministic rails first)', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 685, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(685, 'gate', 'done');
    writeAnnouncedWaitLog(h.spawnCalls[0].logFile, INCIDENT_MESSAGE);
    // The wall's result event lands AFTER the announcement — the last result is
    // the authoritative one, and a 429 is not a clean exit.
    writeApiErrorLog(h.spawnCalls[0].logFile);
    h.alive.delete(h.spawnCalls[0].pid);

    h.tick();

    expect(h.events().some((e) => e.event === 'announced-wait')).toBe(false);
    expect(h.events().some((e) => e.event === 'dispatch-failure')).toBe(true);
  });

  it('a fence defer wins over a wait announcement (exact CLI evidence outranks prose)', () => {
    const h = harness({ stallTimeoutMs: HOUR });
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 685, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.setMilestone(685, 'gate', 'done');
    writeAnnouncedWaitLog(h.spawnCalls[0].logFile, INCIDENT_MESSAGE);
    // The agent ALSO answered its supersession checkpoint — the defer is the
    // more specific (and unfakeable) classification for the same exit.
    writeFenceAbortLog(h.spawnCalls[0].logFile, RUN, 3, 'slot-1-r1');
    h.alive.delete(h.spawnCalls[0].pid);

    h.tick();

    expect(h.events().some((e) => e.event === 'announced-wait')).toBe(false);
    const defer = h.events().find((e) => e.event === 'deferred-to-owner');
    expect(defer).toBeDefined();
    expect(defer?.fence_gen).toBe(3);
  });
});

describe('runs.jsonl telemetry (#524: per-dispatch token/cost recorded on exit)', () => {
  function readRunLogEntries(h: ReturnType<typeof harness>): Array<Record<string, unknown>> {
    const file = schedRunsLogPath(h.homeDir);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  it('appends one runs.jsonl entry, sourced from modelUsage, when a dispatch exits with a verified milestone', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const spawn = h.spawnCalls[0];

    // The agent wrote its claude JSON result before exiting. The fake spawn
    // (unlike the real one, dispatch.ts's createSpawnDeps) never creates the
    // runs dir, so the test does.
    fs.mkdirSync(path.dirname(spawn.logFile), { recursive: true });
    fs.writeFileSync(
      spawn.logFile,
      JSON.stringify({
        type: 'result',
        modelUsage: {
          'claude-haiku-4': { inputTokens: 500, outputTokens: 80, totalCostUsd: 0.002 },
        },
      })
    );
    h.alive.delete(spawn.pid);
    h.setMilestone(101, 'report', 'done');

    h.tick();

    const entries = readRunLogEntries(h);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      unit: 'issue:101',
      dossier: 'sched:cycle',
      model: 'claude-haiku-4',
      input_tokens: 500,
      output_tokens: 80,
      total_cost_usd: 0.002,
      // #564 AC1: the queue entry's tier reaches the written record, not
      // just the in-memory RunLogEntry a unit-level fixture hand-builds.
      tier: 'mechanical',
    });
  });

  it('appends a separate entry per dispatch on redispatch — never double-counts the same exit', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const firstPid = h.spawnCalls[0].pid;

    // First dispatch exits unverified → redispatched one tier stronger.
    h.alive.delete(firstPid);
    h.tick();
    expect(h.spawnCalls).toHaveLength(2);
    expect(readRunLogEntries(h)).toHaveLength(1); // exactly one entry for the first dispatch

    // Ticking again with nothing changed must NOT append another entry for
    // the same already-recorded exit.
    h.tick();
    expect(readRunLogEntries(h)).toHaveLength(1);

    // Second dispatch also exits and completes — its own, separate entry.
    const secondPid = h.spawnCalls[1].pid;
    h.alive.delete(secondPid);
    h.setMilestone(101, 'report', 'done');
    h.tick();

    const entries = readRunLogEntries(h);
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.unit === 'issue:101')).toBe(true);
  });

  it("isolates each dispatch's tokens on redispatch even though the log file is shared and append-only (#524 regression)", () => {
    // The log file is per-UNIT, not per-dispatch, and dispatch.ts's real
    // spawn() opens it with 'a' (append) — so a redispatched unit's second
    // agent writes its JSON result AFTER the first agent's, in the SAME
    // file. Reading the whole file for the second dispatch would either
    // throw on `{...}{...}` (claude) or double-count (opencode). This test
    // writes real content across two dispatches and asserts each entry
    // reflects ONLY its own dispatch — proving `log_offset_at_spawn`
    // actually isolates them, not just that two entries exist.
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    const firstSpawn = h.spawnCalls[0];

    fs.mkdirSync(path.dirname(firstSpawn.logFile), { recursive: true });
    fs.writeFileSync(
      firstSpawn.logFile,
      JSON.stringify({
        type: 'result',
        modelUsage: { 'claude-haiku-4': { inputTokens: 100, outputTokens: 10 } },
      })
    );
    h.alive.delete(firstSpawn.pid);
    h.tick(); // first dispatch recorded; redispatched to a second agent

    expect(h.spawnCalls).toHaveLength(2);
    const secondSpawn = h.spawnCalls[1];
    expect(secondSpawn.logFile).toBe(firstSpawn.logFile); // same per-unit path

    // Second agent's own output is APPENDED after the first agent's — the
    // real-world shape (createSpawnDeps opens 'a', not 'w').
    fs.appendFileSync(
      secondSpawn.logFile,
      JSON.stringify({
        type: 'result',
        modelUsage: { 'claude-sonnet-4': { inputTokens: 9000, outputTokens: 900 } },
      })
    );
    h.alive.delete(secondSpawn.pid);
    h.setMilestone(101, 'report', 'done');
    h.tick();

    const entries = readRunLogEntries(h);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ input_tokens: 100, output_tokens: 10 });
    // The critical assertion: the SECOND entry must show only the SECOND
    // dispatch's numbers — neither null (concatenation parse failure) nor
    // 9100/910 (summed with the first dispatch).
    expect(entries[1]).toMatchObject({ input_tokens: 9000, output_tokens: 900 });
  });

  it('records an entry for an external-advance exit too (agent still alive when ground truth completed)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    // Agent still alive, but ground truth already says the issue is done.
    h.setMilestone(101, 'report', 'done');

    h.tick();

    expect(readRunLogEntries(h)).toHaveLength(1);
  });

  it('records null usage (never fabricated) when the dispatch log is missing or unparseable', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    h.alive.delete(h.spawnCalls[0].pid);
    h.setMilestone(101, 'report', 'done');
    // No log file written at all (simulates the #524 "0 bytes"/missing-log symptom).

    h.tick();

    const entries = readRunLogEntries(h);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      input_tokens: null,
      output_tokens: null,
      total_cost_usd: null,
    });
  });
});

describe('#544: hard-block labels are re-evaluated each tick', () => {
  /** The state #507's enqueue pre-screen produces: blocked with a `label:<name>` reason. */
  const enqueueLabelBlocked = (h: ReturnType<typeof harness>, issue: number, label: string) => {
    h.enqueue([{ issue, mode: 'full', blocked_label: label }]);
    h.labelsByIssue.set(issue, [label]);
    const entry = h.state().entries.find((e) => e.issue === issue);
    expect(entry).toMatchObject({ status: 'blocked', reason: `label:${label}` });
  };

  it('AC1: a cleared label returns the unit to queued and dispatches it the same tick', () => {
    const h = harness();
    enqueueLabelBlocked(h, 101, 'decision-pending');

    // The human resolves the decision and removes the label.
    h.labelsByIssue.set(101, ['bug']);
    const result = h.tick();

    expect(result.labelCleared).toEqual(['issue:101']);
    expect(h.state().entries[0]).toMatchObject({ status: 'dispatched', reason: null });
    expect(result.spawned).toEqual(['issue:101']);
    expect(h.events().some((e) => e.event === 'label-cleared' && e.issue === 101)).toBe(true);
  });

  it('AC1: a unit whose label is still there stays blocked and is not journaled as cleared', () => {
    const h = harness();
    enqueueLabelBlocked(h, 101, 'decision-pending');

    const result = h.tick();

    expect(result.labelCleared).toEqual([]);
    expect(result.spawned).toEqual([]);
    expect(h.state().entries[0]).toMatchObject({
      status: 'blocked',
      reason: 'label:decision-pending',
    });
    expect(h.events().some((e) => e.event === 'label-cleared')).toBe(false);
  });

  it('AC1: a blocked unit whose label CHANGED gets its stale reason refreshed', () => {
    const h = harness();
    enqueueLabelBlocked(h, 101, 'decision-pending');

    h.labelsByIssue.set(101, ['epic']);
    const result = h.tick();

    expect(result.labelBlocked).toEqual(['issue:101']);
    expect(h.state().entries[0]).toMatchObject({ status: 'blocked', reason: 'label:epic' });
    expect(result.spawned).toEqual([]);
  });

  it('AC1: dependency gating still applies to a just-unblocked unit', () => {
    const h = harness();
    h.enqueue([{ issue: 100, mode: 'full' }]);
    h.enqueue([{ issue: 101, mode: 'full', deps: [100], blocked_label: 'decision-pending' }]);
    h.labelsByIssue.set(101, ['bug']); // label already gone

    const result = h.tick();

    expect(result.labelCleared).toEqual(['issue:101']);
    // Back to `queued`, but #100 has not merged — so it is NOT dispatched.
    expect(h.state().entries.find((e) => e.issue === 101)).toMatchObject({ status: 'queued' });
    expect(result.spawned).toEqual(['issue:100']);
  });

  it('AC2: a queued unit that gains a hard-block label is blocked, not dispatched over', () => {
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full' }]);
    // A full-cycle hand-off labels the issue between enqueue and dispatch.
    h.labelsByIssue.set(101, ['bug', 'decision-pending']);

    const result = h.tick();

    expect(result.labelBlocked).toEqual(['issue:101']);
    expect(result.spawned).toEqual([]);
    expect(h.spawnCalls).toHaveLength(0);
    expect(h.state().entries[0]).toMatchObject({
      status: 'blocked',
      reason: 'label:decision-pending',
    });
    expect(h.events().some((e) => e.event === 'label-blocked' && e.issue === 101)).toBe(true);
  });

  it('AC2: a dispatched unit is not even watched — a late label costs no read', () => {
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.tick();
    expect(h.state().entries[0].status).toBe('dispatched');
    const readsBefore = h.labelReads.length;

    h.labelsByIssue.set(101, ['decision-pending']);
    const result = h.tick();

    expect(h.labelReads).toHaveLength(readsBefore);
    expect(result.labelBlocked).toEqual([]);
    expect(h.state().entries[0].status).toBe('dispatched');
  });

  it('AC2: a unit requeued mid-tick is screened before it can be re-dispatched', () => {
    // The poll runs OUTSIDE the lock, so state can move under it. Here the
    // entry is dispatched-with-no-slot at read time (the crash window
    // `requeueOrphanedDispatches` recovers), so it lands back in `queued`
    // INSIDE the lock — and the label screen, which runs after that pass and
    // before dispatch, still catches it rather than letting the recovery path
    // walk it straight past the hand-off.
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.labelsByIssue.set(101, ['decision-pending']);
    h.setOnLabelRead(() => {
      h.store.withLock((state) => ({
        state: transitionIssue(
          transitionIssue(state, 101, 'classified', {}, h.clock()),
          101,
          'dispatched',
          {},
          h.clock()
        ),
        result: null,
      }));
    });

    const result = h.tick();

    expect(result.labelBlocked).toEqual(['issue:101']);
    expect(result.spawned).toEqual([]);
    expect(h.state().entries[0]).toMatchObject({
      status: 'blocked',
      reason: 'label:decision-pending',
    });
  });

  it('AC3: an idle tick re-reads at most every 10 minutes, and the timestamp is persisted', () => {
    const h = harness();
    enqueueLabelBlocked(h, 101, 'decision-pending');

    h.tick();
    const firstPoll = h.state().last_label_poll_at;
    expect(firstPoll).toBe(h.clock().toISOString());
    const readsAfterFirst = h.labelReads.length;
    expect(readsAfterFirst).toBe(1);

    // Nothing else to do (no live slot, nothing runnable) — throttled.
    h.advance(60_000);
    h.tick();
    expect(h.labelReads).toHaveLength(readsAfterFirst);
    expect(h.state().last_label_poll_at).toBe(firstPoll);

    // Past the window — reads again.
    h.advance(10 * 60_000);
    h.tick();
    expect(h.labelReads).toHaveLength(readsAfterFirst + 1);
    expect(h.state().last_label_poll_at).toBe(h.clock().toISOString());
  });

  it('AC3: a tick that HAS work re-reads every tick, throttle notwithstanding', () => {
    const h = harness();
    enqueueLabelBlocked(h, 101, 'decision-pending');
    h.enqueue([{ issue: 102, mode: 'full' }]); // runnable → the tick has work

    h.tick();
    const reads = h.labelReads.length;
    expect(reads).toBe(2); // one per watched unit: the blocked one and the runnable one

    // #102 is now running, so the tick still has work one minute later.
    h.advance(60_000);
    h.tick();
    expect(h.labelReads.length).toBeGreaterThan(reads);
  });

  it('an unreachable label read decides nothing and journals label-check-failed', () => {
    const h = harness();
    enqueueLabelBlocked(h, 101, 'decision-pending');
    h.labelUnreachable.add(101);

    const result = h.tick();

    expect(result.labelCleared).toEqual([]);
    expect(result.labelBlocked).toEqual([]);
    expect(h.state().entries[0]).toMatchObject({
      status: 'blocked',
      reason: 'label:decision-pending',
    });
    expect(h.events().some((e) => e.event === 'label-check-failed' && e.issue === 101)).toBe(true);
  });

  it('a unit blocked for a NON-label reason is never unblocked by a clean label read', () => {
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full' }]);
    h.store.withLock((state) => ({
      state: transitionIssue(state, 101, 'blocked', { reason: 'dep-failed:100' }, h.clock()),
      result: null,
    }));

    const result = h.tick();

    expect(result.labelCleared).toEqual([]);
    expect(h.state().entries[0]).toMatchObject({ status: 'blocked', reason: 'dep-failed:100' });
  });

  it('no label read happens at all when nothing is blocked or runnable', () => {
    const h = harness();

    h.tick();

    expect(h.labelReads).toEqual([]);
    expect(h.state().last_label_poll_at).toBeNull();
  });
});

describe('#544 review hardening: paused fleets, evidence, and read cost', () => {
  it('a paused fleet does not re-read its backlog every tick', () => {
    // `runnableUnits` does not consider `paused`, so without the guard a paused
    // fleet with a backlog would burn one `gh issue view` per runnable unit per
    // tick forever while dispatching nothing — and the dispatch-health auto-pause
    // fires exactly when gh is already walled.
    const h = harness();
    h.enqueue([
      { issue: 101, mode: 'full' },
      { issue: 102, mode: 'full' },
    ]);
    h.store.withLock((state) => ({ state: setPaused(state, true, h.clock()), result: null }));

    h.tick();
    expect(h.labelReads).toEqual([]);

    // Still throttled a minute later; nothing is dispatchable, so the tick is idle.
    h.advance(60_000);
    h.tick();
    expect(h.labelReads).toEqual([]);
  });

  it('the runnable half of the watch set is capped at max_slots, not the backlog', () => {
    const h = harness({ maxSlots: 2 });
    h.enqueue([
      { issue: 101, mode: 'full' },
      { issue: 102, mode: 'full' },
      { issue: 103, mode: 'full' },
      { issue: 104, mode: 'full' },
    ]);

    h.tick();

    // Two slots ⇒ at most two units can be placed ⇒ at most two label reads.
    expect(h.labelReads).toEqual([101, 102]);
    expect(h.spawnCalls).toHaveLength(2);
  });

  it('a unit outside the read window is deferred one tick when this tick blocked something', () => {
    // The cap is exact only while nothing is blocked. Blocking #101 slides #103
    // into range unread, so it waits for the next tick's read rather than being
    // dispatched on information nobody gathered.
    const h = harness({ maxSlots: 2 });
    h.enqueue([
      { issue: 101, mode: 'full' },
      { issue: 102, mode: 'full' },
      { issue: 103, mode: 'full' },
    ]);
    h.labelsByIssue.set(101, ['decision-pending']);

    const first = h.tick();

    expect(first.labelBlocked).toEqual(['issue:101']);
    expect(first.spawned).toEqual(['issue:102']);

    // Next tick #103 is inside the window, read, and dispatched.
    h.advance(60_000);
    const second = h.tick();
    expect(second.spawned).toEqual(['issue:103']);
  });

  it('a block reason outside HARD_BLOCK_LABELS is only cleared when that label is really gone', () => {
    // `enqueue` accepts any GitHub label name as `blocked_label`, so a
    // policy-list test would report "cleared" for a label still on the issue.
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full', blocked_label: 'needs-security-signoff' }]);
    h.labelsByIssue.set(101, ['needs-security-signoff']);

    const first = h.tick();

    expect(first.labelCleared).toEqual([]);
    expect(h.state().entries[0]).toMatchObject({
      status: 'blocked',
      reason: 'label:needs-security-signoff',
    });

    // Removed for real → cleared.
    h.labelsByIssue.set(101, []);
    h.advance(11 * 60_000);
    expect(h.tick().labelCleared).toEqual(['issue:101']);
  });

  it('a second hard-block label keeps the unit blocked when the first is removed', () => {
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full', blocked_label: 'decision-pending' }]);
    h.labelsByIssue.set(101, ['epic']); // decision-pending resolved, epic remains

    const result = h.tick();

    expect(result.labelCleared).toEqual([]);
    expect(result.labelBlocked).toEqual(['issue:101']);
    expect(h.state().entries[0]).toMatchObject({ status: 'blocked', reason: 'label:epic' });
    expect(
      h
        .events()
        .some(
          (e) =>
            e.event === 'label-blocked' &&
            e.issue === 101 &&
            e.previous_reason === 'label:decision-pending'
        )
    ).toBe(true);
  });

  it('an unreachable read is surfaced in the tick result, not only the journal', () => {
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full', blocked_label: 'decision-pending' }]);
    h.labelUnreachable.add(101);

    const result = h.tick();

    expect(result.labelCheckFailed).toEqual(['issue:101']);
  });

  it('a tick where every read failed does not stamp last_label_poll_at', () => {
    // Otherwise `sched status` reports "labels last checked 30s ago" through a
    // gh outage — asserting exactly what the timestamp exists to deny — and an
    // idle fleet burns a full throttle window on a poll that learned nothing.
    const h = harness();
    h.enqueue([{ issue: 101, mode: 'full', blocked_label: 'decision-pending' }]);
    h.labelUnreachable.add(101);

    h.tick();

    expect(h.state().last_label_poll_at).toBeNull();

    // gh recovers: the next attempt is not throttled out, and now it stamps.
    h.labelUnreachable.delete(101);
    h.advance(60_000);
    h.tick();
    expect(h.state().last_label_poll_at).toBe(h.clock().toISOString());
  });

  it('label_poll_interval_ms overrides the 10-minute idle default', () => {
    const h = harness({ labelPollIntervalMs: 60_000 });
    h.enqueue([{ issue: 101, mode: 'full', blocked_label: 'decision-pending' }]);
    h.labelsByIssue.set(101, ['decision-pending']);

    h.tick();
    expect(h.labelReads).toHaveLength(1);

    h.advance(30_000);
    h.tick();
    expect(h.labelReads).toHaveLength(1); // still inside the configured window

    h.advance(31_000);
    h.tick();
    expect(h.labelReads).toHaveLength(2);
  });
});

describe('#632: ground-truth-unreachable / pr-watch-waiting dedup once per streak, not per tick', () => {
  it('AC1/AC6: three consecutive ticks against one unchanged unreachable condition produce exactly one entry, carrying ticks_persisted', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick(); // spawn

    h.unreachable.add(101);
    h.tick();
    h.tick();
    h.tick();

    const events = h.journal
      .read()
      .filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101);
    expect(events).toHaveLength(1);
    expect(events[0]?.ticks_persisted).toBe(1);
  });

  it('AC1: the condition clearing and recurring produces a second entry — dedup, not suppression', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick(); // spawn

    h.unreachable.add(101);
    h.tick();
    h.tick();
    expect(
      h.journal.read().filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101)
    ).toHaveLength(1);

    // Truth returns — the streak is over. Progress reported so the unit
    // stays healthy rather than stalling on the next check.
    h.unreachable.delete(101);
    h.setMilestone(101, 'implement', 'done');
    h.tick();

    // Fails anew — a fresh streak, reported immediately, not silenced by the
    // earlier (now-cleared) marker.
    h.unreachable.add(101);
    h.tick();

    const events = h.journal
      .read()
      .filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101);
    expect(events).toHaveLength(2);
    expect(events[1]?.ticks_persisted).toBe(1);
  });

  it('AC4: a still-unreachable streak re-announces every JOURNAL_DEDUP_REANNOUNCE_TICKS ticks, so "unreachable after N ticks" is legible from the journal', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick(); // spawn

    h.unreachable.add(101);
    // Driven off the constant, not a literal: onset journals, the rest stay
    // silent until the threshold.
    for (let i = 0; i < JOURNAL_DEDUP_REANNOUNCE_TICKS - 1; i++) h.tick();
    let events = h.journal
      .read()
      .filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101);
    expect(events).toHaveLength(1);

    h.tick(); // tick 20 — re-announcement threshold
    events = h.journal
      .read()
      .filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101);
    expect(events).toHaveLength(2);
    expect(events[1]?.ticks_persisted).toBe(JOURNAL_DEDUP_REANNOUNCE_TICKS);
  });

  it('AC2/AC6: three consecutive polls of one unchanged pr-watch-waiting condition produce exactly one entry', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);

    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.advance(200_000);
    h.tick();
    h.advance(200_000);
    h.tick();
    h.advance(200_000);
    h.tick();

    const events = h.events().filter((e) => e.event === 'pr-watch-waiting' && e.issue === 101);
    expect(events).toHaveLength(1);
    expect(events[0]?.ticks_persisted).toBe(1);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('parked');
  });

  it('AC2: the wait condition clearing and recurring produces a second pr-watch-waiting entry', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);

    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.advance(200_000);
    h.tick();
    expect(
      h.events().filter((e) => e.event === 'pr-watch-waiting' && e.issue === 101)
    ).toHaveLength(1);

    // Truth flickers back to OPEN (no longer "merged but not closed") — the
    // wait is over.
    h.setPr(55, { state: 'OPEN' });
    h.advance(200_000);
    h.tick();

    // Merged-but-not-closed again — a fresh streak.
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-08-29T12:35:00Z' });
    h.advance(200_000);
    h.tick();

    const events = h.events().filter((e) => e.event === 'pr-watch-waiting' && e.issue === 101);
    expect(events).toHaveLength(2);
    expect(events[1]?.ticks_persisted).toBe(1);
  });

  it("the dedup marker never refreshes updated_at — a stale-failed entry's 7-day reconcile window still elapses on schedule", () => {
    // Regression: an early cut of this fix bumped QueueEntry.updated_at on
    // every dedup tick (even the silent ones), which is also the clock
    // `isStaleFailedPark` reads for its 7-day window (engine.ts) — an
    // unreachable-poll streak on a stale-failed entry would have kept
    // refreshing it, making the entry look freshly-failed forever.
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.setPr(55, { state: 'OPEN', blocked: true });
    h.advance(200_000);
    h.tick(); // 101 fails, auto-merge-blocked

    // Ground truth stays unreachable for a couple of polls WITHIN the
    // reconcile window — each is dedup bookkeeping only (one journal line,
    // then silence), not a substantive change to the entry.
    h.prUnreachable.add(55);
    h.advance(200_000);
    h.tick();
    h.advance(200_000);
    h.tick();
    h.prUnreachable.delete(55);

    // Exactly 8 days after the ORIGINAL failure the window is closed —
    // unaffected by the unreachable-streak bookkeeping in between.
    h.advance(8 * 24 * 60 * 60 * 1000 - 400_000);
    h.setPr(55, { state: 'MERGED', mergedAt: '2026-09-06T13:00:00Z' });
    h.closedIssues.add(101);
    const result = h.tick();

    expect(result.staleReconciled).toEqual([]);
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('failed');
  });

  it('#633: an orphaned dispatch requeued after a restart reports the condition afresh', () => {
    // `requeueMember` resets the markers because "a requeue is a fresh
    // attempt"; `requeueOrphanedDispatches` did not, so a streak recorded
    // against the PREVIOUS dispatch silenced the new one's first occurrence
    // until the next re-announcement.
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.tick(); // spawn

    h.unreachable.add(101);
    h.tick(); // onset — journals
    h.tick(); // silent
    expect(
      h.journal.read().filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101)
    ).toHaveLength(1);
    expect(
      h.state().entries.find((e) => e.issue === 101)?.ground_truth_unreachable_ticks
    ).toBeGreaterThan(0);

    // Crash window: the slot is released but the entry is still `dispatched`
    // — the exact state `requeueOrphanedDispatches` self-heals.
    h.store.withLock((state) => ({
      state: state.slots.reduce(
        (acc, sl) =>
          sl.status === 'idle'
            ? acc
            : transitionSlot(
                transitionSlot(acc, sl.id, 'failed', {}, h.clock()),
                sl.id,
                'idle',
                {},
                h.clock()
              ),
        state
      ),
      result: null,
    }));
    h.tick(); // requeueOrphanedDispatches recovers it

    const entry = h.state().entries.find((e) => e.issue === 101);
    expect(entry?.ground_truth_unreachable_since).toBeNull();
    expect(entry?.ground_truth_unreachable_ticks).toBe(0);
    expect(entry?.pr_watch_waiting_since).toBeNull();
  });
});

describe('#776: recovery never re-dispatches a unit whose issue is closed', () => {
  /** Enqueue #101, spawn it, then park its slot in `recovering` with a dead agent. */
  function recoveringUnit() {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
    h.alive.delete(h.spawnCalls[0].pid);
    h.store.withLock((state) => {
      const slot = state.slots.find((s) => s.unit === 'issue:101');
      if (!slot) throw new Error('no slot');
      return { state: transitionSlot(state, slot.id, 'recovering', { pid: null }), result: null };
    });
    return h;
  }

  it('control: a recovering slot on an OPEN issue is respawned', () => {
    const h = recoveringUnit();
    h.tick();
    expect(h.spawnCalls).toHaveLength(2);
    expect(h.journal.read().some((e) => e.event === 'stale-closed')).toBe(false);
  });

  it('a recovering slot on a CLOSED issue is flagged stale-closed and never respawned', () => {
    const h = recoveringUnit();
    h.closedIssues.add(101);
    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
    const entry = h.state().entries.find((e) => e.issue === 101);
    expect(entry?.stale_closed_at).not.toBeNull();
    expect(h.state().slots.find((s) => s.unit === 'issue:101')?.status).toBe('recovering');
    const flagged = h.journal.read().filter((e) => e.event === 'stale-closed');
    expect(flagged).toHaveLength(1);
    expect(flagged[0].detail).toContain('sched stop --issue 101');

    // Sticky: a later poll that reads the issue as open (gh unreachable reads
    // `false`) must not re-dispatch it, and the flag is journalled once.
    h.closedIssues.delete(101);
    h.tick();
    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.journal.read().filter((e) => e.event === 'stale-closed')).toHaveLength(1);

    // sched status names it with the exact remedy.
    const warning = buildStatusReport(h.state(), h.config, 'p').warnings.find(
      (w) => w.kind === 'stale-closed'
    );
    expect(warning).toMatchObject({ issue: 101, remedy: 'sched stop --issue 101' });

    // The remedy releases the slot for good.
    h.store.withLock((state) => ({ state: stopIssue(state, 101).state, result: null }));
    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
    expect(h.state().slots.every((s) => s.status === 'idle')).toBe(true);
  });

  it('flags while PAUSED, so `sched resume` does not re-run shipped work (the incident shape)', () => {
    const h = recoveringUnit();
    h.store.withLock((state) => ({ state: setPaused(state, true), result: null }));
    h.closedIssues.add(101);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.stale_closed_at).not.toBeNull();

    h.store.withLock((state) => ({ state: setPaused(state, false), result: null }));
    h.tick();
    expect(h.spawnCalls).toHaveLength(1);
  });
});

describe('#778: no dispatch path spawns an issue that is closed on GitHub', () => {
  const flagged = (h: ReturnType<typeof harness>, issue = 101) =>
    h.state().entries.find((e) => e.issue === issue)?.stale_closed_at ?? null;
  const staleEvents = (h: ReturnType<typeof harness>) =>
    h.journal.read().filter((e) => e.event === 'stale-closed');

  /** Spawn #101, then leave its slot `assigned` with no live agent (crash between assign and spawn). */
  function assignedUnit() {
    const h = harness();
    REGISTRIES.push(h.dir);
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
    h.tick();
    h.alive.delete(h.spawnCalls[0].pid);
    h.store.withLock((state) => ({
      state: {
        ...state,
        slots: state.slots.map((sl) =>
          sl.unit === 'issue:101' ? { ...sl, status: 'assigned' as const, pid: null } : sl
        ),
      },
      result: null,
    }));
    return h;
  }

  describe('reconcileAssigned (crash-left assigned slot)', () => {
    it('control: an OPEN issue is spawned fresh', () => {
      const h = assignedUnit();
      h.tick();
      expect(h.spawnCalls).toHaveLength(2);
      expect(staleEvents(h)).toHaveLength(0);
    });

    it('a CLOSED issue is flagged, journaled once, and never spawned; the flag is sticky', () => {
      const h = assignedUnit();
      h.closedIssues.add(101);
      h.tick();
      expect(h.spawnCalls).toHaveLength(1);
      expect(flagged(h)).not.toBeNull();
      expect(h.state().slots.find((sl) => sl.unit === 'issue:101')?.status).toBe('assigned');
      // gh now reads the issue as open (or unreachable): still held, still one event.
      h.closedIssues.delete(101);
      h.tick();
      h.tick();
      expect(h.spawnCalls).toHaveLength(1);
      expect(staleEvents(h)).toHaveLength(1);
    });

    it('flags while PAUSED so `sched resume` cannot re-run shipped work', () => {
      const h = assignedUnit();
      h.store.withLock((state) => ({ state: setPaused(state, true), result: null }));
      h.closedIssues.add(101);
      h.tick();
      expect(flagged(h)).not.toBeNull();
      h.store.withLock((state) => ({ state: setPaused(state, false), result: null }));
      h.tick();
      expect(h.spawnCalls).toHaveLength(1);
    });

    it('a slot whose agent is still alive is re-attached, not flagged or killed', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
      h.tick();
      h.store.withLock((state) => ({
        state: {
          ...state,
          slots: state.slots.map((sl) =>
            sl.unit === 'issue:101' ? { ...sl, status: 'assigned' as const } : sl
          ),
        },
        result: null,
      }));
      h.closedIssues.add(101);
      h.tick();
      expect(h.spawnCalls).toHaveLength(1);
      expect(h.killedPids).toHaveLength(0);
    });
  });

  describe('queued / classified entries closed while waiting', () => {
    it('control: an open queued entry dispatches', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
      h.tick();
      expect(h.spawnCalls).toHaveLength(1);
    });

    it('a closed queued entry is flagged and not dispatched, and the next entry still is', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      h.enqueue([
        { issue: 101, mode: 'full', tier: 'mechanical' },
        { issue: 102, mode: 'full', tier: 'mechanical' },
      ]);
      h.closedIssues.add(101);
      h.tick();
      expect(flagged(h)).not.toBeNull();
      expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('queued');
      expect(h.spawnCalls).toHaveLength(1);
      expect(h.state().slots.some((sl) => sl.unit === 'issue:102')).toBe(true);
      expect(h.state().slots.some((sl) => sl.unit === 'issue:101')).toBe(false);
      // Sticky: reading open afterwards does not dispatch it; excluded without re-reads.
      h.closedIssues.delete(101);
      h.tick();
      expect(h.state().slots.some((sl) => sl.unit === 'issue:101')).toBe(false);
      expect(staleEvents(h)).toHaveLength(1);
    });

    it('a closed classified entry is not dispatched', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
      h.store.withLock((state) => ({
        state: transitionIssue(state, 101, 'classified', {}, h.clock()),
        result: null,
      }));
      h.closedIssues.add(101);
      h.tick();
      expect(h.spawnCalls).toHaveLength(0);
      expect(flagged(h)).not.toBeNull();
    });

    it('a paused fleet reads nothing', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
      h.store.withLock((state) => ({ state: setPaused(state, true), result: null }));
      const reads: number[] = [];
      const real = h.deps.groundTruth.issueClosed;
      h.deps.groundTruth.issueClosed = (i) => {
        reads.push(i);
        return real(i);
      };
      h.tick();
      expect(reads).toEqual([]);
    });

    it('gh unreachable reads as "not closed": the unit is NOT flagged (no work lost on a blip)', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
      // issueClosed is false when gh is unreachable — modeled by the default fake.
      h.tick();
      expect(flagged(h)).toBeNull();
      expect(h.spawnCalls).toHaveLength(1);
    });
  });

  describe('requeueOrphanedDispatches', () => {
    /** Entry `dispatched` with its slot gone — the crash window the requeue self-heals. */
    function orphan(h: ReturnType<typeof harness>) {
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
      h.store.withLock((state) => {
        let next = transitionIssue(state, 101, 'classified', {}, h.clock());
        next = transitionIssue(next, 101, 'dispatched', {}, h.clock());
        return { state: next, result: null };
      });
    }

    it('control: an orphan on an OPEN issue is requeued and re-dispatched', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      orphan(h);
      h.tick();
      expect(h.spawnCalls).toHaveLength(1);
    });

    it('an orphan on a CLOSED issue is requeued but flagged, never re-dispatched', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      orphan(h);
      h.closedIssues.add(101);
      h.tick();
      expect(h.spawnCalls).toHaveLength(0);
      expect(flagged(h)).not.toBeNull();
      // The flag survives the requeue rail: an open/unreachable read cannot free it.
      h.closedIssues.delete(101);
      h.tick();
      expect(h.spawnCalls).toHaveLength(0);
    });

    it('an already-flagged orphan keeps its flag through the requeue', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      orphan(h);
      h.store.withLock((state) => ({
        state: patchEntry(state, 101, { stale_closed_at: h.clock().toISOString() }),
        result: null,
      }));
      h.tick();
      expect(flagged(h)).not.toBeNull();
      expect(h.spawnCalls).toHaveLength(0);
    });
  });

  describe('requeueMember edge (recovering slot still holds the unit)', () => {
    it('keeps the flag while a recovering slot holds issue:N; clears it otherwise', () => {
      const h = harness();
      REGISTRIES.push(h.dir);
      h.enqueue([{ issue: 101, mode: 'full', tier: 'mechanical' }]);
      h.tick();
      h.store.withLock((state) => {
        const slot = state.slots.find((sl) => sl.unit === 'issue:101');
        if (!slot) throw new Error('no slot');
        const rec = transitionSlot(state, slot.id, 'recovering', { pid: null });
        return {
          state: patchEntry(rec, 101, { stale_closed_at: h.clock().toISOString() }),
          result: null,
        };
      });
      const held = h.store.withLock((state) => ({
        state: requeueMember(state, 101, { mode: 'full', batch: null }, 'r', h.clock()).state,
        result: null,
      }));
      expect(held).toBeNull();
      expect(flagged(h)).not.toBeNull();
      // No slot holding it -> a requeue is a fresh attempt and clears the flag.
      const bare = patchEntry(
        { ...h.state(), slots: h.state().slots.map((sl) => ({ ...sl, unit: null })) },
        101,
        { stale_closed_at: h.clock().toISOString() }
      );
      const cleared = requeueMember(bare, 101, { mode: 'full', batch: null }, 'r', h.clock()).state;
      expect(cleared.entries.find((e) => e.issue === 101)?.stale_closed_at).toBeNull();
    });
  });
});

describe('#890: slot worktree paths use the project root (worktreesDirFor)', () => {
  function requeuedMemberSeed(h: ReturnType<typeof harness>) {
    h.enqueue([
      { issue: 900, mode: 'slot', batch: 'b-890', anchor: 899, base_branch: 'develop' },
      { issue: 890, mode: 'full', tier: 'mid' },
    ]);
    h.store.withLock((state) => ({
      state: {
        ...state,
        entries: state.entries.map((e) =>
          e.issue === 890
            ? {
                ...e,
                failure_evidence: {
                  batch: 'b-890',
                  reason: 'suite-red-after-fix',
                  failing_tests: [],
                  attribution: 'overlap' as const,
                  reverted_commits: [],
                  branch: 'batch/b-890-m1-890',
                  at: new Date().toISOString(),
                },
              }
            : e
        ),
      },
      result: null,
    }));
    const seen: string[] = [];
    h.deps.resumeSeeder = (_issue, seed) => {
      seen.push(seed.worktree);
      return { ok: true, run: 'r-890' };
    };
    return seen;
  }

  it('nested layout: the slot worktree lands under <project root>/worktrees', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-nested-'));
    REGISTRIES.push(project);
    fs.mkdirSync(path.join(project, '.dossier'));
    const checkout = path.join(project, 'main');
    fs.mkdirSync(checkout);
    h.deps.repoDir = checkout;
    const seen = requeuedMemberSeed(h);
    h.tick();
    expect(seen).toEqual([path.join(project, 'worktrees', 'batch-b-890-m1-890')]);
  });

  it('flat layout: unchanged (<repoDir>/worktrees)', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    const seen = requeuedMemberSeed(h);
    h.tick();
    expect(seen).toEqual([path.join(h.dir, 'worktrees', 'batch-b-890-m1-890')]);
  });
});

describe('#637: ground-truth-unreachable streak identity is the condition, not just presence', () => {
  const gtEvents = (h: ReturnType<typeof harness>) =>
    h.journal.read().filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101);

  function seedMarker(h: ReturnType<typeof harness>, condition: string | null): void {
    h.store.withLock((state) => ({
      state: {
        ...state,
        entries: state.entries.map((e) =>
          e.issue === 101
            ? {
                ...e,
                ground_truth_unreachable_since: h.clock().toISOString(),
                ground_truth_unreachable_ticks: 3,
                ground_truth_unreachable_condition: condition,
              }
            : e
        ),
      },
      result: undefined,
    }));
  }

  it('AC1/AC4/AC6: a different condition key on the same unit starts a new streak and journals at once, carrying the key', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    // A streak of ANOTHER flavour is live for this unit (three ticks in).
    seedMarker(h, 'poll-unreachable');

    h.prUnreachable.add(55);
    h.advance(200_000);
    h.tick();

    const events = gtEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0]?.condition).toBe('pr-watch-paused');
    expect(events[0]?.ticks_persisted).toBe(1);
    const entry = h.state().entries.find((e) => e.issue === 101);
    expect(entry?.ground_truth_unreachable_condition).toBe('pr-watch-paused');
    expect(entry?.ground_truth_unreachable_ticks).toBe(1);
  });

  it('AC2/AC3: an unchanged condition key still dedups; the key is stable, not the interpolated detail', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    seedMarker(h, 'pr-watch-paused');

    h.prUnreachable.add(55);
    for (let i = 0; i < 3; i++) {
      h.advance(200_000);
      h.tick();
    }

    // Marker was already mid-streak (ticks=3) on the SAME key: silent, counting on.
    expect(gtEvents(h)).toHaveLength(0);
    expect(h.state().entries.find((e) => e.issue === 101)?.ground_truth_unreachable_ticks).toBe(6);
  });

  it('AC5: the condition key is cleared with the other markers when truth answers', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    parkUnit(h, 101, 55);
    h.prUnreachable.add(55);
    h.advance(200_000);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.ground_truth_unreachable_condition).toBe(
      'pr-watch-paused'
    );

    h.prUnreachable.delete(55);
    h.setPr(55, { state: 'OPEN' });
    h.advance(200_000);
    h.tick();
    const entry = h.state().entries.find((e) => e.issue === 101);
    expect(entry?.ground_truth_unreachable_condition).toBeNull();
    expect(entry?.ground_truth_unreachable_since).toBeNull();
  });
});

describe('#636: runTeardownFor dedups its ground-truth-unreachable journal', () => {
  function mergedAwaitingTeardown(h: ReturnType<typeof harness>, issue: number, pr: number): void {
    parkUnit(h, issue, pr);
    h.setPr(pr, { state: 'MERGED', mergedAt: '2026-08-29T12:30:00Z' });
    h.closedIssues.add(issue);
    h.setupUnreachable.add(issue);
    h.advance(200_000);
  }
  const events = (h: ReturnType<typeof harness>) =>
    h.journal.read().filter((e) => e.event === 'ground-truth-unreachable' && e.issue === 101);

  it('AC1/AC4: three ticks against one unreachable setupInfo produce exactly one entry; recovery clears the marker and a new failure would report afresh', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    mergedAwaitingTeardown(h, 101, 55);

    h.tick();
    h.advance(1000);
    h.tick();
    h.advance(1000);
    h.tick();

    expect(events(h)).toHaveLength(1);
    expect(events(h)[0]?.condition).toBe('teardown-paused');
    expect(events(h)[0]?.ticks_persisted).toBe(1);
    const mid = h.state().entries.find((e) => e.issue === 101);
    expect(mid?.cleanup).toBeNull();
    expect(mid?.ground_truth_unreachable_ticks).toBe(3);

    // AC3: the marker write never bumped updated_at.
    const before = mid?.updated_at;
    h.advance(1000);
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.updated_at).toBe(before);

    // Recovery: setupInfo answers, teardown runs, the marker is cleared.
    h.setupUnreachable.delete(101);
    h.setupInfos.set(101, { worktree: h.wt('wt-101'), poolClaimed: false, branch: 'f/101' });
    h.setTeardownScript(removingTeardown(h.wt('wt-101')));
    h.advance(1000);
    h.tick();
    const after = h.state().entries.find((e) => e.issue === 101);
    expect(after?.cleanup).toBe('done');
    expect(after?.ground_truth_unreachable_since).toBeNull();
    expect(after?.ground_truth_unreachable_ticks).toBe(0);
    expect(after?.ground_truth_unreachable_condition).toBeNull();
  });

  it('AC1: re-announces every JOURNAL_DEDUP_REANNOUNCE_TICKS ticks while the outage persists', () => {
    const h = harness();
    REGISTRIES.push(h.dir);
    mergedAwaitingTeardown(h, 101, 55);
    for (let i = 0; i < JOURNAL_DEDUP_REANNOUNCE_TICKS; i++) {
      h.tick();
      h.advance(1000);
    }
    expect(events(h)).toHaveLength(2);
    expect(events(h)[1]?.ticks_persisted).toBe(JOURNAL_DEDUP_REANNOUNCE_TICKS);
  });
});

describe('#638: advanceStreak is the one streak step', () => {
  const now = new Date('2026-09-29T10:00:00.000Z');
  it('starts a streak on null since or a changed identity, counts otherwise, announces on the window', () => {
    expect(advanceStreak({ since: null, ticks: 0 }, false, now)).toEqual({
      since: now.toISOString(),
      ticks: 1,
      announce: true,
    });
    const prior = { since: '2026-09-29T09:00:00.000Z', ticks: 4 };
    expect(advanceStreak(prior, false, now)).toEqual({
      since: prior.since,
      ticks: 5,
      announce: false,
    });
    expect(advanceStreak(prior, true, now)).toEqual({
      since: now.toISOString(),
      ticks: 1,
      announce: true,
    });
    const atWindow = advanceStreak(
      { since: prior.since, ticks: JOURNAL_DEDUP_REANNOUNCE_TICKS - 1 },
      false,
      now
    );
    expect(atWindow.announce).toBe(true);
    expect(atWindow.since).toBe(prior.since);
  });
});

describe('graceful stop (#1301): a stopping tick starts no new dispatch or batch pass', () => {
  it('dispatches nothing and skips the batch pass while stopRequested() is true; the next engine does it', () => {
    const h = harness({ maxSlots: 2 });
    REGISTRIES.push(h.dir);
    let batchExecCalls = 0;
    let suiteCalls = 0;
    h.deps.batchExec = () => {
      batchExecCalls++;
      return null;
    };
    h.deps.runBatchSuite = () => {
      suiteCalls++;
      return { ok: true, failing: [] };
    };
    // `runBatchCapability` is read only when the batch pass builds its deps.
    let batchPasses = 0;
    Object.defineProperty(h.deps, 'runBatchCapability', {
      configurable: true,
      get: () => {
        batchPasses++;
        return undefined;
      },
    });
    let stopping = true;
    h.deps.stopRequested = () => stopping;
    h.enqueue([{ issue: 101, mode: 'full', tier: 'mid' }]);
    h.enqueue([{ issue: 102, mode: 'slot', batch: 'b1', tier: 'mid' }]);

    const stopped = h.tick();

    expect(stopped.spawned).toEqual([]);
    expect(h.spawnCalls).toHaveLength(0);
    expect(batchExecCalls).toBe(0);
    expect(suiteCalls).toBe(0);
    expect(batchPasses).toBe(0);
    // The deferral is journaled once per tick, so it is not mistaken for an idle tick.
    const deferred = h.journal.read().filter((e) => e.event === 'engine-stop-deferred');
    expect(deferred).toHaveLength(1);
    expect(deferred[0].detail).toContain('stop requested: skipped report-agent dispatch');
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('queued');
    expect(h.state().batches.find((b) => b.id === 'b1')?.status).toBe('ready');

    // A fresh (not stopping) engine picks the same work up.
    stopping = false;
    h.tick();
    expect(h.state().entries.find((e) => e.issue === 101)?.status).toBe('dispatched');
    expect(batchPasses).toBe(1);
    expect(h.journal.read().filter((e) => e.event === 'engine-stop-deferred')).toHaveLength(1);
  });
});
