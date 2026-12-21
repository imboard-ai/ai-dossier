import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { CapabilityGateContext } from '@ai-dossier/sched';
import {
  IN_FLIGHT_RUN_FILES,
  inFlightDir,
  Journal,
  listInFlight,
  readInFlight,
  SchedStore,
  takeInFlight,
  writeInFlight,
} from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { batchGateVars, createBatchSuiteRunner, gateContextHash } from '../batch-suite-runner';
import { spawnCapRun } from '../cap-envelope';
import { launchTrackedCapRun } from '../cap-run-tracked';
import { buildEngineDeps, createBatchCapabilityRunner } from '../commands/sched';
import { readGateIdentity } from '../gate-identity';
import { CLI_DIST, expectBuiltCliFresh } from './helpers/built-cli';

/**
 * #1303: the batch capability runner as `sched start` wires it (in-flight
 * registry + journal), against a real git worktree and a fake `ai-dossier` on
 * PATH that logs each launch, optionally runs `$root/during`, and reports
 * `$root/outcome` (default `ok`).
 */
describe.skipIf(process.platform === 'win32')('gate lifecycle and checkpoints (#1303)', () => {
  const CAP = 'typecheck.run';
  let root: string;
  let worktree: string;
  let inFlight: string;
  let journal: Journal;
  let originalPath: string | undefined;

  const CTX: CapabilityGateContext = {
    batchId: 'b1',
    integrationRef: 'batch/b1',
    forkPoint: 'f'.repeat(40),
    issue: 42,
    resumable: true,
  };

  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: worktree,
      encoding: 'utf8',
    }).trim();
  const launches = () => {
    const file = path.join(root, 'launches');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0;
  };
  const manifest = (command: string) => {
    const dir = path.join(worktree, '.dossier', 'automation');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.yaml'),
      [
        'version: 1',
        'capabilities:',
        ...[CAP, 'gate.batch'].flatMap((id) => [
          `  ${id}:`,
          `    command: ${command}`,
          '    lifecycle: active',
        ]),
        '',
      ].join('\n')
    );
  };
  /** A fresh runner per call: nothing carries over in memory, as after a restart. */
  const run = (ctx: CapabilityGateContext = CTX, timeoutMs = 30_000) =>
    createBatchCapabilityRunner({ timeoutMs, inFlightDir: inFlight, journal })(worktree, CAP, ctx);
  const events = () => journal.read().map((e) => e.event);
  const last = (event: string) =>
    journal
      .read()
      .filter((e) => e.event === event)
      .at(-1);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-lifecycle-'));
    worktree = path.join(root, 'wt');
    const stateDir = path.join(root, 'state');
    inFlight = inFlightDir(stateDir);
    journal = new Journal(stateDir);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(worktree);
    fs.mkdirSync(bin);
    git('init', '-q');
    manifest('make typecheck');
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-qm', 'x');
    fs.writeFileSync(
      path.join(bin, 'ai-dossier'),
      [
        '#!/bin/sh',
        `echo "$3" >> "${root}/launches"`,
        `[ -e "${root}/during" ] && . "${root}/during"`,
        `outcome=$(cat "${root}/outcome" 2>/dev/null || echo ok)`,
        'code=0; [ "$outcome" = ok ] || code=1',
        `printf '{"cap_envelope":1,"capability":"%s","outcome":"%s","exit_code":%s,"duration_ms":7}\\n' "$3" "$outcome" "$code" > "$DOSSIER_CAP_ENVELOPE_FILE"`,
        'exit $code',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    originalPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ''}`;
  });
  afterEach(() => {
    process.env.PATH = originalPath;
    for (const { record } of listInFlight(inFlight)) {
      try {
        process.kill(-record.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('journals launch and finish with the full record, then reuses the pass on the same state', () => {
    expect(run().outcome).toBe('ok');
    const common = {
      unit: 'batch:b1',
      issue: 42,
      capability: CAP,
      cwd: worktree,
      launcher_pid: process.pid,
      head: git('rev-parse', 'HEAD'),
    };
    expect(events()).toEqual(['gate-launched', 'gate-finished']);
    expect(last('gate-launched')).toMatchObject({ ...common, outcome: null });
    expect(last('gate-finished')).toMatchObject({
      ...common,
      outcome: 'ok',
      tree: 'clean',
      duration_ms: 7,
      pid: last('gate-launched')?.pid,
      started_at: last('gate-launched')?.started_at,
    });
    expect(typeof last('gate-finished')?.pid).toBe('number');

    expect(run()).toMatchObject({ outcome: 'ok', durationMs: 7 });
    expect(run().outcome).toBe('ok'); // a third engine, too
    expect(launches()).toBe(1);
    expect(events()).toEqual(['gate-launched', 'gate-finished', 'gate-reused', 'gate-reused']);
    expect(last('gate-reused')).toMatchObject({ ...common, outcome: 'ok' });
  });

  it.each<[string, () => void, string]>([
    ['a new HEAD', () => git('commit', '-q', '--allow-empty', '-m', 'y'), 'head-changed'],
    [
      'an uncommitted edit',
      () => fs.writeFileSync(path.join(worktree, 'a.txt'), 'two\n'),
      'tree-changed',
    ],
    ['an untracked file', () => fs.writeFileSync(path.join(worktree, 'b.txt'), ''), 'tree-changed'],
  ])('%s re-runs the step', (_label, change, reason) => {
    run();
    change();
    expect(run().outcome).toBe('ok');
    expect(launches()).toBe(2);
    expect(last('gate-launched')?.detail).toContain(`recorded result not reusable: ${reason}`);
  });

  it('a changed command re-runs the step even when git does not see the manifest change', () => {
    // An ignored manifest: HEAD and the tree fingerprint stay the same, only the command differs.
    git('rm', '-rq', '--cached', '.dossier');
    fs.writeFileSync(path.join(worktree, '.gitignore'), '.dossier/\n');
    git('add', '-A');
    git('commit', '-qm', 'untrack the manifest');
    run();
    manifest('make typecheck-everything');
    run();
    expect(launches()).toBe(2);
    expect(last('gate-launched')?.detail).toContain('capability-changed');
  });

  it('another member, another fork point, or an operator recheck never reuses the result', () => {
    run();
    run({ ...CTX, issue: 43 });
    run({ ...CTX, issue: 43, forkPoint: 'e'.repeat(40) });
    run({ batchId: 'b1', issue: 42 });
    expect(launches()).toBe(4);
    // Without a fork point the checked diff is unknown, whatever the caller claims.
    const { forkPoint: _, ...noFork } = CTX;
    run(noFork);
    run(noFork);
    expect(launches()).toBe(6);
  });

  it('only a pass is reused: a failure re-runs and supersedes the earlier pass', () => {
    run();
    fs.writeFileSync(path.join(root, 'outcome'), 'task-failed');
    expect(run({ ...CTX, resumable: false }).outcome).toBe('task-failed');
    expect(last('gate-finished')).toMatchObject({
      outcome: 'task-failed',
      detail: expect.stringContaining('exit 1, signal none'),
    });
    fs.rmSync(path.join(root, 'outcome'));
    expect(run().outcome).toBe('ok');
    expect(launches()).toBe(3);
  });

  it.each([
    ['the worktree', `echo edited > a.txt`, 'tree-changed', 'tree'],
    [
      'HEAD',
      `git -c user.email=t@t -c user.name=t commit -q --allow-empty -m moved`,
      'head-changed',
      'head',
    ],
  ])('a pass during which %s changed vouches for neither state', (_l, script, reason, field) => {
    fs.writeFileSync(path.join(root, 'during'), `${script}\n`);
    expect(run().outcome).toBe('automation-broken');
    expect(last('gate-finished')).toMatchObject({ outcome: 'no-verdict', [field]: null });
    expect(last('gate-finished')?.detail).toContain(reason);
    fs.rmSync(path.join(root, 'during'));
    run();
    expect(launches()).toBe(2);
  });

  it('journals a timeout, and does not reuse anything after it', { timeout: 30_000 }, () => {
    run();
    fs.writeFileSync(path.join(root, 'during'), 'sleep 60\n');
    expect(run({ ...CTX, resumable: false }, 800).outcome).toBe('automation-broken');
    expect(events().slice(-2)).toEqual(['gate-launched', 'gate-timeout']);
    fs.rmSync(path.join(root, 'during'));
    run();
    expect(launches()).toBe(3);
  });

  it('refuses an untracked gate when the in-flight record cannot be written', () => {
    const real = fs.renameSync;
    // The record is written tmp + rename; break only that rename.
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).startsWith(inFlight)) throw new Error('disk full');
      return real(from, to);
    }) as typeof fs.renameSync;
    try {
      expect(run().outcome).toBe('automation-broken');
    } finally {
      fs.renameSync = real;
    }
    expect(events()).toEqual(['gate-finished']);
    expect(last('gate-finished')?.reason).toBe('launch-failed');
    expect(launches()).toBe(0);
  });

  it('a gate that dies without a verdict says how, before its logs are deleted', () => {
    fs.writeFileSync(path.join(root, 'during'), 'kill -KILL $$\n');
    expect(run().outcome).toBe('automation-broken');
    expect(last('gate-finished')).toMatchObject({
      outcome: 'no-verdict',
      detail: expect.stringContaining('signal SIGKILL'),
    });
  });

  it('a gate that cannot be started is journaled', () => {
    const missing = path.join(root, 'gone');
    const runner = createBatchCapabilityRunner({ inFlightDir: inFlight, journal });
    expect(runner(missing, CAP, CTX).outcome).toBe('automation-broken');
    expect(events()).toEqual(['gate-finished']);
    expect(last('gate-finished')).toMatchObject({
      reason: 'launch-failed',
      outcome: 'no-verdict',
      capability: CAP,
      cwd: missing,
    });
  });

  it('names the cause when the uncommitted state cannot be established, and never reuses it', () => {
    git('update-index', '--skip-worktree', 'a.txt');
    run();
    expect(last('gate-finished')).toMatchObject({
      tree: null,
      detail: expect.stringContaining('hidden-index-flags'),
    });
    run();
    expect(launches()).toBe(2);
    expect(last('gate-launched')?.detail).toContain('not-ok');
  });

  const statusFile = (record: { run_dir: string }) =>
    path.join(record.run_dir, IN_FLIGHT_RUN_FILES.status);

  /** Stand in for an engine that launched the gate and died. */
  const orphan = (
    wait: boolean,
    context_hash = gateContextHash(batchGateVars(CTX)),
    capability = CAP
  ) => {
    const launched = launchTrackedCapRun(capability, worktree, {
      timeoutMs: 30_000,
      inFlightDir: inFlight,
      ...readGateIdentity(capability, worktree),
      context_hash,
    });
    if ('error' in launched) throw launched.error;
    const status = statusFile(launched.record);
    for (let i = 0; wait && i < 100 && !fs.existsSync(status); i++) execFileSync('sleep', ['0.1']);
    if (wait && !fs.existsSync(status)) throw new Error(`no status after 10 s: ${status}`);
    return launched.record;
  };
  const suiteContext = (baseRef: string) =>
    gateContextHash({ DOSSIER_BATCH_ID: 'b1', DOSSIER_BATCH_BASE: baseRef });

  it('an unreadable record cannot be overwritten by a second launcher', () => {
    const record = orphan(true);
    const file = fs.readdirSync(inFlight).find((name) => name.endsWith('.json'));
    if (!file) throw new Error('Missing gate record');
    const target = path.join(inFlight, file);
    const original = fs.readFileSync(target, 'utf8');
    const read = fs.readFileSync;
    fs.readFileSync = ((...args: Parameters<typeof read>) => {
      if (args[0] === target) throw new Error('permission denied');
      return read(...args);
    }) as typeof read;
    syncBuiltinESMExports();
    try {
      expect(run().outcome).toBe('automation-broken');
    } finally {
      fs.readFileSync = read;
      syncBuiltinESMExports();
    }
    expect(launches()).toBe(1);
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
    expect(readInFlight(inFlight, worktree, CAP)?.pid).toBe(record.pid);
  });

  it('journals adoption of a live gate', () => {
    fs.writeFileSync(path.join(root, 'during'), 'sleep 1\n');
    const { pid } = orphan(false);
    run();
    expect(events()).toEqual(['gate-adopted', 'gate-finished']);
    expect(last('gate-adopted')).toMatchObject({ reason: 'live', pid });
  });

  it('journals adoption of a finished gate, which beats an older checkpoint', () => {
    run();
    const { pid } = orphan(true);
    run();
    expect(launches()).toBe(2);
    expect(last('gate-adopted')).toMatchObject({ reason: 'finished', pid });
    expect(last('gate-finished')?.pid).toBe(pid);
    expect(events()).not.toContain('gate-reused');
  });

  it.each<[string, () => void, string]>([
    [
      'the worktree was edited',
      () => fs.writeFileSync(path.join(worktree, 'a.txt'), 'two\n'),
      'tree-changed',
    ],
    [
      'the worktree state became unknowable',
      () => git('update-index', '--assume-unchanged', 'a.txt'),
      'tree-unknown',
    ],
    ['HEAD moved', () => git('commit', '-q', '--allow-empty', '-m', 'y'), 'head-changed'],
  ])('discards a finished, unconsumed gate when %s, keeping its verdict on record', (_l, change, reason) => {
    fs.writeFileSync(path.join(root, 'outcome'), 'task-failed');
    orphan(true);
    fs.rmSync(path.join(root, 'outcome'));
    change();
    run();
    expect(launches()).toBe(2);
    expect(events()).toEqual(['gate-discarded', 'gate-launched', 'gate-finished']);
    expect(last('gate-discarded')).toMatchObject({ reason, outcome: 'task-failed' });
    expect(last('gate-discarded')?.detail).toContain('launched against HEAD');
  });

  it('discards a finished gate whose worktree state was already unknown at launch', () => {
    git('update-index', '--assume-unchanged', 'a.txt');
    orphan(true);
    run();
    expect(launches()).toBe(2);
    expect(last('gate-discarded')?.reason).toBe('tree-unknown');
  });

  it.each([
    '141',
    '0truncated',
  ])('#1390 ignores a green envelope with wrapper status %s', (status) => {
    const record = orphan(true);
    fs.writeFileSync(statusFile(record), status);
    expect(run().outcome).toBe('automation-broken');
    expect(launches()).toBe(1);
    expect(last('gate-finished')?.outcome).toBe('no-verdict');
    expect(run().outcome).toBe('ok');
    expect(launches()).toBe(2);
  });

  it('rechecks a legacy HEAD-only result that cannot attest the tested tree', () => {
    const { tree: _t, capability_hash: _c, context_hash: _x, ...older } = orphan(true);
    writeInFlight(inFlight, older);
    run();
    expect(launches()).toBe(2);
    expect(last('gate-discarded')?.reason).toBe('tree-unknown');
  });

  it('discards a finished gate that ran with other batch variables', () => {
    orphan(true, 'another-context');
    run();
    expect(launches()).toBe(2);
    expect(last('gate-discarded')?.reason).toBe('context-changed');
  });

  it('discards a finished gate whose start lies in the future', () => {
    const record = orphan(true);
    const started_at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    writeInFlight(inFlight, { ...record, started_at });
    run();
    expect(launches()).toBe(2);
    expect(last('gate-discarded')?.reason).toBe('expired');
  });

  it('a live gate is waited for, then discarded when the worktree changed under it', () => {
    fs.writeFileSync(path.join(root, 'during'), 'sleep 1; echo edited > a.txt\n');
    orphan(false);
    run();
    expect(events()).toEqual(['gate-adopted', 'gate-discarded', 'gate-launched', 'gate-finished']);
    expect(last('gate-discarded')).toMatchObject({ reason: 'tree-changed', outcome: 'ok' });
  });

  it('`sched start` wires the journal in: its engine resumes from a recorded pass', () => {
    const engine = () => {
      const store = new SchedStore(path.dirname(inFlight), path.join(root, 'user-config.json'));
      return buildEngineDeps({
        store,
        journal: new Journal(store.dir),
        anchorRepo: undefined,
        getTickConfig: () => ({}) as never,
        repoDir: worktree,
      });
    };
    expect(engine().runBatchCapability?.(worktree, CAP, CTX).outcome).toBe('ok');
    expect(engine().runBatchCapability?.(worktree, CAP, CTX).outcome).toBe('ok');
    expect(launches()).toBe(1);
    expect(events()).toEqual(['gate-launched', 'gate-finished', 'gate-reused']);
  });

  it('a finished batch gate for another base is discarded, one for the same base is adopted', () => {
    const suite = createBatchSuiteRunner({} as never, { inFlightDir: inFlight, journal });
    const ctx = { batchId: 'b1', baseRef: 'origin/main' };
    orphan(true, suiteContext('origin/main'), 'gate.batch');
    expect(suite(worktree, ctx).ok).toBe(true);
    expect(launches()).toBe(1);
    orphan(true, suiteContext('origin/release'), 'gate.batch');
    expect(suite(worktree, ctx).ok).toBe(true);
    expect(launches()).toBe(3);
    expect(last('gate-discarded')?.reason).toBe('context-changed');
  });

  it('the batch suite gate is journaled but always runs', () => {
    const suite = createBatchSuiteRunner({} as never, { inFlightDir: inFlight, journal });
    const ctx = { batchId: 'b1', baseRef: 'origin/main' };
    expect(suite(worktree, ctx).ok).toBe(true);
    expect(suite(worktree, ctx).ok).toBe(true);
    expect(launches()).toBe(2);
    expect(last('gate-finished')).toMatchObject({ unit: 'batch:b1', capability: 'gate.batch' });
  });

  describe('a finished gate whose launcher is still alive (#1314)', () => {
    const children: ChildProcess[] = [];
    afterEach(() => {
      for (const child of children.splice(0)) child.kill('SIGKILL');
    });
    /** A process that stays alive and never consumes anything. */
    const hungPid = () => {
      const child = spawn('sleep', ['60'], { stdio: 'ignore' });
      children.push(child);
      return child.pid as number;
    };
    /** A run launched by that process, finished unless `wait` is false. */
    const hungOrphan = (wait = true, ...args: [context?: string, capability?: string]) => {
      const record = { ...orphan(wait, ...args), launcher_pid: hungPid() };
      writeInFlight(inFlight, record);
      return record;
    };
    /** The next gate runs until somebody waits on it, so it is adopted live however slow the host. */
    const runUntilWaitedOn = () =>
      fs.writeFileSync(
        path.join(root, 'during'),
        `while ! grep -q waiter_pid "${inFlight}"/*.json; do sleep 0.05; done\n`
      );
    const setOutcome = (value: string) => fs.writeFileSync(path.join(root, 'outcome'), value);
    const WAIT = { timeout: 10_000, interval: 50 };

    it('is adopted once; the next attempt on the same state launches', () => {
      setOutcome('automation-broken');
      const { pid } = hungOrphan();
      expect(run().outcome).toBe('automation-broken');
      expect(launches()).toBe(1);
      expect(last('gate-adopted')).toMatchObject({
        reason: 'finished',
        pid,
        detail: expect.stringContaining(`adopted by pid ${process.pid}`),
      });
      expect(listInFlight(inFlight)).toEqual([]);

      setOutcome('ok'); // the operator fixed the cause outside the worktree
      expect(run().outcome).toBe('ok');
      expect(launches()).toBe(2);
      expect(events()).toEqual(['gate-adopted', 'gate-finished', 'gate-launched', 'gate-finished']);
    });

    it('a batch suite blocked on it runs again on the next attempt', () => {
      setOutcome('automation-broken');
      const baseRef = 'origin/main';
      hungOrphan(true, suiteContext(baseRef), 'gate.batch');
      const gates = () => journal.read().filter((e) => e.capability === 'gate.batch');
      const suite = createBatchSuiteRunner({} as never, { inFlightDir: inFlight, journal });

      suite(worktree, { batchId: 'b1', baseRef });
      expect(gates().map((e) => e.event)).toEqual(['gate-adopted', 'gate-finished']);
      setOutcome('ok');
      expect(suite(worktree, { batchId: 'b1', baseRef }).ok).toBe(true);
      expect(gates().map((e) => e.event)).toEqual([
        'gate-adopted',
        'gate-finished',
        'gate-launched',
        'gate-finished',
      ]);
    });

    it('a gate adopted while it was still running is not adopted again either', () => {
      runUntilWaitedOn();
      setOutcome('task-failed');
      const record = hungOrphan(false);
      expect(run().outcome).toBe('task-failed');
      expect(last('gate-adopted')?.reason).toBe('live');
      expect(launches()).toBe(1);
      fs.rmSync(path.join(root, 'during'));
      expect(fs.existsSync(statusFile(record))).toBe(true);
      expect(run().outcome).toBe('task-failed');
      expect(launches()).toBe(2);
    });

    it('a legacy HEAD-only record cannot vouch for a hung launcher’s tree', () => {
      setOutcome('task-failed');
      const { tree: _t, capability_hash: _c, context_hash: _x, ...older } = hungOrphan();
      writeInFlight(inFlight, older);
      run();
      expect(last('gate-discarded')?.reason).toBe('tree-unknown');
      run();
      expect(launches()).toBe(3);
    });

    it('a discarded one keeps its run directory for the launcher', () => {
      const record = hungOrphan();
      git('commit', '-q', '--allow-empty', '-m', 'y');
      run();
      expect(last('gate-discarded')?.reason).toBe('head-changed');
      expect(launches()).toBe(2);
      expect(fs.existsSync(statusFile(record))).toBe(true);
    });

    it('an adopter that dies before using the result does not adopt it again', () => {
      hungOrphan(true, 'none'); // as launched without batch variables, like the adopter below
      const gate = {
        journal: {
          append: () => {
            throw new Error('died');
          },
        },
      };
      const opts = { timeoutMs: 30_000, inFlightDir: inFlight, gate };
      expect(() => spawnCapRun(CAP, worktree, opts)).toThrow('died');
      expect(launches()).toBe(1);
      expect(run().outcome).toBe('ok');
      expect(launches()).toBe(2);
      expect(events()).toEqual(['gate-launched', 'gate-finished']);
    });

    /** Run a gate, and `interfere` once right after it has read the in-flight record. */
    const raceAfterRead = (interfere: () => void) => {
      const real = fs.existsSync;
      // sched imports `node:fs` as a namespace: a patch shows there only once synced.
      const patch = (fn: typeof fs.existsSync) => {
        fs.existsSync = fn;
        syncBuiltinESMExports();
      };
      let raced = false;
      patch((file) => {
        if (!String(file).endsWith(`${path.sep}status`)) return real(file);
        const finished = real(file);
        patch(real);
        raced = true;
        interfere();
        return finished;
      });
      try {
        run({ ...CTX, resumable: false });
      } finally {
        patch(real);
      }
      expect(raced).toBe(true);
    };

    it('fails closed on an unmovable record instead of retrying forever', () => {
      hungOrphan();
      const real = fs.renameSync;
      let attempts = 0;
      fs.renameSync = ((from, to) => {
        if (String(from).startsWith(inFlight) && ++attempts === 1) throw new Error('read only');
        real(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      try {
        expect(run({ ...CTX, resumable: false }).outcome).toBe('automation-broken');
        expect(attempts).toBe(1);
      } finally {
        fs.renameSync = real;
        syncBuiltinESMExports();
      }
    });

    it('of two adopters only one gets it; the other launches', () => {
      const record = hungOrphan();
      raceAfterRead(() => expect(takeInFlight(inFlight, record)).toBe(true));
      expect(launches()).toBe(2);
      expect(events()).toEqual(['gate-launched', 'gate-finished']);
      expect(last('gate-launched')?.detail).toContain('another process took it');
    });

    it('a run another process took meanwhile is not discarded either', () => {
      const record = hungOrphan();
      git('commit', '-q', '--allow-empty', '-m', 'y');
      raceAfterRead(() => expect(takeInFlight(inFlight, record)).toBe(true));
      expect(events()).toEqual(['gate-launched', 'gate-finished']);
      expect(fs.existsSync(statusFile(record))).toBe(true);
    });

    it('the adopter that lost waits for the gate the winner launched, never a duplicate', () => {
      const record = hungOrphan();
      let second = 0;
      raceAfterRead(() => {
        takeInFlight(inFlight, record);
        runUntilWaitedOn();
        second = orphan(false).pid;
      });
      expect(launches()).toBe(2); // the first run and the winner's
      expect(last('gate-adopted')).toMatchObject({ reason: 'live', pid: second });
    });

    /** A real launcher process: the fixture runs the gate through the built CLI. */
    const startLauncher = () => {
      expectBuiltCliFresh();
      const fixture = path.join(import.meta.dirname, 'fixtures', 'tracked-launcher.cjs');
      const launcher = spawn(process.execPath, [fixture, CLI_DIST, CAP, worktree, inFlight], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      children.push(launcher);
      let out = '';
      launcher.stdout?.on('data', (chunk) => {
        out += chunk;
      });
      const closed = new Promise((resolve) => launcher.on('close', resolve));
      return { launcher, output: () => out, closed };
    };

    function holdGate() {
      const finish = path.join(root, 'finish');
      fs.writeFileSync(
        path.join(root, 'during'),
        `while [ ! -e "${finish}" ]; do sleep 0.05; done\n`
      );
      return finish;
    }
    function expectPair(pair: ReturnType<typeof startLauncher>[]) {
      expect(launches()).toBe(1);
      for (const p of pair)
        expect(JSON.parse(p.output())).toMatchObject({ status: 0, outcome: 'ok' });
    }
    it(
      'two adopters of a dead launcher read one live result (#1237)',
      { timeout: 30000 },
      async () => {
        const finish = holdGate();
        const first = startLauncher();
        try {
          await vi.waitUntil(() => launches() === 1, WAIT);
          const record = readInFlight(inFlight, worktree, CAP);
          if (!record) throw new Error('missing fixture gate');
          first.launcher.kill('SIGKILL');
          await first.closed;
          const pair = [startLauncher(), startLauncher()];
          await vi.waitUntil(
            () =>
              pair.every((p) =>
                fs.existsSync(path.join(record.run_dir, `reader-${p.launcher.pid}`))
              ),
            WAIT
          );
          fs.writeFileSync(finish, '');
          await Promise.all(pair.map((p) => p.closed));
          expectPair(pair);
        } finally {
          fs.writeFileSync(finish, '');
        }
      }
    );

    it(
      'two concurrent launchers run one gate and both read its result',
      { timeout: 30000 },
      async () => {
        // Hold both processes in their first identity probe after the empty lookup.
        const gitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        fs.writeFileSync(
          path.join(root, 'bin', 'git'),
          `#!/bin/sh
touch "${root}/probe-$PPID"
while [ ! -e "${root}/continue" ]; do sleep 0.05; done
exec "${gitPath}" "$@"
`,
          { mode: 0o755 }
        );
        const finish = holdGate();
        const pair = [startLauncher(), startLauncher()];
        await vi.waitUntil(
          () => pair.every((p) => fs.existsSync(path.join(root, `probe-${p.launcher.pid}`))),
          WAIT
        );
        fs.writeFileSync(path.join(root, 'continue'), '');
        await vi.waitUntil(
          () => launches() > 1 || readInFlight(inFlight, worktree, CAP)?.waiter_pid,
          WAIT
        );
        const observed = launches();
        const record = readInFlight(inFlight, worktree, CAP);
        fs.writeFileSync(finish, '');
        await Promise.all(pair.map((p) => p.closed));
        expect(observed).toBeLessThan(2);
        expect(record).not.toBeNull();
        expect(fs.existsSync(record?.run_dir ?? '')).toBe(false);
        expectPair(pair);
      }
    );

    it(
      'the launcher still reads its own result, and leaves the next gate on record',
      { timeout: 30_000 },
      async () => {
        setOutcome('task-failed');
        const during = path.join(root, 'during');
        fs.writeFileSync(
          during,
          `while [ ! -e "${root}/go-on" ]; do sleep 0.05; done; echo first\n`
        );
        const { launcher, output, closed } = startLauncher();
        await vi.waitUntil(() => launches() === 1, WAIT);
        const record = readInFlight(inFlight, worktree, CAP);
        if (record === null) throw new Error('the launcher recorded no run');
        expect(record.launcher_pid).toBe(launcher.pid);

        launcher.kill('SIGSTOP'); // it hangs; another engine takes over
        fs.writeFileSync(path.join(root, 'go-on'), '');
        await vi.waitUntil(() => fs.existsSync(statusFile(record)), WAIT);
        const adopter = () =>
          spawnCapRun(CAP, worktree, {
            timeoutMs: 30_000,
            inFlightDir: inFlight,
            gate: { journal },
          });
        expect(adopter().envelope).toMatchObject({ outcome: 'task-failed' });
        expect(last('gate-adopted')).toMatchObject({ reason: 'finished', pid: record.pid });
        setOutcome('ok');
        fs.rmSync(during);
        expect(adopter().envelope).toMatchObject({ outcome: 'ok' });
        expect(launches()).toBe(2);

        fs.writeFileSync(during, 'sleep 20\n');
        const next = orphan(false);
        launcher.kill('SIGCONT');
        await closed;
        expect(JSON.parse(output())).toEqual({
          outcome: 'task-failed',
          status: 1,
          stdout: 'first\n',
        });
        expect(fs.existsSync(record.run_dir)).toBe(false);
        expect(readInFlight(inFlight, worktree, CAP)?.pid).toBe(next.pid);
      }
    );
  });
});
