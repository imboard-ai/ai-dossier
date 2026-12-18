import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inFlightAlive,
  inFlightDir,
  Journal,
  listInFlight,
  type SchedConfig,
  SchedStore,
  writeInFlight,
} from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParkInfo } from '../engine-stop-control';
import {
  createStopControl,
  installStopControl,
  raiseStop,
  waitOrStop,
} from '../engine-stop-control';
import { describeOwnInFlight, GracefulStop } from '../sched-tick-runner';

/**
 * #1301 with REAL processes and a REAL signal: a SIGTERM that lands while the
 * engine's tick waits on a recorded gate used to hold the stop until the
 * gate's budget or the 120 s stop-timeout — and the stopping tick launched the
 * NEXT gate first. Here a child engine (`fixtures/graceful-stop-engine.mjs`:
 * the built lease, exit logging, runLoop, worker tick runner and the same
 * `GracefulStop` wiring `sched start` uses) runs the member exit-verification
 * gate pair through the real tracked launcher, against a fake `ai-dossier` on
 * PATH that records every launch and whose gate blocks until released.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.join(here, 'fixtures', 'graceful-stop-engine.mjs');
const WORKER = path.join(here, 'fixtures', 'graceful-stop-worker.cjs');
const CLI_DIST = path.resolve(here, '../../dist');
const CLI_SRC = path.resolve(here, '..');
/** Built modules the real-process tests load, with their sources (freshness check). */
const BUILT = [
  'engine-stop-control',
  'cap-run-tracked',
  'sched-tick-runner',
  'gate-checkpoint',
  'gate-identity',
];

/** Waits for a child engine / worker to reach a state (generous for a loaded CI box). */
const READY_TIMEOUT_MS = 15_000;
const POLL_MS = 20;
const REAL_PROCESS_TEST_TIMEOUT_MS = 60_000;
/** AC2's bound on a stop that only waits on a recorded gate. */
const STOP_BOUND_MS = 5_000;

/** A fake `ai-dossier`: records `cap run <id>` launches; blocks until `release` exists (when given). */
function writeFakeCli(binDir: string, launches: string, release?: string): void {
  fs.writeFileSync(
    path.join(binDir, 'ai-dossier'),
    [
      '#!/bin/sh',
      `echo "$3" >> "${launches}"`,
      ...(release !== undefined ? [`while [ ! -e "${release}" ]; do sleep 0.1; done`] : []),
      `env_line='{"cap_envelope":1,"capability":"'"$3"'","outcome":"ok","exit_code":0}'`,
      'printf "%s\\n" "$env_line" > "$DOSSIER_CAP_ENVELOPE_FILE"',
      'printf "%s\\n" "$env_line"',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
}

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'],
    { cwd: dir }
  );
}

/** Declare the two member gates, as a repo the scheduler verifies does. */
function declareGates(worktree: string): void {
  const manifest = path.join(worktree, '.dossier', 'automation', 'manifest.yaml');
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(
    manifest,
    [
      'version: 1',
      'capabilities:',
      '  typecheck.run:',
      '    command: make typecheck',
      '  test.focused:',
      '    command: make test',
      '',
    ].join('\n')
  );
}

const readLines = (file: string): string[] =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];

describe('the built CLI the real-process tests load (#1301)', () => {
  // Fail loudly rather than run stale code: a green run against an old build proves nothing.
  it('exists and is not older than its sources (run `make build-all` first)', () => {
    for (const name of BUILT) {
      const built = path.join(CLI_DIST, `${name}.js`);
      expect(fs.existsSync(built), `missing ${built} — run \`make build-all\``).toBe(true);
      const src = path.join(CLI_SRC, `${name}.ts`);
      expect(
        fs.statSync(built).mtimeMs,
        `${built} is older than ${src} — run \`make build-all\``
      ).toBeGreaterThanOrEqual(fs.statSync(src).mtimeMs);
    }
  });
});

describe.skipIf(process.platform === 'win32')('graceful stop (#1301, real processes)', () => {
  let root: string;
  let stateDir: string;
  let worktree: string;
  let binDir: string;
  let launches: string;
  let release: string;
  const children: ChildProcess[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'graceful-stop-'));
    stateDir = path.join(root, 'state');
    worktree = path.join(root, 'wt');
    binDir = path.join(root, 'bin');
    launches = path.join(root, 'launches');
    release = path.join(root, 'release');
    fs.mkdirSync(stateDir);
    fs.mkdirSync(worktree);
    fs.mkdirSync(binDir);
    declareGates(worktree);
    initRepo(worktree);
    writeFakeCli(binDir, launches, release);
  });

  afterEach(() => {
    fs.writeFileSync(release, '');
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const entry of listInFlight(inFlightDir(stateDir))) {
      try {
        process.kill(-entry.record.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function startEngine(extraEnv: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [ENGINE, stateDir, worktree, CLI_DIST], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        ...extraEnv,
      },
    });
    children.push(child);
    let out = '';
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString();
    });
    child.stderr?.on('data', (c: Buffer) => {
      out += c.toString();
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on('exit', (code, signal) => resolve({ code, signal }))
    );
    return { child, exited, output: () => out };
  }

  const gateRecord = (capability: string) =>
    listInFlight(inFlightDir(stateDir)).find((e) => e.record.capability === capability);

  it(
    'SIGTERM mid-gate: exits in < 5 s, launches nothing more, names the gate left for adoption; the next engine adopts it without a duplicate',
    async () => {
      const first = startEngine();
      await vi
        .waitUntil(
          () => gateRecord('typecheck.run')?.alive === true && readLines(launches).length > 0,
          { timeout: READY_TIMEOUT_MS, interval: POLL_MS }
        )
        .catch(() => {
          throw new Error(`engine never started its gate: ${first.output()}`);
        });
      const gate = gateRecord('typecheck.run');
      if (gate === undefined) throw new Error('no typecheck.run in-flight record');
      const gatePid = gate.record.pid;
      expect(readLines(launches)).toEqual(['typecheck.run']);

      const signalledAt = Date.now();
      first.child.kill('SIGTERM');
      const result = await first.exited;
      const stopMs = Date.now() - signalledAt;

      // AC2: out at once, cleanly — no stop-timeout, no SIGKILL needed.
      expect(result, first.output()).toEqual({ code: 0, signal: null });
      expect(stopMs).toBeLessThan(STOP_BOUND_MS);
      const exits = new Journal(stateDir).read().filter((e) => e.event === 'engine-exit');
      expect(exits.map((e) => e.reason)).toEqual(['signal:SIGTERM', 'signal:SIGTERM']);
      expect(exits[1].detail).toContain(`gate typecheck.run pid ${gatePid} left for adoption`);
      // Lease released, stop recorded as clean (no "stop gone wrong" marker).
      expect(new SchedStore(stateDir).engineLeaseStatus()).toBeNull();
      expect(fs.existsSync(path.join(stateDir, 'engine-stopping.json'))).toBe(false);
      // The engine is gone, so nothing can launch after this point: what was
      // launched is final. (The stop-between-gates case is the worker test below.)
      expect(readLines(launches)).toEqual(['typecheck.run']);

      // The gate itself was left running, still recorded for adoption.
      const left = gateRecord('typecheck.run');
      expect(left?.record.pid).toBe(gatePid);
      expect(left !== undefined && inFlightAlive(left.record)).toBe(true);

      // AC3: the next engine adopts the running gate instead of launching a
      // duplicate, then runs the rest of the verification.
      const second = startEngine();
      await vi
        .waitUntil(() => /adopting in-flight typecheck\.run/.test(second.output()), {
          timeout: READY_TIMEOUT_MS,
          interval: POLL_MS,
        })
        .catch(() => {
          throw new Error(`second engine never adopted the gate: ${second.output()}`);
        });
      fs.writeFileSync(release, '');
      await vi
        .waitUntil(() => /tick 1 \[/.test(second.output()), {
          timeout: READY_TIMEOUT_MS,
          interval: POLL_MS,
        })
        .catch(() => {
          throw new Error(`second engine never finished its tick: ${second.output()}`);
        });
      expect(second.output()).toContain('tick 1 [typecheck.run:0 test.focused:0]');
      expect(readLines(launches)).toEqual(['typecheck.run', 'test.focused']); // typecheck.run exactly once
      expect(listInFlight(inFlightDir(stateDir))).toEqual([]);

      // A stop with no gate in flight is the ordinary graceful stop.
      second.child.kill('SIGTERM');
      expect(await second.exited).toEqual({ code: 0, signal: null });
      const secondExits = new Journal(stateDir)
        .read()
        .filter((e) => e.event === 'engine-exit' && e.pid === second.child.pid);
      expect(secondExits.map((e) => e.reason)).toEqual(['signal:SIGTERM']);
      expect(second.output()).toContain('stopped'); // the loop returned: the normal path
    },
    REAL_PROCESS_TEST_TIMEOUT_MS
  );

  /** #1303: one engine stopped between the two verification steps, then a second one. */
  async function restartBetweenSteps(whileDown: () => void) {
    writeFakeCli(binDir, launches); // gates finish at once
    const GATE_CTX = JSON.stringify({
      batchId: 'b1',
      integrationRef: 'batch/b1',
      forkPoint: 'f'.repeat(40),
      issue: 42,
      resumable: true,
    });
    const first = startEngine({ GATE_CTX, STOP_BETWEEN_GATES: '1' });
    expect(await first.exited, first.output()).toEqual({ code: 0, signal: null });
    // The first engine consumed typecheck.run and left nothing in flight to adopt.
    expect(readLines(launches)).toEqual(['typecheck.run']);
    expect(listInFlight(inFlightDir(stateDir))).toEqual([]);

    whileDown();
    const second = startEngine({ GATE_CTX });
    await vi
      .waitUntil(() => /tick 1 \[/.test(second.output()), {
        timeout: READY_TIMEOUT_MS,
        interval: POLL_MS,
      })
      .catch(() => {
        throw new Error(`second engine never finished its tick: ${second.output()}`);
      });
    expect(second.output()).toContain('tick 1 [typecheck.run:ok test.focused:ok]');
    second.child.kill('SIGTERM');
    await second.exited;
    const gates = new Journal(stateDir).read().filter((e) => e.event.startsWith('gate-'));
    return gates.map((e) => `${e.event} ${e.capability}`);
  }

  it(
    '#1303: a restart between the steps resumes at the first step without a result',
    async () => {
      const gates = await restartBetweenSteps(() => {});
      expect(readLines(launches)).toEqual(['typecheck.run', 'test.focused']);
      expect(gates).toEqual([
        'gate-launched typecheck.run',
        'gate-finished typecheck.run',
        'gate-reused typecheck.run',
        'gate-launched test.focused',
        'gate-finished test.focused',
      ]);
    },
    REAL_PROCESS_TEST_TIMEOUT_MS
  );

  it(
    '#1303: a new HEAD while the engine was down re-runs the completed step',
    async () => {
      const gates = await restartBetweenSteps(() => initRepo(worktree)); // adds a commit
      expect(readLines(launches)).toEqual(['typecheck.run', 'typecheck.run', 'test.focused']);
      expect(gates).not.toContain('gate-reused typecheck.run');
    },
    REAL_PROCESS_TEST_TIMEOUT_MS
  );
});

describe.skipIf(process.platform === 'win32')('stop control in the tick worker (#1301)', () => {
  let root: string;
  let worktree: string;
  let launches: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'graceful-stop-worker-'));
    launches = path.join(root, 'launches');
    worktree = path.join(root, 'wt');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    fs.mkdirSync(worktree);
    initRepo(worktree);
    writeFakeCli(binDir, launches);
    // The worker thread inherits this process's environment at creation.
    originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
  });
  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A real worker thread (the stand-in) over the BUILT runner and tracked launcher. */
  async function startWorker(extra: Record<string, unknown>) {
    const runnerMod = (await import(path.join(CLI_DIST, 'sched-tick-runner.js'))) as {
      createWorkerTickRunner: typeof import('../sched-tick-runner').createWorkerTickRunner;
    };
    const stopMod = (await import(path.join(CLI_DIST, 'engine-stop-control.js'))) as {
      createStopControl: typeof createStopControl;
      raiseStop: typeof raiseStop;
    };
    const control = stopMod.createStopControl();
    const parked: ParkInfo[] = [];
    const runner = runnerMod.createWorkerTickRunner(
      WORKER,
      {
        stateDir: root,
        repoDir: worktree,
        worktree,
        distDir: CLI_DIST,
        inFlightDir: path.join(root, 'in-flight'),
        stopControl: control,
        ...extra,
      } as never,
      undefined,
      { onParked: (info) => parked.push(info) }
    );
    return { runner, parked, control, raise: () => stopMod.raiseStop(control) };
  }

  it('a stop raised before the tick reaches a gate launches nothing: the worker parks with launch-refused', async () => {
    const { runner, parked, raise } = await startWorker({});
    raise();
    try {
      void runner.runTick({} as SchedConfig).catch(() => {});
      await vi.waitUntil(() => parked.length > 0, { timeout: READY_TIMEOUT_MS, interval: 10 });
      expect(parked).toEqual([
        { kind: 'launch-refused', capability: 'typecheck.run', cwd: worktree },
      ]);
      expect(readLines(launches)).toEqual([]);
    } finally {
      await runner.close();
    }
  });

  it('AC1: a stop that lands BETWEEN the two exit-verification gates launches no further gate', async () => {
    // The stand-in raises the stop right after typecheck.run's verdict — the
    // 2026-12-18 ordering (SIGTERM during typecheck.run, test.focused next).
    const { runner, parked } = await startWorker({ raiseStopBetweenGates: true });
    try {
      void runner.runTick({} as SchedConfig).catch(() => {});
      await vi.waitUntil(() => parked.length > 0, { timeout: READY_TIMEOUT_MS, interval: 10 });
      expect(parked).toEqual([
        { kind: 'launch-refused', capability: 'test.focused', cwd: worktree },
      ]);
      // The recording fake saw the first gate only: test.focused never launched.
      expect(readLines(launches)).toEqual(['typecheck.run']);
    } finally {
      await runner.close();
    }
  });

  it('a park with no onParked rejects the pending tick instead of hanging it', async () => {
    const runnerMod = (await import(path.join(CLI_DIST, 'sched-tick-runner.js'))) as {
      createWorkerTickRunner: typeof import('../sched-tick-runner').createWorkerTickRunner;
    };
    const control = createStopControl();
    raiseStop(control);
    const runner = runnerMod.createWorkerTickRunner(WORKER, {
      stateDir: root,
      repoDir: worktree,
      worktree,
      distDir: CLI_DIST,
      inFlightDir: path.join(root, 'in-flight'),
      stopControl: control,
    } as never);
    try {
      await expect(runner.runTick({} as SchedConfig)).rejects.toThrow(
        /parked for a stop: stop requested before launching gate typecheck\.run/
      );
    } finally {
      await runner.close();
    }
  });
});

describe('stop-control primitives (#1301)', () => {
  it('waitOrStop wakes at once on a stop, then keeps sleeping (a poll loop that cannot park never spins)', () => {
    const control = createStopControl();
    const uninstall = installStopControl(control, () => {});
    try {
      raiseStop(control);
      const started = Date.now();
      for (let i = 0; i < 3; i++) expect(waitOrStop(40)).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    } finally {
      uninstall();
    }
  });

  it('without an installed control waitOrStop is a plain sleep that reports no stop', () => {
    const started = Date.now();
    expect(waitOrStop(30)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});

describe('GracefulStop main-thread wiring (#1301)', () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'graceful-stop-main-'));
  });
  afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const record = (capability: string, launcher: number, waiter?: number) => ({
    version: 1 as const,
    capability,
    cwd: '/w',
    pid: 999_999,
    pid_start: null,
    started_at: '2026-12-18T07:38:32.000Z',
    timeout_ms: 60_000,
    launcher_pid: launcher,
    ...(waiter !== undefined ? { waiter_pid: waiter } : {}),
    run_dir: path.join(inFlightDir(stateDir), `run-${capability}`),
    head: null,
  });

  it("describeOwnInFlight names only this engine's gates (launched or adopted), null for none", () => {
    expect(describeOwnInFlight(stateDir, 4242)).toBeNull();
    const dir = inFlightDir(stateDir);
    fs.mkdirSync(path.join(dir, 'run-typecheck.run'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'run-test.focused'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'run-gate.batch'), { recursive: true });
    writeInFlight(dir, record('typecheck.run', 4242));
    writeInFlight(dir, record('test.focused', 1, 4242));
    writeInFlight(dir, record('gate.batch', 7));
    const detail = describeOwnInFlight(stateDir, 4242) ?? '';
    expect(detail).toContain('typecheck.run pid 999999');
    expect(detail).toContain('test.focused pid 999999');
    expect(detail).not.toContain('gate.batch');
  });

  it('request() raises the flag the worker reads; a park exits 0 through the logger; a blocked gate is named in the stop-timeout detail', () => {
    const exit = vi.fn((_code: number) => undefined as never);
    const logged: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const graceful = new GracefulStop(stateDir, exit);
      graceful.attach({ logStopExit: (d) => logged.push(d) });
      expect(graceful.requested()).toBe(false);
      expect(graceful.inFlightDetail()).toBeNull();
      graceful.request();
      expect(graceful.requested()).toBe(true);
      expect(new Int32Array(graceful.workerData().stopControl)[0]).toBe(1);

      const { onParked, onStopBlocked } = graceful.handlers();
      onStopBlocked({ kind: 'gate-unrecorded', capability: 'gate.batch', pid: 77, cwd: '/w' });
      expect(graceful.inFlightDetail()).toContain('gate gate.batch pid 77 in /w is UNRECORDED');

      onParked({
        kind: 'gate-in-flight',
        capability: 'test.focused',
        pid: 55,
        startedAt: '2026-12-18T07:38:32Z',
        cwd: '/w',
        runDir: '/w/run',
      });
      expect(logged).toEqual([
        'gate test.focused pid 55 left for adoption (started 2026-12-18T07:38:32Z in /w; logs /w/run)',
      ]);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });
});
