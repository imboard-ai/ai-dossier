/**
 * Tracked `cap run` launcher for the sched engine (#1233).
 *
 * `spawnSync` gave the engine no pid until the gate had finished, kept the
 * gate in the engine's process group, and left nothing behind when the engine
 * died mid-gate — so a restarted engine launched a duplicate gate that
 * collided with the orphaned one. This launcher:
 *
 *   - starts `ai-dossier cap run <id>` through a tiny `/bin/sh` wrapper in its
 *     OWN process group (`detached`), output and exit status going to files in
 *     a private run directory (no pipe a descendant can hold open);
 *   - records the run in the in-flight registry (`@ai-dossier/sched`
 *     `writeInFlight`) BEFORE it starts waiting — pid, start time, worktree,
 *     HEAD — so `sched status`, the stale-lease alert and the next engine see it;
 *   - waits synchronously (the batch state machine is synchronous) by polling,
 *     and on its timeout kills the whole process group;
 *   - on entry, ADOPTS a recorded run for the same worktree + capability: a
 *     live one is waited for (never duplicated), a finished one is consumed
 *     when it ran against the same HEAD; anything else — including a KNOWN
 *     change of the uncommitted state, the capability's declaration or the
 *     batch variables (#1303) — is discarded. A run is adopted at most once
 *     after it finished (#1314): its record goes, so the next attempt launches,
 *     but a launcher that is still alive keeps the run directory it reads;
 *   - #1303: journals every step of the gate's life when the caller passes a
 *     journal (`gate-launched` … `gate-finished`);
 *   - #1301: inside the engine's tick worker it honours the engine's stop
 *     (`engine-stop-control.ts`, installed per thread by the worker): once a
 *     stop is raised no new gate launches (the worker parks `launch-refused`),
 *     and the poll wait wakes at once and parks `gate-in-flight` while the gate
 *     is recorded and still running, so the engine can exit and the next one
 *     adopt it. An unrecordable gate is refused before the go-file is written.
 *
 * It returns the same `SpawnSyncReturns`-shaped result the legacy path does, so
 * verdict resolution (`resolveVerdict` in cap-envelope.ts) is shared. Two
 * deliberate differences from `spawnSync`: output larger than `maxBuffer` is
 * truncated to its TAIL (noted in the diagnostics) instead of failing ENOBUFS,
 * and a timeout kills the gate's whole process group, not just `cap run`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { type SpawnSyncReturns, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureInFlightDir,
  episodeCommand,
  type GateDiscardReason,
  type GateIdentity,
  gateIdentityMismatch,
  gateResultFresh,
  gateStopCommand,
  hasLiveGateReaders,
  IN_FLIGHT_RUN_DIR_PREFIX,
  IN_FLIGHT_RUN_FILES,
  type InFlightCapRun,
  inFlightAlive,
  inFlightFinished,
  type Journal,
  type JournalEvent,
  type JournalEventName,
  pidExists,
  procStartTime,
  readInFlight,
  removeInFlight,
  sweepOrphanRunDirs,
  takeInFlight,
  writeInFlight,
} from '@ai-dossier/sched';
import { CAP_ENVELOPE_FILE_ENV } from './capability';
import {
  canPark,
  noteStopBlocked,
  parkForStop,
  sleepSync,
  stopRequested,
  waitOrStop,
} from './engine-stop-control';
import { readGateIdentity, type WorktreeIdentity } from './gate-identity';

/**
 * Serialize only registry mutations (#1318), never identity probes or waits.
 * Lock the permanent directory inode, not a record that gets replaced. The
 * inherited open description stays locked after flock exits (as in sched's
 * state guard), and the kernel releases it even on launcher death.
 */
function withRegistryLock<T>(dir: string, fn: () => T): T {
  ensureInFlightDir(dir);
  if (process.platform !== 'linux') {
    // No util-linux flock on macOS. SQLite's writer lock also dies with
    // the process. This file contains no data and must never be replaced.
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path.join(dir, '.registry-lock'));
    try {
      db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
      return fn();
    } finally {
      db.close();
    }
  }
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const result = spawnSync('/usr/bin/flock', ['-x', '-w', '10', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      timeout: 11000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Cannot lock gate registry: ${dir}`);
    return fn();
  } finally {
    fs.closeSync(fd);
  }
}

/** Poll cadence while waiting for a gate. */
export const TRACKED_POLL_MS = 500;
/** Grace between SIGTERM and SIGKILL to the gate's process group on timeout. */
export const TRACKED_KILL_GRACE_MS = 5_000;
/** Poll cadence inside that grace. */
const KILL_GRACE_POLL_MS = 100;

/** `sh` exit code for "command not found". */
const SH_NOT_FOUND = 127;
/** `sh` reports a signal-killed child as 128 + the signal number. */
const SH_SIGNAL_EXIT_BASE = 128;

/**
 * Waits for the launcher's go-file (`$3`), then runs `cap run <id>` and records
 * its exit status atomically. `$1` = the capability id, `$2` = the run
 * directory's `IN_FLIGHT_RUN_FILES.status` path, `$3` = its go-file. The
 * launcher creates the go-file only AFTER the in-flight record is on disk, so
 * a gate never runs unrecorded; a launcher that dies in between leaves a
 * wrapper that gives up after ~10 s without running anything (exit 125, no
 * status — the record then reads as dead and is discarded). All three are
 * positional arguments — never interpolated into the script.
 */
const WRAPPER_SCRIPT =
  'i=0; while [ ! -e "$3" ]; do i=$((i+1)); [ "$i" -gt 200 ] && exit 125; sleep 0.05; done; ' +
  'ai-dossier cap run "$1"; s=$?; echo "$s" > "$2.tmp" && mv "$2.tmp" "$2"';

/** Go-file inside a run directory (see {@link WRAPPER_SCRIPT}). */
const GO_FILE = 'go';

export interface TrackedCapRun {
  spawned: SpawnSyncReturns<string>;
  /** The run directory's envelope file (read by the caller's verdict resolution). */
  envelopeFile: string;
  /** Adoption / launch notes for the caller's diagnostics. */
  notes: string[];
  /** Journal the verdict (#1303). Call BEFORE {@link release}, so a crash in between loses nothing. */
  settle: (verdict: GateVerdictRecord) => void;
  /**
   * Release after reading the envelope. Drop the record, keeping the run
   * directory for other readers, a waiting launcher or discarded diagnostics.
   */
  release: () => void;
}

/** What {@link TrackedCapRun.settle} journals about a finished gate. */
export interface GateVerdictRecord {
  outcome: NonNullable<JournalEvent['outcome']>;
  durationMs?: number | null;
  /** Why the gate did not pass. */
  detail?: string;
}

/** Where a gate's lifecycle is journaled, and who the gate is for (#1303). */
export interface GateJournal {
  journal: Pick<Journal, 'append'>;
  unit?: string;
  issue?: number;
  /** Hash of the batch variables this caller runs the gate with. */
  contextHash?: string;
  /** Extra detail for the launch record. */
  launchDetail?: string;
}

interface TrackedOpts {
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  inFlightDir: string;
  maxBuffer: number;
  gate?: GateJournal;
  /** The verdict in a finished run, for a gate that is discarded unread (#1303). */
  outcomeOf?: (spawned: SpawnSyncReturns<string>, envelopeFile: string) => JournalEvent['outcome'];
}

/** Journal one lifecycle event of `record`'s gate. */
function journalGate(
  gate: GateJournal | undefined,
  event: JournalEventName,
  record: InFlightCapRun,
  extra: Partial<JournalEvent> = {}
): void {
  gate?.journal.append({
    event,
    ...(gate.unit !== undefined ? { unit: gate.unit } : {}),
    ...(gate.issue !== undefined ? { issue: gate.issue } : {}),
    capability: record.capability,
    cwd: record.cwd,
    pid: record.pid,
    launcher_pid: record.launcher_pid,
    started_at: record.started_at,
    head: record.head,
    outcome: null,
    ...extra,
  });
}

/** `context_hash` of a gate that is given no batch variables: known, not unknown. */
const NO_CONTEXT = 'none';

/** The worktree's identity now, as a gate run for `gate` would be recorded. */
function currentIdentity(
  capabilityId: string,
  worktree: string,
  gate: GateJournal | undefined
): WorktreeIdentity & GateIdentity {
  return {
    ...readGateIdentity(capabilityId, worktree),
    context_hash: gate?.contextHash ?? NO_CONTEXT,
  };
}

/** `atLaunch` when it was still the same at the end, else null (unknown). */
function stable(atLaunch: string | null | undefined, atEnd: string | null): string | null {
  return atLaunch === atEnd ? (atLaunch ?? null) : null;
}

/** Last `maxBytes` of a file ('' when absent), and whether it was cut. */
function readTail(file: string, maxBytes: number): { text: string; truncated: boolean } {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return { text: '', truncated: false };
  }
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, size - length);
    return { text: buf.subarray(0, read).toString('utf-8'), truncated: size > maxBytes };
  } finally {
    fs.closeSync(fd);
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // group already gone
  }
}

/** Another live process (not this one) — the launcher of a run we adopted, say. */
function otherProcessAlive(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidExists(pid);
}

function errno(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

// Only manual resume waits need a terminal hint. This context spans both
// the aggregate suite and member capability runners.
const manualResume = new AsyncLocalStorage<boolean>();
export function withResumeHints<T>(run: () => T): T {
  return manualResume.run(true, run);
}

/**
 * Wait for a recorded run to finish (its wrapper wrote a status) or die. At
 * `deadlineMs` the whole process group is killed — but only while
 * `inFlightAlive` still confirms it is OUR gate (identity-checked: a recycled
 * pid never gets a group signal). Returns whether it timed out.
 *
 * #1301: a stop wakes this wait at once. A `parkable` (recorded) gate that is
 * still running is left for the next engine to adopt — the worker parks here
 * instead of holding the stop until the gate's whole budget (or the
 * stop-timeout) runs out. A gate that is not parkable keeps the wait, and the
 * main thread is told once which gate holds the stop.
 */
function waitForRun(
  record: InFlightCapRun,
  deadlineMs: number,
  opts: { parkable: boolean }
): { timedOut: boolean } {
  const statusFile = path.join(record.run_dir, IN_FLIGHT_RUN_FILES.status);
  let blockedNoted = false;
  let hint = manualResume.getStore() && opts.parkable;
  for (;;) {
    if (fs.existsSync(statusFile)) return { timedOut: false };
    if (!inFlightAlive(record)) return { timedOut: false };
    if (Date.now() >= deadlineMs) break;
    if (hint) {
      process.stderr.write(
        `Waiting for ${record.capability} pid ${record.pid}. Ctrl-C leaves it running for adoption by the next engine or resume. To stop it: ${gateStopCommand(record.pid)}\n`
      );
      hint = false;
    }
    const stop = waitOrStop(Math.min(TRACKED_POLL_MS, Math.max(1, deadlineMs - Date.now())));
    if (!stop || fs.existsSync(statusFile) || !inFlightAlive(record)) continue;
    if (opts.parkable && canPark()) {
      parkForStop({
        kind: 'gate-in-flight',
        capability: record.capability,
        pid: record.pid,
        startedAt: record.started_at,
        cwd: record.cwd,
        runDir: record.run_dir,
      });
    }
    if (!blockedNoted) {
      blockedNoted = true;
      noteStopBlocked({
        kind: 'gate-unrecorded',
        capability: record.capability,
        pid: record.pid,
        cwd: record.cwd,
      });
    }
  }
  if (inFlightAlive(record)) signalGroup(record.pid, 'SIGTERM');
  const graceEnd = Date.now() + TRACKED_KILL_GRACE_MS;
  while (Date.now() < graceEnd && inFlightAlive(record) && !fs.existsSync(statusFile)) {
    sleepSync(KILL_GRACE_POLL_MS);
  }
  if (inFlightAlive(record)) signalGroup(record.pid, 'SIGKILL');
  return { timedOut: true };
}

/** Build the `spawnSync`-shaped result from a run directory. */
function collect(
  record: InFlightCapRun,
  timedOut: boolean,
  maxBuffer: number,
  notes: string[]
): SpawnSyncReturns<string> {
  const dir = record.run_dir;
  const out = readTail(path.join(dir, IN_FLIGHT_RUN_FILES.stdout), maxBuffer);
  const err = readTail(path.join(dir, IN_FLIGHT_RUN_FILES.stderr), maxBuffer);
  if (out.truncated || err.truncated) {
    notes.push(`output truncated to its last ${maxBuffer} bytes`);
  }
  let code: number | null = null;
  try {
    const raw = fs.readFileSync(path.join(dir, IN_FLIGHT_RUN_FILES.status), 'utf-8').trim();
    code = /^(0|[1-9]\d{0,2})$/.test(raw) && Number(raw) <= 255 ? Number(raw) : null;
  } catch {
    code = null;
  }
  let status: number | null = code;
  let signal: NodeJS.Signals | null = null;
  let error: Error | undefined;
  if (code !== null && code > SH_SIGNAL_EXIT_BASE) {
    // `$?` of a signal-killed `cap run` — report it the way spawnSync would.
    const name = Object.entries(os.constants.signals).find(
      ([, n]) => n === code - SH_SIGNAL_EXIT_BASE
    )?.[0];
    if (name !== undefined) {
      status = null;
      signal = name as NodeJS.Signals;
    }
  }
  if (timedOut) {
    // Our own deadline fired: ETIMEDOUT exactly like spawnSync, whatever the
    // wrapper managed to record during the kill grace.
    error = errno(
      `cap run ${record.capability} ETIMEDOUT after ${record.timeout_ms}ms`,
      'ETIMEDOUT'
    );
    status = null;
    signal = signal ?? 'SIGTERM';
  } else if (
    code === SH_NOT_FOUND &&
    !fs.existsSync(path.join(dir, IN_FLIGHT_RUN_FILES.envelope))
  ) {
    // `sh` could not find `ai-dossier` on PATH — spawnSync's ENOENT.
    error = errno('spawnSync ai-dossier ENOENT', 'ENOENT');
    status = null;
  }
  return {
    pid: record.pid,
    output: [null, out.text, err.text],
    stdout: out.text,
    stderr: err.text,
    status,
    signal,
    ...(error !== undefined ? { error } : {}),
  };
}

function trackedResult(
  record: InFlightCapRun,
  opts: TrackedOpts,
  run: {
    timedOut: boolean;
    notes: string[];
    release: () => void;
    /** The worktree's identity once the gate was over. */
    after: WorktreeIdentity;
  }
): TrackedCapRun {
  const { timedOut, notes, release, after } = run;
  const spawned = collect(record, timedOut, opts.maxBuffer, notes);
  const context_hash = record.context_hash ?? null;
  const change = gateIdentityMismatch(record, { ...after, context_hash }, { strict: true });
  // A wrapper can write a plausible ok envelope before losing its pipe.
  // Never let an unverified tree produce even a one-shot success verdict.
  if (spawned.status === 0 && change !== null) {
    notes.push(`invalidated gate success: ${change}`);
    spawned.status = null;
  }
  return {
    spawned,
    envelopeFile: path.join(record.run_dir, IN_FLIGHT_RUN_FILES.envelope),
    notes,
    settle: (verdict) => {
      if (timedOut) {
        journalTimeout(opts.gate, record);
        return;
      }
      const cause = after.treeUnknown !== undefined ? ` (${after.treeUnknown})` : '';
      const details = [
        verdict.detail,
        change !== null ? `${change}${cause} while the gate ran — not reusable` : undefined,
      ].filter((d) => d !== undefined);
      journalGate(opts.gate, 'gate-finished', record, {
        head: stable(record.head, after.head),
        tree: stable(record.tree, after.tree),
        capability_hash: stable(record.capability_hash, after.capability_hash),
        context_hash,
        outcome: verdict.outcome,
        duration_ms: verdict.durationMs ?? null,
        ...(details.length > 0 ? { detail: details.join('; ') } : {}),
      });
    },
    release,
  };
}

function journalTimeout(gate: GateJournal | undefined, record: InFlightCapRun): void {
  journalGate(gate, 'gate-timeout', record, {
    outcome: 'no-verdict',
    detail: `killed after its ${record.timeout_ms} ms budget`,
  });
}

// Reader markers belong to one run, so a late release never changes the
// next run's ownership. Only touch real run directories, not symlinks.
function pinReader(record: InFlightCapRun): void {
  const pid = process.pid;
  if (!fs.lstatSync(record.run_dir).isDirectory()) throw new Error('Invalid gate directory');
  // The registry lock serializes replacement of stale pins after PID reuse.
  const marker = path.join(record.run_dir, `reader-${pid}`);
  fs.rmSync(marker, { force: true });
  fs.writeFileSync(marker, String(procStartTime(pid) ?? ''), { flag: 'wx', mode: 0o600 });
}

function releaseRun(
  dir: string,
  record: InFlightCapRun,
  launcher = false,
  discarded = false
): void {
  try {
    withRegistryLock(dir, () => {
      const run = record.run_dir;
      if (!fs.lstatSync(run, { throwIfNoEntry: false })?.isDirectory()) {
        takeInFlight(dir, record);
        return;
      }
      const released = path.join(run, 'launcher-released');
      fs.rmSync(path.join(run, `reader-${process.pid}`), { force: true });
      const readers = hasLiveGateReaders(run);
      if (launcher && readers) {
        // A failure here can delay orphan cleanup but must not lose a verdict.
        try {
          fs.writeFileSync(released, '', { flag: 'wx', mode: 0o600 });
        } catch {
          // The orphan sweep handles a launcher that cannot mark its release.
        }
      }
      const waitingLauncher =
        !launcher && otherProcessAlive(record.launcher_pid) && !fs.existsSync(released);
      removeInFlight(dir, record, {
        keepRunDir:
          discarded ||
          readers ||
          waitingLauncher ||
          fs.existsSync(path.join(run, IN_FLIGHT_RUN_FILES.discarded)),
      });
    });
  } catch (error) {
    // Cleanup runs in finally. Do not mask an already resolved verdict.
    process.stderr.write(`⚠ sched: could not release gate ${record.pid}: ${String(error)}\n`);
  }
}

/** Pin a finished result before unlocking. A concurrent launcher may release immediately. */
function takeNoted(dir: string, record: InFlightCapRun, notes: string[], discard = false): boolean {
  const taken = withRegistryLock(dir, () => {
    if (readInFlight(dir, record.cwd, record.capability)?.run_dir !== record.run_dir) return false;
    if (discard && fs.lstatSync(record.run_dir, { throwIfNoEntry: false })?.isDirectory()) {
      // Creating a marker resets the orphan sweep clock at discard, even
      // when the launcher died days ago. Later releases must keep the logs.
      try {
        // A previous attempt may have marked this run but failed to claim it.
        const marker = path.join(record.run_dir, IN_FLIGHT_RUN_FILES.discarded);
        fs.rmSync(marker, { force: true });
        fs.writeFileSync(marker, '', {
          flag: 'wx',
          mode: 0o600,
        });
      } catch (error) {
        const now = new Date();
        fs.utimesSync(record.run_dir, now, now);
        process.stderr.write(
          `⚠ sched: cannot mark discarded gate ${record.pid}: ${String(error)}\n`
        );
      }
    }
    if (!takeInFlight(dir, record)) return false;
    if (inFlightFinished(record)) pinReader(record);
    return true;
  });
  if (taken) return true;
  notes.push(
    `${record.capability} pid ${record.pid} (started ${record.started_at}) could not be taken: another process took it, or its record cannot be moved`
  );
  return false;
}

/** Who adopted a run and where its logs are: its record, which says so, is removed. */
function adoptionDetail(record: InFlightCapRun): string {
  return `adopted by pid ${process.pid}; logs ${record.run_dir}`;
}

/** Drop a recorded run whose verdict does not apply, saying why. */
function discardExisting(
  existing: InFlightCapRun,
  reason: GateDiscardReason,
  current: GateIdentity,
  opts: TrackedOpts,
  notes: string[]
): void {
  // Not ours to report or delete once another process took it (#1314).
  if (!takeNoted(opts.inFlightDir, existing, notes, true)) {
    // Another consumer already took it. Only release our own reader pin.
    if (fs.existsSync(path.join(existing.run_dir, `reader-${process.pid}`)))
      releaseRun(opts.inFlightDir, existing);
    return;
  }
  const finished = inFlightFinished(existing);
  const heads = `launched against HEAD ${existing.head ?? 'unknown'}, now ${current.head ?? 'unknown'}, logs ${existing.run_dir}`;
  notes.push(
    `discarded ${finished ? 'stale finished' : 'dead'} in-flight record (pid ${existing.pid}, started ${existing.started_at}): ${reason}, ${heads}`
  );
  let outcome: JournalEvent['outcome'] = 'no-verdict';
  if (finished && opts.outcomeOf !== undefined) {
    // Record the verdict before the diagnostics expire.
    const envelope = path.join(existing.run_dir, IN_FLIGHT_RUN_FILES.envelope);
    outcome = opts.outcomeOf(collect(existing, false, opts.maxBuffer, []), envelope);
  }
  journalGate(opts.gate, 'gate-discarded', existing, { reason, outcome, detail: heads });
  releaseRun(opts.inFlightDir, existing, false, true);
}

/**
 * Wait for a gate that is still running — never launch a duplicate next to it
 * (#1233) — and take its verdict if it still applies; null when it does not.
 */
function adoptLive(
  existing: InFlightCapRun,
  worktree: string,
  opts: TrackedOpts,
  notes: string[]
): TrackedCapRun | null {
  const { capability } = existing;
  notes.push(
    `adopted in-flight ${capability} pid ${existing.pid} started ${existing.started_at} by pid ${existing.launcher_pid}`
  );
  process.stderr.write(
    `▶ sched: adopting in-flight ${capability} (pid ${existing.pid}, started ${existing.started_at}) in ${worktree} instead of launching a duplicate\n`
  );
  journalGate(opts.gate, 'gate-adopted', existing, {
    reason: 'live',
    detail: adoptionDetail(existing),
  });
  const { timedOut } = waitForRun(existing, Date.parse(existing.started_at) + existing.timeout_ms, {
    parkable: true,
  });
  // Read after the wait, which can be long.
  const after = currentIdentity(capability, worktree, opts.gate);
  const mismatch = gateIdentityMismatch(existing, after, { strict: true });
  // A killed gate may leave a half-written tree behind; its timeout vouches for nothing anyway.
  if (mismatch === null || (timedOut && mismatch.startsWith('tree-'))) {
    return trackedResult(existing, opts, {
      timedOut,
      notes,
      after,
      release: () => releaseRun(opts.inFlightDir, existing),
    });
  }
  if (timedOut) journalTimeout(opts.gate, existing);
  discardExisting(existing, mismatch, after, opts, notes);
  return null;
}

/**
 * The adoption half of {@link runTrackedCapRun}: a result when a recorded run
 * for this worktree + capability supplied the verdict, else null.
 */
function adoptExisting(
  existing: InFlightCapRun,
  worktree: string,
  opts: TrackedOpts,
  notes: string[]
): TrackedCapRun | null {
  const finished = inFlightFinished(existing);
  if (!finished && inFlightAlive(existing)) {
    const registered = withRegistryLock(opts.inFlightDir, () => {
      if (
        readInFlight(opts.inFlightDir, worktree, existing.capability)?.run_dir !== existing.run_dir
      )
        return false;
      pinReader(existing);
      try {
        writeInFlight(opts.inFlightDir, { ...existing, waiter_pid: process.pid });
      } catch {
        // Advisory heartbeat only. The reader marker protects the result.
      }
      return true;
    });
    return registered ? adoptLive(existing, worktree, opts, notes) : null;
  }
  const current = currentIdentity(existing.capability, worktree, opts.gate);
  const unusable = !finished
    ? 'dead'
    : gateResultFresh(existing.started_at)
      ? gateIdentityMismatch(existing, current, { strict: true })
      : 'expired';
  if (unusable !== null) {
    discardExisting(existing, unusable, current, opts, notes);
    return null;
  }
  // #1314: taken BEFORE it is read. Of two adopters only one gets it, and a crash
  // from here on costs a re-run instead of adopting the same run over and over.
  if (!takeNoted(opts.inFlightDir, existing, notes)) return null;
  notes.push(
    `adopted finished ${existing.capability} pid ${existing.pid} (started ${existing.started_at}) for the same HEAD`
  );
  journalGate(opts.gate, 'gate-adopted', existing, {
    reason: 'finished',
    detail: adoptionDetail(existing),
  });
  return trackedResult(existing, opts, {
    timedOut: false,
    notes,
    after: current,
    release: () => releaseRun(opts.inFlightDir, existing),
  });
}

/** Adopt whatever run is recorded for this worktree + capability; null when the caller must launch. */
function adoptRecorded(
  capabilityId: string,
  worktree: string,
  opts: TrackedOpts,
  notes: string[]
): TrackedCapRun | null {
  let existing = readInFlight(opts.inFlightDir, worktree, capabilityId);
  while (existing !== null) {
    const adopted = adoptExisting(existing, worktree, opts, notes);
    if (adopted !== null) return adopted;
    // #1314: another process may have launched the gate meanwhile. Adopt that
    // one too; a record that merely could not be removed is not looked at twice.
    const next = readInFlight(opts.inFlightDir, worktree, capabilityId);
    if (next?.run_dir === existing.run_dir)
      return launchFailed(
        capabilityId,
        worktree,
        errno('Cannot remove stale gate record', 'EGATEREGISTRY'),
        opts,
        notes
      );
    existing = next;
  }
  return null;
}

/** The result of a gate whose process could not be started at all. */
function launchFailed(
  capabilityId: string,
  worktree: string,
  error: Error,
  opts: TrackedOpts,
  notes: string[]
): TrackedCapRun {
  const { gate } = opts;
  gate?.journal.append({
    event: 'gate-finished',
    ...(gate.unit !== undefined ? { unit: gate.unit } : {}),
    ...(gate.issue !== undefined ? { issue: gate.issue } : {}),
    capability: capabilityId,
    cwd: worktree,
    launcher_pid: process.pid,
    reason: 'launch-failed',
    outcome: 'no-verdict',
    detail: error.message,
  });
  return {
    spawned: {
      pid: 0,
      output: [null, '', ''],
      stdout: '',
      stderr: '',
      status: null,
      signal: null,
      error,
    },
    envelopeFile: '',
    notes,
    settle: () => {},
    release: () => {},
  };
}

/**
 * Run (or adopt) `ai-dossier cap run <capabilityId>` in `cwd`, tracked under
 * `inFlightDir`. Synchronous; returns once the gate has a verdict, died, or
 * timed out (process group killed). Inside the engine's tick worker it also
 * consults the thread's installed stop control (`engine-stop-control.ts`):
 * after a stop it never returns — it parks instead of launching or waiting.
 */
export function runTrackedCapRun(
  capabilityId: string,
  cwd: string,
  opts: TrackedOpts
): TrackedCapRun {
  const notes: string[] = [];
  const worktree = path.resolve(cwd);
  const dir = opts.inFlightDir;

  for (;;) {
    const adopted = adoptRecorded(capabilityId, worktree, opts, notes);
    if (adopted !== null) return adopted;

    // #1301: once the engine is stopping, no NEW gate starts — the stopping tick
    // parks here and the next engine reaches this point again and launches it.
    if (stopRequested() && canPark()) {
      const batchId = opts.env?.DOSSIER_BATCH_ID;
      parkForStop({
        kind: 'launch-refused',
        capability: capabilityId,
        cwd: worktree,
        ...(batchId ? { batchId } : {}),
      });
    }

    const launched = launchTrackedCapRun(capabilityId, worktree, {
      timeoutMs: opts.timeoutMs,
      env: opts.env,
      inFlightDir: dir,
      ...currentIdentity(capabilityId, worktree, opts.gate),
    });
    if ('error' in launched) {
      if (launched.error instanceof GateOccupied) continue;
      return launchFailed(capabilityId, worktree, launched.error, opts, notes);
    }
    const { record } = launched;
    // Why a recorded run was not adopted: on a pass, `notes` reach nobody else.
    const adoptionNotes = notes.length > 0 ? notes.join('; ') : undefined;
    journalGate(opts.gate, 'gate-launched', record, {
      detail: [
        opts.gate?.launchDetail,
        adoptionNotes,
        `budget ${record.timeout_ms} ms, logs ${record.run_dir}`,
      ]
        .filter((d) => d !== undefined)
        .join('; '),
    });
    const { timedOut } = waitForRun(record, Date.now() + opts.timeoutMs, {
      parkable: true,
    });
    return trackedResult(record, opts, {
      timedOut,
      notes,
      after: currentIdentity(capabilityId, worktree, opts.gate),
      release: () => releaseRun(dir, record, true),
    });
  }
}

class GateOccupied extends Error {}

/**
 * Start `cap run <capabilityId>` detached (its own process group) through the
 * status-recording wrapper and record it in the in-flight registry. Returns
 * at once — the caller waits. Exported so a test can stand in for an engine
 * that launched a gate and then died.
 */
export function launchTrackedCapRun(
  capabilityId: string,
  worktree: string,
  opts: {
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
    inFlightDir: string;
  } & Pick<GateIdentity, 'head'> &
    Partial<GateIdentity>
):
  | {
      record: InFlightCapRun;
      recorded: true;
    }
  | { error: Error } {
  const dir = opts.inFlightDir;
  return withRegistryLock(dir, () => {
    // Identity probes can take seconds. Recheck under the same lock as
    // publication before allocating a wrapper or creating its go-file.
    if (stopRequested() && canPark()) return { error: new GateOccupied() };
    if (readInFlight(dir, worktree, capabilityId)) return { error: new GateOccupied() };
    sweepOrphanRunDirs(dir);
    const runDir = fs.mkdtempSync(path.join(dir, IN_FLIGHT_RUN_DIR_PREFIX));
    const files = {
      status: path.join(runDir, IN_FLIGHT_RUN_FILES.status),
      stdout: path.join(runDir, IN_FLIGHT_RUN_FILES.stdout),
      stderr: path.join(runDir, IN_FLIGHT_RUN_FILES.stderr),
      envelope: path.join(runDir, IN_FLIGHT_RUN_FILES.envelope),
    };
    const outFd = fs.openSync(files.stdout, 'w', 0o600);
    const errFd = fs.openSync(files.stderr, 'w', 0o600);
    let pid: number | undefined;
    let spawnError: Error | undefined;
    try {
      const [bin, ...args] = episodeCommand([
        '/bin/sh',
        '-c',
        WRAPPER_SCRIPT,
        'sh',
        capabilityId,
        files.status,
        path.join(runDir, GO_FILE),
      ]);
      const child = spawn(bin, args, {
        cwd: worktree,
        env: { ...(opts.env ?? process.env), [CAP_ENVELOPE_FILE_ENV]: files.envelope },
        stdio: ['ignore', outFd, errFd],
        // #1233 (5): its own process group — isolated from signals aimed at the
        // engine's group, and killable as a whole on timeout.
        detached: true,
      });
      // An async spawn failure is reported as an 'error' event; unhandled, it
      // would crash the engine (or its tick worker).
      child.on('error', (err) => {
        spawnError = err;
      });
      child.unref();
      pid = child.pid;
    } catch (err) {
      spawnError = err as Error;
    } finally {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
    }
    if (pid === undefined) {
      fs.rmSync(runDir, { recursive: true, force: true });
      return { error: spawnError ?? errno('spawn /bin/sh failed: no pid', 'ENOENT') };
    }
    const record: InFlightCapRun = {
      version: 1,
      capability: capabilityId,
      cwd: worktree,
      pid,
      pid_start: procStartTime(pid),
      started_at: new Date().toISOString(),
      timeout_ms: opts.timeoutMs,
      launcher_pid: process.pid,
      run_dir: runDir,
      head: opts.head,
      tree: opts.tree,
      capability_hash: opts.capability_hash,
      context_hash: opts.context_hash,
    };
    try {
      // A malformed or unreadable record also looks absent. Publish the
      // fully written record exclusively so even that case cannot clobber it.
      // Pin the original launcher before publication. An adopter cannot
      // safely reconstruct its identity after a PID has been recycled.
      pinReader(record);
      const staged = writeInFlight(runDir, record);
      fs.linkSync(staged, path.join(dir, path.basename(staged)));
      fs.unlinkSync(staged);
      if (stopRequested() && canPark()) throw new GateOccupied();
      fs.writeFileSync(path.join(runDir, GO_FILE), '', { mode: 0o600 });
    } catch (err) {
      // Never let an unrecorded wrapper race a second launcher.
      signalGroup(pid, 'SIGKILL');
      takeInFlight(dir, record);
      fs.rmSync(runDir, { recursive: true, force: true });
      return {
        error:
          err instanceof GateOccupied
            ? err
            : errno(`Gate publication failed: ${String(err)}`, 'EGATEREGISTRY'),
      };
    }
    return { record, recorded: true };
  });
}
