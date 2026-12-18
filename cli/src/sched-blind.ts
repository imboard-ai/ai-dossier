/**
 * #1300: detect and report a BLIND engine — one whose own `gh` cannot read the
 * project's repository. On hcc an engine ran 3.5 days with an unauthenticated
 * `/usr/bin/gh` (#1299): every poll failed with `ground-truth-unreachable`,
 * nothing landed, and because the lease heartbeat stayed healthy `sched status`
 * looked normal and no alert fired.
 *
 * The monitor probes `gh api repos/{owner}/{repo}` with the engine's own
 * environment — at start (preflight), every `recheckMs`, and on the first
 * `ground-truth-unreachable` a tick journals while sighted. It journals
 * `engine-blind` / `engine-sighted` on TRANSITIONS only, raises the alert on
 * going blind, and persists its state to `engine-blind.json` in the store dir
 * so `sched status` / `sched service status` (other processes) can print the
 * BLIND line. The engine keeps running while blind: dispatch-only work still
 * has value.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AlertNotifier, Journal } from '@ai-dossier/sched';

export const BLIND_STATE_FILE = 'engine-blind.json';
/** Default periodic recheck (#1300: "about 10 minutes"). */
export const BLIND_RECHECK_MS = 10 * 60 * 1000;
/** Operator/test override of `BLIND_RECHECK_MS` (milliseconds, positive integer). */
export const BLIND_RECHECK_ENV = 'DOSSIER_SCHED_BLIND_RECHECK_MS';

export function blindRecheckMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env[BLIND_RECHECK_ENV]);
  return Number.isInteger(n) && n > 0 ? n : BLIND_RECHECK_MS;
}
/** The probe is one small API call — a hung `gh` must not stall a tick for long. */
export const BLIND_PROBE_TIMEOUT_MS = 20_000;
const STDERR_TAIL_CHARS = 400;

export type BlindReason =
  | 'gh-not-found'
  | 'gh-unauthenticated'
  | 'gh-forbidden'
  | 'gh-timeout'
  | 'gh-api-failed';

export type GhProbeResult =
  | { ok: true; ghPath: string | null }
  | { ok: false; reason: BlindReason; ghPath: string | null; stderrTail: string };

export interface BlindState {
  status: 'blind' | 'sighted';
  /** Onset of the current status (ISO). */
  since: string;
  /** Last probe (ISO) — drives the recheck cadence across `--once` runs too. */
  checked_at: string;
  gh_path: string | null;
  reason?: BlindReason;
  detail?: string;
  pid: number;
}

/** First executable `gh` on `envPath` — what the engine's own `spawn('gh')` would run. */
export function resolveGhPath(envPath: string | undefined = process.env.PATH): string | null {
  for (const dir of (envPath ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, 'gh');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

/** Map a failed `gh api` call to the reason the BLIND line names. */
export function classifyGhFailure(stderr: string, opts: { timedOut?: boolean } = {}): BlindReason {
  if (opts.timedOut) return 'gh-timeout';
  if (
    /gh auth login|not logged in|authentication required|bad credentials|HTTP 401|GH_TOKEN/i.test(
      stderr
    )
  ) {
    return 'gh-unauthenticated';
  }
  if (/HTTP 403|HTTP 404|resource not accessible|must have (push|admin|read)/i.test(stderr)) {
    // 404 is what GitHub returns for a private repository the token cannot see.
    return 'gh-forbidden';
  }
  return 'gh-api-failed';
}

export function stderrTail(stderr: string): string {
  const trimmed = stderr.trim().replace(/\s+/g, ' ');
  return trimmed.length > STDERR_TAIL_CHARS ? `…${trimmed.slice(-STDERR_TAIL_CHARS)}` : trimmed;
}

export interface GhProbeOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Injectable for tests — defaults to `spawnSync`. */
  spawn?: typeof spawnSync;
}

/**
 * `gh api repos/{owner}/{repo}` with the engine's own environment. `gh` fills
 * the placeholders from the cwd's git remote without the network, so the probe
 * works exactly when `gh repo view` (and so `resolveProjectRepo`) cannot.
 */
export function probeGhAuth(opts: GhProbeOptions = {}): GhProbeResult {
  const env = opts.env ?? process.env;
  const ghPath = resolveGhPath(env.PATH);
  if (ghPath === null) {
    return { ok: false, reason: 'gh-not-found', ghPath, stderrTail: 'no gh on PATH' };
  }
  const run = opts.spawn ?? spawnSync;
  const res = run(ghPath, ['api', 'repos/{owner}/{repo}', '--silent'], {
    cwd: opts.cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: opts.timeoutMs ?? BLIND_PROBE_TIMEOUT_MS,
  });
  if (res.status === 0) return { ok: true, ghPath };
  const stderr = String(res.stderr ?? '');
  const err = res.error as NodeJS.ErrnoException | undefined;
  const timedOut = err?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM';
  if (err?.code === 'ENOENT') {
    return { ok: false, reason: 'gh-not-found', ghPath, stderrTail: err.message };
  }
  return {
    ok: false,
    reason: classifyGhFailure(stderr, { timedOut }),
    ghPath,
    stderrTail: stderrTail(stderr || err?.message || `exit ${res.status ?? res.signal}`),
  };
}

export function readBlindState(stateDir: string): BlindState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, BLIND_STATE_FILE), 'utf8'));
    return raw !== null &&
      typeof raw === 'object' &&
      (raw.status === 'blind' || raw.status === 'sighted')
      ? (raw as BlindState)
      : null;
  } catch {
    return null;
  }
}

function writeBlindState(stateDir: string, state: BlindState): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const file = path.join(stateDir, BLIND_STATE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    process.stderr.write(
      `⚠ sched: could not record engine-blind state: ${(err as Error).message}\n`
    );
  }
}

const REASON_TEXT: Record<BlindReason, string> = {
  'gh-not-found': 'no gh on the engine PATH',
  'gh-unauthenticated': 'gh unauthenticated',
  'gh-forbidden': 'gh cannot read the repository',
  'gh-timeout': 'gh timed out',
  'gh-api-failed': 'gh api failed',
};

/** The top line `sched status` / `sched service status` print while blind; null when sighted/unknown. */
export function blindStatusLine(state: BlindState | null): string | null {
  if (state === null || state.status !== 'blind') return null;
  const reason = state.reason !== undefined ? REASON_TEXT[state.reason] : 'gh cannot reach GitHub';
  return `ENGINE BLIND: ${reason} (since ${state.since}, gh=${state.gh_path ?? 'none'}) — every GitHub poll fails; nothing will be verified or merged until gh works for the engine`;
}

/**
 * Bytes appended to events.jsonl since the last read — the tick may run in a
 * worker thread with its own Journal, so the file is the only shared channel.
 */
export function createJournalTail(file: string): () => string {
  let offset = fileSize(file);
  return () => {
    const size = fileSize(file);
    if (size < offset) offset = 0; // truncated/replaced
    if (size === offset) return '';
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      offset = size;
      return buf.toString('utf8');
    } catch {
      return '';
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

export interface BlindMonitorOptions {
  stateDir: string;
  journal: Pick<Journal, 'append'>;
  probe: () => GhProbeResult;
  notify?: AlertNotifier;
  now?: () => Date;
  recheckMs?: number;
  pid?: number;
}

export interface BlindMonitor {
  /** Probe unconditionally (engine start). */
  preflight(): BlindState;
  /**
   * After a tick: probe when the recheck interval elapsed, or — while sighted —
   * when this tick journaled a `ground-truth-unreachable`. Returns the state
   * when a probe ran, else null.
   */
  afterTick(tickJournal?: string): BlindState | null;
  current(): BlindState | null;
}

export function createBlindMonitor(opts: BlindMonitorOptions): BlindMonitor {
  const now = opts.now ?? (() => new Date());
  const recheckMs = opts.recheckMs ?? blindRecheckMs();
  const pid = opts.pid ?? process.pid;
  // The persisted state carries across restarts and `--once` runs: a restart
  // while still blind must not journal (or alert) a second `engine-blind`.
  let state = readBlindState(opts.stateDir);

  const check = (): BlindState => {
    const at = now();
    const iso = at.toISOString();
    const res = opts.probe();
    const wasBlind = state?.status === 'blind';
    if (res.ok) {
      state = {
        status: 'sighted',
        since: wasBlind || state === null ? iso : state.since,
        checked_at: iso,
        gh_path: res.ghPath,
        pid,
      };
      if (wasBlind) {
        opts.journal.append(
          {
            event: 'engine-sighted',
            gh_path: res.ghPath,
            detail: 'gh can read the repository again',
          },
          at
        );
        process.stderr.write(`✓ sched: engine sighted again — gh=${res.ghPath ?? 'none'}\n`);
      }
    } else {
      state = {
        status: 'blind',
        since: wasBlind && state !== null ? state.since : iso,
        checked_at: iso,
        gh_path: res.ghPath,
        reason: res.reason,
        detail: res.stderrTail,
        pid,
      };
      if (!wasBlind) {
        opts.journal.append(
          {
            event: 'engine-blind',
            reason: res.reason,
            gh_path: res.ghPath,
            detail: res.stderrTail,
          },
          at
        );
        const line = blindStatusLine(state) as string;
        process.stderr.write(`⚠ sched: ${line}\n`);
        try {
          opts.notify?.({
            kind: 'engine-blind',
            message: `${line}. gh stderr: ${res.stderrTail}`,
          });
        } catch {
          // The alert is advisory; a blind engine's own gh comment will often fail too.
        }
      }
    }
    writeBlindState(opts.stateDir, state);
    return state;
  };

  return {
    preflight: check,
    afterTick(tickJournal = '') {
      const last = state === null ? Number.NaN : Date.parse(state.checked_at);
      const due = !Number.isFinite(last) || now().getTime() - last >= recheckMs;
      const unreachableOnset =
        state?.status !== 'blind' && tickJournal.includes('"event":"ground-truth-unreachable"');
      return due || unreachableOnset ? check() : null;
    },
    current: () => state,
  };
}
