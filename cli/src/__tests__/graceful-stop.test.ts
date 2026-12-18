import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inFlightAlive, inFlightDir, Journal, listInFlight, SchedStore } from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParkInfo } from '../engine-stop-control';

/**
 * #1301 with REAL processes and a REAL signal: a SIGTERM that lands while the
 * engine's tick waits on a recorded gate used to hold the stop until the
 * gate's budget or the 120 s stop-timeout — and the stopping tick launched the
 * NEXT gate first. Here a child engine (`fixtures/graceful-stop-engine.mjs`:
 * the built lease, exit logging, runLoop, worker tick runner, stop control and
 * park-exit, wired like `sched start`) runs the member exit-verification gate
 * pair through the real tracked launcher, against a fake `ai-dossier` on PATH
 * whose gate blocks until the test releases it.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.join(here, 'fixtures', 'graceful-stop-engine.mjs');
const WORKER = path.join(here, 'fixtures', 'graceful-stop-worker.cjs');
const CLI_DIST = path.resolve(here, '../../dist');

describe.skipIf(process.platform === 'win32')('graceful stop (#1301, real processes)', () => {
  let root: string;
  let stateDir: string;
  let worktree: string;
  let binDir: string;
  let launches: string;
  let release: string;
  const children: ChildProcess[] = [];

  const launched = (): string[] =>
    fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n') : [];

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
    execFileSync('git', ['init', '-q'], { cwd: worktree });
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'],
      { cwd: worktree }
    );
    // `ai-dossier cap run <id>`: log the launch, block until released, report ok.
    const fake = path.join(binDir, 'ai-dossier');
    fs.writeFileSync(
      fake,
      [
        '#!/bin/sh',
        `echo "$3" >> "${launches}"`,
        `while [ ! -e "${release}" ]; do sleep 0.1; done`,
        `env_line='{"cap_envelope":1,"capability":"'"$3"'","outcome":"ok","exit_code":0}'`,
        'printf "%s\\n" "$env_line" > "$DOSSIER_CAP_ENVELOPE_FILE"',
        'printf "%s\\n" "$env_line"',
        'exit 0',
        '',
      ].join('\n')
    );
    fs.chmodSync(fake, 0o755);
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

  function startEngine() {
    const child = spawn(process.execPath, [ENGINE, stateDir, worktree, CLI_DIST], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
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

  it('the built CLI exists (run `make build-all` first)', () => {
    for (const f of ['engine-stop-control.js', 'cap-run-tracked.js', 'sched-tick-runner.js']) {
      const file = path.join(CLI_DIST, f);
      expect(fs.existsSync(file), `missing ${file} — run \`make build-all\``).toBe(true);
    }
  });

  it('SIGTERM mid-gate: exits in < 5 s, launches no further gate, names the gate left for adoption; the next engine adopts it without a duplicate', async () => {
    const first = startEngine();
    await vi
      .waitUntil(() => gateRecord('typecheck.run')?.alive === true && launched().length > 0, {
        timeout: 15_000,
        interval: 20,
      })
      .catch(() => {
        throw new Error(`engine never started its gate: ${first.output()}`);
      });
    const gate = gateRecord('typecheck.run');
    expect(gate).toBeDefined();
    const gatePid = gate?.record.pid as number;
    expect(launched()).toEqual(['typecheck.run']);

    const signalledAt = Date.now();
    first.child.kill('SIGTERM');
    const result = await first.exited;
    const stopMs = Date.now() - signalledAt;

    // AC2: out at once, cleanly — no stop-timeout, no SIGKILL needed.
    expect(result, first.output()).toEqual({ code: 0, signal: null });
    expect(stopMs).toBeLessThan(5_000);
    const exits = new Journal(stateDir).read().filter((e) => e.event === 'engine-exit');
    expect(exits.map((e) => e.reason)).toEqual(['signal:SIGTERM', 'signal:SIGTERM']);
    expect(exits[1].detail).toContain(`gate typecheck.run pid ${gatePid} left for adoption`);
    expect(exits.some((e) => e.reason === 'stop-timeout')).toBe(false);
    // Lease released, state lock not left behind, stop recorded as clean.
    expect(new SchedStore(stateDir).engineLeaseStatus()).toBeNull();
    expect(fs.existsSync(path.join(stateDir, 'engine-stopping.json'))).toBe(false);

    // AC1: the stopping tick launched nothing after the signal.
    await new Promise((r) => setTimeout(r, 500));
    expect(launched()).toEqual(['typecheck.run']);

    // The gate itself was left running, still recorded for adoption.
    const left = gateRecord('typecheck.run');
    expect(left?.record.pid).toBe(gatePid);
    expect(left && inFlightAlive(left.record)).toBe(true);

    // AC3: the next engine adopts the running gate instead of launching a
    // duplicate, then runs the rest of the verification.
    const second = startEngine();
    await vi
      .waitUntil(() => /adopting in-flight typecheck\.run/.test(second.output()), {
        timeout: 15_000,
        interval: 20,
      })
      .catch(() => {
        throw new Error(`second engine never adopted the gate: ${second.output()}`);
      });
    fs.writeFileSync(release, '');
    await vi
      .waitUntil(() => /tick 1 \[/.test(second.output()), { timeout: 15_000, interval: 20 })
      .catch(() => {
        throw new Error(`second engine never finished its tick: ${second.output()}`);
      });
    expect(second.output()).toContain('tick 1 [typecheck.run:0 test.focused:0]');
    expect(launched()).toEqual(['typecheck.run', 'test.focused']); // typecheck.run exactly once
    expect(listInFlight(inFlightDir(stateDir))).toEqual([]);

    // A stop with no gate in flight is the ordinary graceful stop.
    second.child.kill('SIGTERM');
    expect(await second.exited).toEqual({ code: 0, signal: null });
    const secondExits = new Journal(stateDir)
      .read()
      .filter((e) => e.event === 'engine-exit' && e.pid === second.child.pid);
    expect(secondExits.map((e) => e.reason)).toEqual(['signal:SIGTERM']);
    expect(second.output()).toContain('stopped'); // the loop returned: the normal path
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('stop control in the tick worker (#1301)', () => {
  let root: string;
  let launches: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'graceful-stop-worker-'));
    launches = path.join(root, 'launches');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    fs.mkdirSync(path.join(root, 'wt'));
    fs.writeFileSync(
      path.join(binDir, 'ai-dossier'),
      `#!/bin/sh\necho "$3" >> "${launches}"\nexit 0\n`,
      { mode: 0o755 }
    );
    originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
  });
  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a stop raised before the tick reaches a gate launches nothing: the worker parks with launch-refused', async () => {
    const { createStopControl, raiseStop } = await import(
      path.join(CLI_DIST, 'engine-stop-control.js')
    );
    const { createWorkerTickRunner } = await import(path.join(CLI_DIST, 'sched-tick-runner.js'));
    const control = createStopControl();
    raiseStop(control);
    const parked: ParkInfo[] = [];
    const worktree = path.join(root, 'wt');
    const runner = createWorkerTickRunner(
      WORKER,
      {
        stateDir: root,
        repoDir: worktree,
        worktree,
        distDir: CLI_DIST,
        inFlightDir: path.join(root, 'in-flight'),
        stopControl: control,
      },
      undefined,
      (info: ParkInfo) => parked.push(info)
    );
    try {
      void runner.runTick({} as never).catch(() => {});
      await vi.waitUntil(() => parked.length > 0, { timeout: 10_000, interval: 10 });
      expect(parked).toEqual([
        { kind: 'launch-refused', capability: 'typecheck.run', cwd: worktree },
      ]);
      expect(fs.existsSync(launches)).toBe(false);
    } finally {
      await runner.close();
    }
  });
});
