import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  IN_FLIGHT_RUN_FILES,
  inFlightAlive,
  inFlightFinished,
  listInFlight,
  readInFlight,
  sweepOrphanRunDirs,
  writeInFlight,
} from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnCapRun } from '../cap-envelope';
import { launchTrackedCapRun, withResumeHints } from '../cap-run-tracked';
import { sleepSync } from '../engine-stop-control';
import { readGateIdentity } from '../gate-identity';

/**
 * #1233: the engine's tracked `cap run` launcher, against a fake `ai-dossier`
 * on PATH — a shell script standing in for `cap run`: it counts its launches,
 * records what it can see of the in-flight registry and its own process group,
 * sleeps `$GATE_SLEEP`, then writes an `ok` envelope and exits 0.
 */
describe.skipIf(process.platform === 'win32')('tracked cap run (#1233)', () => {
  let root: string;
  let worktree: string;
  let inFlight: string;
  let binDir: string;
  let launches: string;
  let observe: string;
  let originalPath: string | undefined;
  let originalSleep: string | undefined;

  const launchCount = () =>
    fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n').length : 0;
  const head = () =>
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-tracked-'));
    worktree = path.join(root, 'wt');
    inFlight = path.join(root, 'state', 'in-flight');
    binDir = path.join(root, 'bin');
    launches = path.join(root, 'launches');
    observe = path.join(root, 'observe');
    fs.mkdirSync(worktree);
    fs.mkdirSync(binDir);
    execFileSync('git', ['init', '-q'], { cwd: worktree });
    const automation = path.join(worktree, '.dossier', 'automation');
    fs.mkdirSync(automation, { recursive: true });
    fs.writeFileSync(
      path.join(automation, 'manifest.yaml'),
      'version: 1\ncapabilities:\n  gate.batch:\n    command: make test\n    lifecycle: active\n'
    );
    execFileSync('git', ['add', '.dossier'], { cwd: worktree });
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'],
      { cwd: worktree }
    );
    const fake = path.join(binDir, 'ai-dossier');
    fs.writeFileSync(
      fake,
      [
        '#!/bin/sh',
        `echo launched >> "${launches}"`,
        `{ ls "${inFlight}"/*.json; ps -o pgid= -p $$; } > "${observe}" 2>/dev/null`,
        `while [ -f "${root}/hold" ]; do sleep 0.05; done`,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion, not a JS template
        'sleep "${GATE_SLEEP:-0}"',
        `env_line='{"cap_envelope":1,"capability":"'"$3"'","outcome":"ok","exit_code":0}'`,
        'printf "%s\\n" "$env_line" > "$DOSSIER_CAP_ENVELOPE_FILE"',
        'echo "gate green"',
        'printf "%s\\n" "$env_line"',
        'exit 0',
        '',
      ].join('\n')
    );
    fs.chmodSync(fake, 0o755);
    originalPath = process.env.PATH;
    originalSleep = process.env.GATE_SLEEP;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    if (originalSleep === undefined) delete process.env.GATE_SLEEP;
    else process.env.GATE_SLEEP = originalSleep;
    for (const entry of listInFlight(inFlight)) {
      try {
        process.kill(-entry.record.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('records the run BEFORE waiting, in its own process group, and releases it after the verdict', () => {
    const run = spawnCapRun('gate.batch', worktree, { timeoutMs: 30_000, inFlightDir: inFlight });
    expect(run.envelope).toMatchObject({ outcome: 'ok' });
    expect(run.exitedWithVerdict).toBe(true);
    expect(run.spawned.status).toBe(0);
    expect(run.spawned.stdout).toContain('gate green');
    const seen = fs.readFileSync(observe, 'utf8').trim().split('\n');
    // The fake `cap run` saw its own in-flight record while it was running…
    expect(seen[0]).toMatch(/gate\.batch-[0-9a-f]{16}\.json$/);
    // …and ran in a process group of its own, not the test runner's.
    const pgid = Number(seen[1].trim());
    expect(pgid).not.toBe(
      Number(
        execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim()
      )
    );
    expect(pgid).toBe(run.spawned.pid);
    // Consumed: record and run directory are gone.
    expect(listInFlight(inFlight)).toEqual([]);
    expect(fs.readdirSync(inFlight).filter((name) => name !== '.registry-lock')).toEqual([]);
  });

  function launchFixture(finished: boolean, revision = head()) {
    const launched = launchTrackedCapRun('gate.batch', path.resolve(worktree), {
      timeoutMs: 30_000,
      inFlightDir: inFlight,
      ...readGateIdentity('gate.batch', worktree),
      context_hash: 'none',
      head: revision,
    });
    if ('error' in launched) throw launched.error;
    if (finished) {
      const deadline = Date.now() + 10000;
      while (!inFlightFinished(launched.record) && Date.now() < deadline) sleepSync(100);
      expect(inFlightFinished(launched.record)).toBe(true);
    }
    return launched;
  }

  it.each([
    'launch',
    'adopt',
    'finished',
  ])('manual resume only hints before live waits (%s)', (mode) => {
    const hold = path.join(root, 'hold');
    if (mode !== 'finished') fs.writeFileSync(hold, '');
    if (mode !== 'launch') launchFixture(mode === 'finished');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
      if (String(line).includes('Ctrl-C')) fs.rmSync(hold, { force: true });
      return true;
    });
    try {
      const result = withResumeHints(() =>
        spawnCapRun('gate.batch', worktree, { timeoutMs: 30000, inFlightDir: inFlight })
      );
      expect(stdout).not.toHaveBeenCalled();
      expect(result.envelope).toMatchObject({ outcome: 'ok' });
      if (mode === 'finished')
        expect(stderr.mock.calls.flat().join('')).not.toContain('kill -TERM');
      const hints = stderr.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('Ctrl-C'));
      expect(hints).toHaveLength(mode === 'finished' ? 0 : 1);
      if (mode !== 'finished') {
        expect(hints[0]).toContain(`gate.batch pid ${result.spawned.pid}`);
        expect(hints[0]).toContain(`kill -TERM -- -${result.spawned.pid}`);
      }
      expect(launchCount()).toBe(1);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }, 20000);

  it('adopts a LIVE gate a dead engine left behind instead of launching a duplicate', () => {
    process.env.GATE_SLEEP = '2';
    const launched = launchFixture(false);
    expect(inFlightAlive(launched.record)).toBe(true);
    // A new engine (here: this call) finds it and waits for its verdict.
    const run = spawnCapRun('gate.batch', worktree, { timeoutMs: 30_000, inFlightDir: inFlight });
    expect(launchCount()).toBe(1);
    expect(run.envelope).toMatchObject({ outcome: 'ok' });
    expect(run.exitedWithVerdict).toBe(true);
    expect(run.diagnostics).toContain(`adopted in-flight gate.batch pid ${launched.record.pid}`);
    expect(listInFlight(inFlight)).toEqual([]);
  });

  it('adopts a FINISHED, unconsumed verdict for the same HEAD without re-running', () => {
    launchFixture(true);
    expect(launchCount()).toBe(1);
    const run = spawnCapRun('gate.batch', worktree, { timeoutMs: 30_000, inFlightDir: inFlight });
    expect(launchCount()).toBe(1);
    expect(run.envelope).toMatchObject({ outcome: 'ok' });
    expect(run.diagnostics).toContain('adopted finished gate.batch');
  });

  it('re-runs when the finished verdict was for a different HEAD', () => {
    launchFixture(true, 'f'.repeat(40));
    const run = spawnCapRun('gate.batch', worktree, { timeoutMs: 30_000, inFlightDir: inFlight });
    expect(launchCount()).toBe(2);
    expect(run.envelope).toMatchObject({ outcome: 'ok' });
    expect(run.diagnostics).toContain('discarded stale finished in-flight record');
  });

  it('discards a dead record that never finished and launches fresh', () => {
    const runDir = path.join(inFlight, 'run-dead');
    fs.mkdirSync(runDir, { recursive: true });
    const output = path.join(runDir, IN_FLIGHT_RUN_FILES.stderr);
    fs.writeFileSync(output, 'failure details');
    // An earlier attempt to claim this record failed after writing its marker.
    const marker = path.join(runDir, IN_FLIGHT_RUN_FILES.discarded);
    fs.writeFileSync(marker, '');
    fs.utimesSync(marker, new Date(0), new Date(0));
    fs.utimesSync(runDir, new Date(0), new Date(0));
    writeInFlight(inFlight, {
      version: 1,
      capability: 'gate.batch',
      cwd: path.resolve(worktree),
      pid: 2 ** 22 - 1,
      pid_start: null,
      started_at: new Date().toISOString(),
      timeout_ms: 30_000,
      launcher_pid: 2 ** 22 - 1, // Simulate a dead launcher. PID 1 may be a live engine.
      run_dir: runDir,
      head: head(),
    });
    const run = spawnCapRun('gate.batch', worktree, { timeoutMs: 30_000, inFlightDir: inFlight });
    expect(launchCount()).toBe(1);
    expect(run.envelope).toMatchObject({ outcome: 'ok' });
    expect(run.diagnostics).toContain('discarded dead in-flight record');
    expect(run.diagnostics).toContain(runDir);
    expect(listInFlight(inFlight)).toEqual([]);
    const hour = 3600000;
    sweepOrphanRunDirs(inFlight, new Date(Date.now() + 23 * hour));
    expect(fs.readFileSync(output, 'utf8')).toBe('failure details');
    sweepOrphanRunDirs(inFlight, new Date(Date.now() + 25 * hour));
    expect(fs.existsSync(runDir)).toBe(false);
  });

  it('a timeout kills the whole process group and reports ETIMEDOUT', { timeout: 30_000 }, () => {
    process.env.GATE_SLEEP = '60';
    const started = Date.now();
    const run = spawnCapRun('gate.batch', worktree, { timeoutMs: 1_500, inFlightDir: inFlight });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((run.spawned.error as NodeJS.ErrnoException | undefined)?.code).toBe('ETIMEDOUT');
    expect(run.envelope).toBeNull();
    expect(inFlightAlive({ pid: run.spawned.pid, pid_start: null })).toBe(false);
    expect(readInFlight(inFlight, worktree, 'gate.batch')).toBeNull();
  });

  it('no `ai-dossier` on PATH reads as spawnSync ENOENT (callers fall through as before)', () => {
    fs.rmSync(path.join(binDir, 'ai-dossier'));
    process.env.PATH = `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`;
    const run = spawnCapRun('gate.batch', worktree, { timeoutMs: 10_000, inFlightDir: inFlight });
    expect((run.spawned.error as NodeJS.ErrnoException | undefined)?.code).toBe('ENOENT');
    expect(run.envelope).toBeNull();
  });
});
