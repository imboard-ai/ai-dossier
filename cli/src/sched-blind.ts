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
 * going blind (its comment usually fails with the same `gh`, so
 * `sched-blind-alert.ts` raises it again from outside the engine, #1306), and persists its state to `engine-blind.json` in the store dir
 * so `sched status` / `sched service status` (other processes) can print the
 * BLIND line. The engine keeps running while blind: dispatch-only work still
 * has value.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactHomePaths } from '@ai-dossier/core';
import type { AlertNotifier, Journal } from '@ai-dossier/sched';
import { alertCommentedSince } from './sched-alert';

export const BLIND_STATE_FILE = 'engine-blind.json';
/** Default periodic recheck (#1300: "about 10 minutes"). */
export const BLIND_RECHECK_MS = 10 * 60 * 1000;
/** Operator/test override of `BLIND_RECHECK_MS` (milliseconds, positive integer). */
export const BLIND_RECHECK_ENV = 'DOSSIER_SCHED_BLIND_RECHECK_MS';

export function positiveIntEnv(name: string, fallback: number, env: NodeJS.ProcessEnv): number {
  const n = Number(env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function blindRecheckMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntEnv(BLIND_RECHECK_ENV, BLIND_RECHECK_MS, env);
}
/**
 * `off` disables the probe entirely — for a project with no GitHub remote, or
 * a test harness exercising something else. Never the default.
 */
export const BLIND_CHECK_ENV = 'DOSSIER_SCHED_BLIND_CHECK';

export function blindCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BLIND_CHECK_ENV]?.toLowerCase() !== 'off';
}
/** The probe is one small API call; it runs async, so a hung `gh` never blocks the event loop. */
export const BLIND_PROBE_TIMEOUT_MS = 15_000;
const STDERR_TAIL_CHARS = 400;

export type BlindReason =
  | 'gh-not-found'
  | 'gh-unauthenticated'
  | 'gh-forbidden'
  | 'gh-timeout'
  | 'gh-api-failed';

export type GhProbeResult =
  | { ok: true; ghPath: string | null }
  | { ok: false; reason: BlindReason; ghPath: string | null; stderrTail: string }
  /**
   * The probe proved nothing — `gh` was killed by a signal it did not get from
   * our own timeout (e.g. `systemctl stop` signalling the whole cgroup). The
   * monitor keeps its current state instead of flipping to blind.
   */
  | { ok: 'inconclusive'; ghPath: string | null; detail: string };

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
  // Redact first: a cut inside a home path leaves a fragment no redactor recognises.
  const trimmed = redactHomePaths(stderr).trim().replace(/\s+/g, ' ');
  return trimmed.length > STDERR_TAIL_CHARS ? `…${trimmed.slice(-STDERR_TAIL_CHARS)}` : trimmed;
}

/** What one `gh` run reported — the seam tests inject instead of a real process. */
export interface GhRunOutcome {
  /** Exit code; null when killed by a signal. */
  code: number | null;
  signal: string | null;
  stderr: string;
  /** True only when OUR timeout killed it. */
  timedOut: boolean;
  /** Spawn-level failure code (`ENOENT`, `EACCES`, …). */
  errorCode?: string;
  errorMessage?: string;
}

export type GhRunner = (
  file: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
) => Promise<GhRunOutcome>;

const execFileRunner: GhRunner = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        encoding: 'utf8',
        timeout: opts.timeoutMs,
        // A gh that ignores SIGTERM must not outlive the timeout.
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      },
      (error, _stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, signal: null, stderr: String(stderr ?? ''), timedOut: false });
          return;
        }
        const e = error as NodeJS.ErrnoException & {
          code?: number | string;
          killed?: boolean;
          signal?: string | null;
        };
        resolve({
          code: typeof e.code === 'number' ? e.code : null,
          signal: e.signal ?? null,
          stderr: String(stderr ?? ''),
          // execFile sets `killed` only when it sent the kill itself (the timeout).
          timedOut: e.killed === true,
          ...(typeof e.code === 'string' ? { errorCode: e.code } : {}),
          errorMessage: e.message,
        });
      }
    );
  });

export interface GhProbeOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /**
   * `owner/name` when already known — probed explicitly. Otherwise the
   * `{owner}/{repo}` placeholders, which `gh` fills from the cwd's git remote
   * WITHOUT the network: the probe works exactly when `gh repo view` (and so
   * `resolveProjectRepo`) cannot.
   */
  repo?: string;
  /** Aborts an in-flight probe (engine exit) — the result is inconclusive. */
  signal?: AbortSignal;
  /** Injectable for tests — defaults to an async `execFile`. */
  run?: GhRunner;
}

/** `gh api repos/<repo>` with the engine's own environment, async (never blocks a tick). */
export async function probeGhAuth(opts: GhProbeOptions = {}): Promise<GhProbeResult> {
  const env = opts.env ?? process.env;
  const ghPath = resolveGhPath(env.PATH);
  if (ghPath === null) {
    return { ok: false, reason: 'gh-not-found', ghPath, stderrTail: 'no gh on PATH' };
  }
  const run = opts.run ?? execFileRunner;
  const res = await run(ghPath, ['api', `repos/${opts.repo ?? '{owner}/{repo}'}`, '--silent'], {
    cwd: opts.cwd,
    env,
    timeoutMs: opts.timeoutMs ?? BLIND_PROBE_TIMEOUT_MS,
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  if (res.code === 0) return { ok: true, ghPath };
  if (res.errorCode === 'ABORT_ERR' || opts.signal?.aborted) {
    return { ok: 'inconclusive', ghPath, detail: 'probe aborted (engine stopping)' };
  }
  if (res.errorCode === 'ENOENT' || res.errorCode === 'EACCES') {
    return {
      ok: false,
      reason: 'gh-not-found',
      ghPath,
      stderrTail: res.errorMessage ?? res.errorCode,
    };
  }
  if (!res.timedOut && res.signal !== null) {
    return { ok: 'inconclusive', ghPath, detail: `gh killed by ${res.signal}` };
  }
  return {
    ok: false,
    reason: classifyGhFailure(res.stderr, { timedOut: res.timedOut }),
    ghPath,
    stderrTail: stderrTail(
      res.stderr || res.errorMessage || `exit ${res.code ?? res.signal ?? 'unknown'}`
    ),
  };
}

export function readBlindState(stateDir: string): BlindState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, BLIND_STATE_FILE), 'utf8'));
    return raw !== null &&
      typeof raw === 'object' &&
      (raw.status === 'blind' || raw.status === 'sighted') &&
      Number.isFinite(Date.parse(raw.since)) &&
      Number.isFinite(Date.parse(raw.checked_at))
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

/**
 * The blind state `sched status` / `sched service status` should report: the
 * recorded state only while it describes a running engine — the live lease
 * holder's own record, or one probed within two recheck intervals (a `--once`
 * timer engine holds no lease between runs). A blind engine that stopped or
 * died must not leave a BLIND line behind forever; the stale lease reports that.
 */
export function currentBlindState(
  state: BlindState | null,
  lease: { pid: number; alive: boolean } | null,
  now: Date = new Date(),
  recheckMs: number = blindRecheckMs()
): BlindState | null {
  if (state === null || state.status !== 'blind') return null;
  if (lease?.alive === true && lease.pid === state.pid) return state;
  const age = now.getTime() - Date.parse(state.checked_at);
  return Number.isFinite(age) && age <= 2 * recheckMs ? state : null;
}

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
  probe: () => Promise<GhProbeResult>;
  notify?: AlertNotifier;
  now?: () => Date;
  recheckMs?: number;
  pid?: number;
}

export interface BlindMonitor {
  /** Probe unconditionally (engine start). */
  preflight(): Promise<BlindState | null>;
  /**
   * After a tick: probe when the recheck interval elapsed, or — while sighted —
   * when this tick journaled a `ground-truth-unreachable`. Each such tick opens
   * a unit's unreachable streak (the engine dedups the event per streak), so
   * this stays a handful of probes. Returns the state when a probe ran, else null.
   */
  afterTick(tickJournal?: string): Promise<BlindState | null>;
  current(): BlindState | null;
}

export function createBlindMonitor(opts: BlindMonitorOptions): BlindMonitor {
  const now = opts.now ?? (() => new Date());
  const recheckMs = opts.recheckMs ?? blindRecheckMs();
  const pid = opts.pid ?? process.pid;
  // The persisted state carries across restarts and `--once` runs: rechecks
  // while still blind never journal (or alert) a second `engine-blind`. A NEW
  // engine process (different pid) still announces it once at its start, so
  // the journal after each `engine-started` says whether that engine is blind.
  let state = readBlindState(opts.stateDir);

  const check = async (atStart: boolean): Promise<BlindState | null> => {
    const res = await opts.probe();
    const at = now();
    const iso = at.toISOString();
    if (res.ok === 'inconclusive') {
      process.stderr.write(`⚠ sched: engine-blind probe inconclusive (${res.detail})\n`);
      return state;
    }
    // A `--once` timer engine is a new pid every run: only a START announces a
    // carried-over blind state, so cron runs never journal it per run.
    const carried = atStart && state?.status === 'blind' && state.pid !== pid;
    const wasBlind = state?.status === 'blind' && !carried;
    if (res.ok) {
      state = {
        status: 'sighted',
        since: wasBlind || carried || state === null ? iso : state.since,
        checked_at: iso,
        gh_path: res.ghPath,
        pid,
      };
      if (wasBlind || carried) {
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
        since: (wasBlind || carried) && state !== null ? state.since : iso,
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
            detail: carried
              ? `still blind since ${state.since}: ${res.stderrTail}`
              : res.stderrTail,
          },
          at
        );
        const line = blindStatusLine(state) as string;
        process.stderr.write(`⚠ sched: ${line}\n`);
        try {
          // A restart into the same episode does not repeat a comment already made for it (#1306).
          if (!(carried && alertCommentedSince(opts.stateDir, 'engine-blind', state.since))) {
            opts.notify?.({
              kind: 'engine-blind',
              message: `${line}. gh stderr: ${res.stderrTail}`,
            });
          }
        } catch {
          // The alert is advisory; a blind engine's own gh comment will often fail too.
        }
      }
    }
    writeBlindState(opts.stateDir, state);
    return state;
  };

  return {
    preflight: () => check(true),
    async afterTick(tickJournal = '') {
      const last = state === null ? Number.NaN : Date.parse(state.checked_at);
      const due = !Number.isFinite(last) || now().getTime() - last >= recheckMs;
      const unreachableOnset =
        state?.status !== 'blind' && tickJournal.includes('"event":"ground-truth-unreachable"');
      return due || unreachableOnset ? check(false) : null;
    },
    current: () => state,
  };
}
