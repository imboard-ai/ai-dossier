import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Journal, type JournalEvent } from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BLIND_RECHECK_MS,
  BLIND_STATE_FILE,
  blindCheckEnabled,
  blindRecheckMs,
  blindStatusLine,
  classifyGhFailure,
  createBlindMonitor,
  createJournalTail,
  currentBlindState,
  type GhProbeResult,
  type GhRunner,
  probeGhAuth,
  readBlindState,
  resolveGhPath,
  stderrTail,
} from '../sched-blind';
import { engineSupervision, type ServiceStatus } from '../sched-service';

const UNAUTH_STDERR =
  'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.';

describe('engine-blind monitor (#1300)', () => {
  let dir: string;
  let clock: number;
  let probeResult: GhProbeResult;
  let probes: number;
  let alerts: Array<{ kind: string; message: string }>;
  let journal: Journal;
  const blind: GhProbeResult = {
    ok: false,
    reason: 'gh-unauthenticated',
    ghPath: '/usr/bin/gh',
    stderrTail: 'please run: gh auth login',
  };
  const sighted: GhProbeResult = { ok: true, ghPath: '/home/u/.local/agent-bin/gh' };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blind-'));
    clock = Date.parse('2026-12-14T10:00:00Z');
    probes = 0;
    alerts = [];
    journal = new Journal(dir);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const monitor = (pid = 4242) =>
    createBlindMonitor({
      stateDir: dir,
      journal,
      probe: async () => {
        probes += 1;
        return probeResult;
      },
      notify: (a) => alerts.push(a),
      now: () => new Date(clock),
      pid,
    });
  const events = (name: string): JournalEvent[] => journal.read().filter((e) => e.event === name);

  it('blind at start: journals engine-blind once with reason + gh path, alerts, and status shows the BLIND line', async () => {
    probeResult = blind;
    const m = monitor();
    await m.preflight();
    const [ev] = events('engine-blind');
    expect(ev).toMatchObject({
      reason: 'gh-unauthenticated',
      gh_path: '/usr/bin/gh',
      detail: 'please run: gh auth login',
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].kind).toBe('engine-blind');
    // Another process (`sched status`) reads the persisted state.
    const line = blindStatusLine(readBlindState(dir));
    expect(line).toContain('ENGINE BLIND: gh unauthenticated');
    expect(line).toContain('since 2026-12-14T10:00:00.000Z');
    expect(line).toContain('gh=/usr/bin/gh');
  });

  it('no repeated events while blind: rechecks keep probing but journal and alert nothing new', async () => {
    probeResult = blind;
    const m = monitor();
    await m.preflight();
    for (let i = 0; i < 50; i++) {
      clock += BLIND_RECHECK_MS;
      await m.afterTick('{"event":"ground-truth-unreachable","reason":"poll-unreachable"}\n');
    }
    expect(probes).toBe(51);
    expect(events('engine-blind')).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    // `since` keeps the onset, `checked_at` advances.
    const state = readBlindState(dir);
    expect(state?.since).toBe('2026-12-14T10:00:00.000Z');
    expect(Date.parse(state?.checked_at ?? '')).toBe(clock);
  });

  it('a NEW engine still blind announces it once at its start, keeping the original onset', async () => {
    probeResult = blind;
    await monitor(1).preflight();
    clock += 60_000;
    const m = monitor(2);
    await m.preflight();
    const evs = events('engine-blind');
    expect(evs).toHaveLength(2);
    expect(evs[1].detail).toContain('still blind since 2026-12-14T10:00:00.000Z');
    expect(readBlindState(dir)?.since).toBe('2026-12-14T10:00:00.000Z');
    // …and then stays quiet while blind.
    clock += BLIND_RECHECK_MS;
    await m.afterTick('');
    expect(events('engine-blind')).toHaveLength(2);
  });

  it('`--once` runs (a new pid each, no preflight) never re-journal a carried-over blind state', async () => {
    probeResult = blind;
    await monitor(1).afterTick('');
    for (let run = 2; run < 8; run++) {
      clock += BLIND_RECHECK_MS;
      await monitor(run).afterTick('');
    }
    expect(probes).toBe(7);
    expect(events('engine-blind')).toHaveLength(1);
    expect(alerts).toHaveLength(1);
  });

  it('while blind, a ground-truth-unreachable does not force an extra probe', async () => {
    probeResult = blind;
    const m = monitor();
    await m.preflight();
    clock += 60_000;
    expect(
      await m.afterTick('{"event":"ground-truth-unreachable","reason":"poll-unreachable"}\n')
    ).toBeNull();
    expect(probes).toBe(1);
  });

  it('an inconclusive probe (gh killed by an outside signal) changes nothing', async () => {
    probeResult = sighted;
    const m = monitor();
    await m.preflight();
    probeResult = { ok: 'inconclusive', ghPath: '/usr/bin/gh', detail: 'gh killed by SIGTERM' };
    clock += BLIND_RECHECK_MS;
    expect((await m.afterTick(''))?.status).toBe('sighted');
    expect(journal.read()).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('recovery without restart: the next recheck journals engine-sighted and clears the line', async () => {
    probeResult = blind;
    const m = monitor();
    await m.preflight();
    probeResult = sighted; // the token returns
    clock += 60_000;
    expect(await m.afterTick('')).toBeNull(); // not due yet — no probe
    clock += BLIND_RECHECK_MS;
    await m.afterTick('');
    expect(events('engine-sighted')).toEqual([
      expect.objectContaining({ gh_path: '/home/u/.local/agent-bin/gh' }),
    ]);
    expect(blindStatusLine(readBlindState(dir))).toBeNull();
    // Staying sighted journals nothing more.
    clock += BLIND_RECHECK_MS;
    await m.afterTick('');
    expect(events('engine-sighted')).toHaveLength(1);
  });

  it('a healthy start journals nothing; the first ground-truth-unreachable forces an early recheck', async () => {
    probeResult = sighted;
    const m = monitor();
    await m.preflight();
    expect(journal.read()).toEqual([]);
    probeResult = blind; // token expires mid-run
    clock += 60_000;
    expect(await m.afterTick('{"event":"tick-ok"}\n')).toBeNull();
    await m.afterTick('{"ts":"x","event":"ground-truth-unreachable","unit":"issue:1"}\n');
    expect(events('engine-blind')).toHaveLength(1);
  });

  it('periodic recheck fires on the interval even without an unreachable poll', async () => {
    probeResult = sighted;
    const m = monitor();
    await m.preflight();
    probeResult = blind;
    clock += BLIND_RECHECK_MS - 1;
    expect(await m.afterTick('')).toBeNull();
    clock += 1;
    expect((await m.afterTick(''))?.status).toBe('blind');
  });

  it('writes the state file 0600', async () => {
    probeResult = blind;
    await monitor().preflight();
    const mode = fs.statSync(path.join(dir, BLIND_STATE_FILE)).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe('probeGhAuth (#1300)', () => {
  let bin: string;
  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blind-bin-'));
  });
  afterEach(() => {
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const fakeGh = (script: string) => {
    const file = path.join(bin, 'gh');
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return file;
  };

  it('an unauthenticated gh on PATH → gh-unauthenticated, with the resolved path and stderr tail', async () => {
    const gh = fakeGh(`echo '${UNAUTH_STDERR.replace(/\n/g, ' ')}' >&2; exit 4`);
    const res = await probeGhAuth({ env: { PATH: bin } });
    expect(res).toMatchObject({ ok: false, reason: 'gh-unauthenticated', ghPath: gh });
    expect(res.ok === false && res.stderrTail).toContain('gh auth login');
  });

  it('calls `gh api repos/{owner}/{repo}` and succeeds on exit 0', async () => {
    const gh = fakeGh(
      '[ "$1" = api ] && [ "$2" = "repos/{owner}/{repo}" ] && [ "$3" = --silent ] && exit 0; exit 9'
    );
    expect(await probeGhAuth({ env: { PATH: bin } })).toEqual({ ok: true, ghPath: gh });
  });

  it('no gh on PATH → gh-not-found', async () => {
    expect(await probeGhAuth({ env: { PATH: bin } })).toMatchObject({
      ok: false,
      reason: 'gh-not-found',
      ghPath: null,
    });
  });

  it('a gh that hangs past the timeout is killed and reads gh-timeout', async () => {
    fakeGh('exec sleep 30');
    const started = Date.now();
    const res = await probeGhAuth({ env: { PATH: `${bin}:/usr/bin:/bin` }, timeoutMs: 300 });
    expect(res).toMatchObject({ ok: false, reason: 'gh-timeout' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('a gh killed by an outside signal (not our timeout) is inconclusive, never blind', async () => {
    fakeGh('exit 0');
    const run: GhRunner = async () => ({
      code: null,
      signal: 'SIGTERM',
      stderr: '',
      timedOut: false,
    });
    expect(await probeGhAuth({ env: { PATH: bin }, run })).toMatchObject({
      ok: 'inconclusive',
    });
  });

  it('probes the known repository explicitly when given one', async () => {
    fakeGh('exit 0');
    const calls: string[][] = [];
    const run: GhRunner = async (_f, args) => {
      calls.push(args);
      return { code: 0, signal: null, stderr: '', timedOut: false };
    };
    await probeGhAuth({ env: { PATH: bin }, run, repo: 'acme/widget' });
    expect(calls).toEqual([['api', 'repos/acme/widget', '--silent']]);
  });

  it('resolveGhPath takes the first executable gh in PATH order', async () => {
    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blind-bin2-'));
    try {
      fs.writeFileSync(path.join(second, 'gh'), '#!/bin/sh\n', { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'gh'), 'not executable', { mode: 0o644 });
      expect(resolveGhPath([bin, second].join(path.delimiter))).toBe(path.join(second, 'gh'));
    } finally {
      fs.rmSync(second, { recursive: true, force: true });
    }
  });

  it('classifyGhFailure maps the common gh errors', async () => {
    expect(classifyGhFailure(UNAUTH_STDERR)).toBe('gh-unauthenticated');
    expect(classifyGhFailure('gh: Bad credentials (HTTP 401)')).toBe('gh-unauthenticated');
    expect(classifyGhFailure('gh: Not Found (HTTP 404)')).toBe('gh-forbidden');
    expect(classifyGhFailure('error connecting to api.github.com')).toBe('gh-api-failed');
    expect(classifyGhFailure('', { timedOut: true })).toBe('gh-timeout');
  });
});

describe('createJournalTail (#1300)', () => {
  it('returns only what was appended since the last read', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blind-tail-'));
    try {
      const journal = new Journal(dir);
      journal.append({ event: 'engine-started' });
      const tail = createJournalTail(journal.filePath);
      expect(tail()).toBe('');
      journal.append({ event: 'ground-truth-unreachable', unit: 'issue:1' });
      const chunk = tail();
      expect(chunk).toContain('"event":"ground-truth-unreachable"');
      expect(chunk).not.toContain('engine-started');
      expect(tail()).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('engineSupervision (#1300 engine-started.supervised)', () => {
  const status = (cron: boolean) => ({ cron: { installed: cron } }) as unknown as ServiceStatus;
  it('systemd when systemd runs this process, else cron when the watchdog is installed, else none', async () => {
    expect(engineSupervision(() => status(true), { INVOCATION_ID: 'x' })).toBe('systemd');
    expect(engineSupervision(() => status(true), {})).toBe('cron');
    expect(engineSupervision(() => status(false), {})).toBe('none');
    // #1302: the project's unit stands by, so systemd takes over when this engine dies.
    const standby = { ...status(false), standby: { holder_pid: 1 } };
    expect(engineSupervision(() => standby, {})).toBe('systemd');
    expect(
      engineSupervision(() => {
        throw new Error('no systemctl');
      }, {})
    ).toBe('none');
  });
});

describe('blindRecheckMs (#1300)', () => {
  it('defaults to 10 minutes; a positive integer env override wins; junk is ignored', async () => {
    expect(blindRecheckMs({})).toBe(BLIND_RECHECK_MS);
    expect(blindRecheckMs({ DOSSIER_SCHED_BLIND_RECHECK_MS: '5000' })).toBe(5000);
    expect(blindRecheckMs({ DOSSIER_SCHED_BLIND_RECHECK_MS: '-1' })).toBe(BLIND_RECHECK_MS);
    expect(blindRecheckMs({ DOSSIER_SCHED_BLIND_RECHECK_MS: 'soon' })).toBe(BLIND_RECHECK_MS);
  });
});

describe('currentBlindState — the status line only describes a running engine (#1300)', () => {
  const state = {
    status: 'blind' as const,
    since: '2026-12-14T10:00:00.000Z',
    checked_at: '2026-12-14T10:00:00.000Z',
    gh_path: '/usr/bin/gh',
    reason: 'gh-unauthenticated' as const,
    pid: 7,
  };
  const at = (ms: number) => new Date(Date.parse(state.checked_at) + ms);
  it("shows the live lease holder's own blind record however old its last probe", () => {
    expect(currentBlindState(state, { pid: 7, alive: true }, at(5 * BLIND_RECHECK_MS))).toBe(state);
  });
  it('shows a recent record with no matching lease (a `--once` timer engine)', () => {
    expect(currentBlindState(state, null, at(BLIND_RECHECK_MS))).toBe(state);
  });
  it('drops a stale record left by an engine that stopped or died', () => {
    expect(currentBlindState(state, { pid: 7, alive: false }, at(3 * BLIND_RECHECK_MS))).toBeNull();
    expect(currentBlindState(state, { pid: 8, alive: true }, at(3 * BLIND_RECHECK_MS))).toBeNull();
  });
  it('a sighted record never shows', () => {
    expect(currentBlindState({ ...state, status: 'sighted' }, { pid: 7, alive: true })).toBeNull();
  });
});

describe('probe abort (#1300)', () => {
  it('an aborted probe (engine exiting) is inconclusive and returns promptly', async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blind-abort-'));
    try {
      fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
      const ac = new AbortController();
      const started = Date.now();
      const pending = probeGhAuth({ env: { PATH: `${bin}:/usr/bin:/bin` }, signal: ac.signal });
      setTimeout(() => ac.abort(), 100);
      expect(await pending).toMatchObject({ ok: 'inconclusive' });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('blindCheckEnabled (#1300)', () => {
  it('is on unless explicitly turned off', () => {
    expect(blindCheckEnabled({})).toBe(true);
    expect(blindCheckEnabled({ DOSSIER_SCHED_BLIND_CHECK: 'OFF' })).toBe(false);
    expect(blindCheckEnabled({ DOSSIER_SCHED_BLIND_CHECK: '0' })).toBe(true);
  });
});

describe('stderrTail redaction (#1306)', () => {
  it('redacts a home path before cutting, so no fragment of it survives the cut', () => {
    const tail = stderrTail(`/home/alice/work/some/long/path ${'x'.repeat(374)}`);
    expect(tail).not.toContain('alice');
    expect(tail).toContain('<local>/path');
  });
});
