/**
 * Crash-safe persistence for the scheduler core.
 *
 * `state.json` is written atomically: contents land in an exclusive temporary file in the
 * SAME directory (rename is atomic only within a filesystem), get fsynced, and
 * are renamed over `state.json`. A process killed between writes therefore
 * leaves either the previous complete state or the new one — never a partial
 * file (AC2). Stray temporary files are ignored; publication never opens an
 * existing temporary pathname that could alias evidence or block on a FIFO.
 *
 * Reads/recovery and mutations share `.sched-lock`. Linux additionally pins a
 * permanent kernel guard, so stale-owner observation and reclamation cannot race
 * a new owner. Other platforms fail closed on stale locks (manual reconciliation).
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import * as path from 'node:path';
import { DISPATCH_PROFILE_RE, procStartTime, procStatFields } from './dispatch';
import { JOURNAL_FILE } from './journal';
import {
  batchUnit,
  createBatch,
  createEmptyState,
  validateBatchRecord,
  validateState,
} from './state';
import {
  BATCH_PHASES,
  type BatchEntry,
  CONFIG_SCHEMA_VERSION,
  DEFAULT_MAX_SLOTS,
  type DispatchConfig,
  type DispatchProfile,
  type DispatchProfileSource,
  type DissolvePolicy,
  EngineTooOldError,
  LEGACY_CONFIG_SCHEMA_VERSIONS,
  MAX_MAX_SLOTS,
  MIN_MAX_SLOTS,
  type ModelTier,
  PHASES,
  type SchedConfig,
  type SchedConfigFile,
  type SchedState,
  TERMINAL_BATCH_STATUSES,
  TERMINAL_ISSUE_STATUSES,
  type TierDispatchSpec,
} from './types';

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 200;

const STATE_FILE = 'state.json';
const CONFIG_FILE = 'config.json';
const LOCK_DIR = '.sched-lock';
const ENGINE_LEASE_DIR = '.sched-engine-lease';
const ENGINE_LEASE_HOLDER_FILE = 'holder.json';

export interface EngineLeaseHolder {
  pid: number;
  pid_start: number | null;
}

export interface EngineLease extends EngineLeaseHolder {
  id: string;
  /**
   * Heartbeat (#945): rewritten by the engine every tick (`touchEngineLease`).
   * Absent on a lease written by an older engine.
   */
  updated_at?: string;
}

/** A dead engine's lease that this acquisition displaced — proof the previous engine exited without releasing it (crash / SIGKILL / unhandled signal). */
export interface ReclaimedEngineLease extends EngineLeaseHolder {
  updated_at: string | null;
}

export type EngineLeaseAcquisition =
  | { acquired: true; lease: EngineLease; reclaimed?: ReclaimedEngineLease }
  | { acquired: false; holder: EngineLeaseHolder | null };

export interface EngineLeaseStatus extends EngineLeaseHolder {
  alive: boolean;
  /** Last heartbeat (ISO), null when the lease predates heartbeats (#945). */
  updated_at?: string | null;
  /** Lease id, so a watcher can tell one stale episode from the next (#945). */
  id?: string;
}

/** Thrown when the cross-process lock cannot be acquired in time. */
export class LockTimeoutError extends Error {
  readonly lockPath: string;

  constructor(lockPath: string, heldByPid: number | null, permanent = false) {
    const holder = heldByPid !== null ? `; held by pid ${heldByPid}` : ' (no pid file found)';
    super(
      permanent
        ? `Timed out waiting for scheduler kernel guard (${LOCK_TIMEOUT_MS}ms): ${lockPath}. Retry or inspect the state-lock holder; never unlink or replace this permanent guard file.`
        : `Timed out waiting for scheduler lock (${LOCK_TIMEOUT_MS}ms)${holder}. ` +
            `If that process is not running, remove ${lockPath}`
    );
    this.name = 'LockTimeoutError';
    this.lockPath = lockPath;
  }
}

export class CorruptStateError extends Error {
  readonly filePath: string;

  constructor(filePath: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Scheduler state file is corrupt: ${filePath} (${reason}). ` +
        'Preserve the original file as evidence; repair only the named record/field, then retry. ' +
        'For invalid JSON repair the JSON syntax; for unsupported schemas use a compatible engine; for I/O failures restore file access. Do not reset the queue.'
    );
    this.name = 'CorruptStateError';
    this.filePath = filePath;
  }
}

/**
 * #1233: release the state lock in `dir` when THIS process holds it. A tick
 * runs in a worker thread; a worker that dies inside `withLock` (a
 * `process.exit` in the tick ends only the thread, skipping `finally`) leaves
 * the lock naming the still-live engine pid, so stale-lock takeover never
 * fires. The main thread never holds the lock while a tick is pending, so the
 * tick runner calls this when its worker dies mid-tick. Returns whether a lock
 * was released.
 */
export function releaseOwnStateLock(dir: string): boolean {
  const lockPath = path.join(dir, LOCK_DIR);
  try {
    const pid = Number.parseInt(fs.readFileSync(path.join(lockPath, 'pid'), 'utf-8').trim(), 10);
    if (pid !== process.pid) return false;
    fs.rmSync(lockPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Write `contents` to `filePath` atomically (tmp + fsync + rename, same directory). */
export function writeAtomic(filePath: string, contents: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.state-write-${randomUUID()}`);
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600
  );
  try {
    try {
      fs.writeFileSync(fd, contents, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  // Best-effort directory fsync so the rename itself is durable. Not available
  // on every platform/fs — a failure here never blocks the write.
  try {
    fsyncDirectory(dir);
  } catch {
    // ignore
  }
}

const QUARANTINE_DIR = 'quarantine';
const QUARANTINE_MARKER = 'terminal-quarantine:';

interface QuarantinedBatch {
  index: number;
  id: string;
  reason: string;
}

/** Build an entirely validated inert candidate BEFORE touching any evidence/state files. */
function isolateTerminalBatches(
  data: unknown,
  evidence: string
): {
  state: SchedState;
  records: QuarantinedBatch[];
} {
  if (!data || typeof data !== 'object') throw new Error('Scheduler state must be an object');
  const obj = data as SchedState;
  if (!Array.isArray(obj.batches) || !Array.isArray(obj.entries) || !Array.isArray(obj.slots)) {
    throw new Error('Scheduler state must have batches, entries and slots arrays');
  }
  const ids = new Set<string>();
  const records: QuarantinedBatch[] = [];
  const batches = obj.batches.map((batch, index) => {
    // Even a bad record must have one unambiguous identity. Never recover duplicates.
    if (!batch || typeof batch.id !== 'string' || !batch.id || ids.has(batch.id)) {
      throw new Error(`batches[${index}]: missing or duplicate batch id`);
    }
    ids.add(batch.id);
    try {
      validateBatchRecord(batch, obj.entries);
      return batch;
    } catch (err) {
      const reason = `batches[${index}] (id ${JSON.stringify(batch.id)}): ${(err as Error).message}`;
      if (!TERMINAL_BATCH_STATUSES.has(batch.status)) throw new Error(reason);
      const references = obj.entries.filter((entry) => entry?.batch === batch.id);
      if (references.some((entry) => !TERMINAL_ISSUE_STATUSES.has(entry.status))) {
        throw new Error(
          `${reason}; active/parked entry references this batch — repair only this record`
        );
      }
      const unit = batchUnit(batch.id);
      if (
        obj.slots.some(
          (slot) =>
            slot?.status !== 'idle' &&
            (slot?.unit === unit ||
              (typeof slot?.unit === 'string' && slot.unit.startsWith(`${unit}#`)))
        )
      ) {
        throw new Error(`${reason}; held batch/member slot — repair only this record`);
      }
      records.push({ index, id: batch.id, reason });
      return {
        ...createBatch(
          batch.id,
          references.map((entry) => entry.issue),
          new Date(0)
        ),
        status: batch.status,
        blocked_reason: `${QUARANTINE_MARKER}${evidence}; ${reason}; original cleanup obligations require record-local reconciliation`,
      } satisfies BatchEntry;
    }
  });
  // Also checks schema, entries, slots, referential integrity and all global fields.
  // A terminal exception must never hide independently corrupt active/global state.
  return { state: validateState({ ...obj, batches }), records };
}

function fsyncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Mandatory durable evidence; existing digest files are verified, never overwritten. */
function preserveQuarantine(
  dir: string,
  digest: string,
  raw: Buffer,
  records: QuarantinedBatch[]
): void {
  const evidenceDir = path.join(dir, QUARANTINE_DIR);
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(evidenceDir).isDirectory() || fs.lstatSync(evidenceDir).isSymbolicLink()) {
    throw new Error(`quarantine directory is not a store-owned directory: ${evidenceDir}`);
  }
  const manifest = Buffer.from(
    `${JSON.stringify({ digest, state_file: STATE_FILE, records }, null, 2)}\n`
  );
  for (const [name, bytes] of [
    [`${digest}.json`, raw],
    [`${digest}.manifest.json`, manifest],
  ] as const) {
    const target = path.join(evidenceDir, name);
    let present = true;
    try {
      fs.lstatSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      present = false;
    }
    if (!present) {
      const tmp = path.join(evidenceDir, `.pending-${randomUUID()}`);
      const fd = fs.openSync(
        tmp,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_NOFOLLOW,
        0o600
      );
      try {
        try {
          fs.writeFileSync(fd, bytes);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, target);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
    const fd = fs.openSync(
      target,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
      if (!fs.fstatSync(fd).isFile() || !fs.readFileSync(fd).equals(bytes)) {
        throw new Error(`quarantine evidence verification failed: ${target}`);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  fsyncDirectory(evidenceDir);
  fsyncDirectory(dir); // makes the new quarantine directory durable too
}

// --- State mutex ---

const stateGuards = new Map<string, number>();

/** Same inherited-open-description flock primitive as zero-trust/lock.ts.
 * That private workspace cannot be a dependency of the published scheduler.
 * The guard inode is permanent: never unlink/replace it, including after a crash.
 */
function acquireStateGuard(dir: string): number | null {
  if (process.platform !== 'linux') return null;
  const file = path.join(dir, `${LOCK_DIR}.guard`);
  const fd = fs.openSync(
    file,
    fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    0o600
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) {
      throw new Error(`Scheduler lock guard must be a private regular file: ${file}`);
    }
    const result = spawnSync('/usr/bin/flock', ['-x', '-w', String(LOCK_TIMEOUT_MS / 1000), '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      timeout: LOCK_TIMEOUT_MS + 1000,
    });
    if (result.error)
      throw new Error(
        `Could not acquire scheduler kernel guard (${file}): ${result.error.message}`
      );
    if (result.status !== 0) throw new LockTimeoutError(file, null, true);
    const named = fs.lstatSync(file);
    if (named.dev !== stat.dev || named.ino !== stat.ino)
      throw new Error(`Scheduler lock guard changed: ${file}`);
    return fd;
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function acquireLock(dir: string): void {
  dir = path.resolve(dir);
  const lockPath = path.join(dir, LOCK_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const guard = acquireStateGuard(dir);

  try {
    const start = Date.now();
    let heldByPid: number | null = null;
    while (true) {
      try {
        // Publish ownership atomically; a killed pending writer cannot leave a
        // public PID-less mutex. Pending names are inert and never reclaimed.
        const pending = path.join(dir, `${LOCK_DIR}.pending-${randomUUID()}`);
        fs.mkdirSync(pending, { mode: 0o700 });
        try {
          fs.writeFileSync(path.join(pending, 'pid'), String(process.pid), { mode: 0o600 });
          fs.renameSync(pending, lockPath);
        } catch (err) {
          fs.rmSync(pending, { recursive: true, force: true });
          throw err;
        }
        if (guard !== null) stateGuards.set(dir, guard);
        return;
      } catch (err) {
        // Permission/disk failures are not contention; retrying them hides the
        // real I/O diagnosis and unnecessarily stalls read-only watchers (#1245).
        if (!['EEXIST', 'ENOTEMPTY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
        heldByPid = null;
        try {
          const pidFile = path.join(lockPath, 'pid');
          if (fs.existsSync(pidFile)) {
            const lockPid = Number.parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
            heldByPid = Number.isNaN(lockPid) ? null : lockPid;
            try {
              process.kill(lockPid, 0);
            } catch {
              // Without the kernel guard there is no atomic compare-and-remove
              // for a directory owner. Refuse rather than steal a replacement.
              if (guard === null) throw new LockTimeoutError(lockPath, heldByPid);
              // Recorded holder is dead. Take the stale lock over by RENAMING it
              // first: with two contenders both seeing the dead pid, only one
              // rename succeeds — the loser's rmSync cannot delete the winner's
              // freshly-acquired lock (the plain rmSync-race the pool protocol
              // inherits from its original mkdir-mutex).
              const stale = `${lockPath}.stale-${process.pid}-${Date.now()}`;
              try {
                fs.renameSync(lockPath, stale);
              } catch {
                // another contender already took it over — fall through to retry
              }
              try {
                fs.rmSync(stale, { recursive: true, force: true });
              } catch {
                // best effort cleanup
              }
              continue;
            }
          }
        } catch {
          // retry
        }

        if (Date.now() - start > LOCK_TIMEOUT_MS) {
          throw new LockTimeoutError(lockPath, heldByPid);
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
      }
    }
  } catch (err) {
    if (guard !== null) fs.closeSync(guard);
    throw err;
  }
}

function releaseLock(dir: string): void {
  dir = path.resolve(dir);
  const guard = stateGuards.get(dir);
  try {
    fs.rmSync(path.join(dir, LOCK_DIR), { recursive: true, force: true });
  } finally {
    stateGuards.delete(dir);
    if (guard !== undefined) fs.closeSync(guard);
  }
}

function readEngineLeaseHolder(leasePath: string): EngineLease | null {
  try {
    const raw: unknown = JSON.parse(
      fs.readFileSync(path.join(leasePath, ENGINE_LEASE_HOLDER_FILE), 'utf8')
    );
    if (raw === null || typeof raw !== 'object') return null;
    const candidate = raw as EngineLease;
    const pidStart = candidate.pid_start;
    if (
      !Number.isInteger(candidate.pid) ||
      candidate.pid <= 0 ||
      (pidStart !== null && (!Number.isInteger(pidStart) || pidStart < 0)) ||
      typeof candidate.id !== 'string'
    ) {
      return null;
    }
    return raw as EngineLease;
  } catch {
    return null;
  }
}

function engineLeaseIsAlive(holder: EngineLeaseHolder): boolean {
  try {
    process.kill(holder.pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  // A zombie has exited but still answers signal 0 until its parent reaps it.
  if (procStatFields(holder.pid)?.[0] === 'Z') return false;
  const currentStart = procStartTime(holder.pid);
  return holder.pid_start === null || currentStart === null || currentStart === holder.pid_start;
}

/** Directory creation and rename report these only when another lease contender moved first. */
export function isEngineLeaseRace(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOENT';
}

// --- Store ---

/**
 * Filesystem-backed store for one project's scheduler state
 * (`~/.dossier/sched/<project>/`). The constructor only records the directory;
 * all I/O happens per call so a long-lived instance always sees fresh disk
 * state under the lock.
 */
export class SchedStore {
  readonly dir: string;
  /** The lease this store instance acquired (heartbeat target). */
  private heldLease: EngineLease | null = null;
  private readonly warnedQuarantines = new Set<string>();

  constructor(
    dir: string,
    private readonly userConfigPath = path.resolve(dir, '..', '..', CONFIG_FILE)
  ) {
    this.dir = dir;
  }

  get statePath(): string {
    return path.join(this.dir, STATE_FILE);
  }

  get configPath(): string {
    return path.join(this.dir, CONFIG_FILE);
  }

  get journalPath(): string {
    return path.join(this.dir, JOURNAL_FILE);
  }

  /** Directory for per-unit agent output logs (`runs/<unit>.log`). */
  get runsDir(): string {
    return path.join(this.dir, 'runs');
  }

  engineLeaseStatus(): EngineLeaseStatus | null {
    const holder = readEngineLeaseHolder(path.join(this.dir, ENGINE_LEASE_DIR));
    return holder === null
      ? null
      : {
          pid: holder.pid,
          pid_start: holder.pid_start,
          alive: engineLeaseIsAlive(holder),
          updated_at: holder.updated_at ?? null,
          id: holder.id,
        };
  }

  /**
   * Heartbeat (#945): stamp the held lease's `updated_at`. Atomic (tmp file +
   * rename inside the lease dir) so a reader never sees a torn holder.json.
   * Best-effort — a failed heartbeat must never fail a tick; only the lease
   * this store acquired is touched.
   */
  touchEngineLease(now: Date = new Date()): void {
    const held = this.heldLease;
    if (held === null) return;
    const leasePath = path.join(this.dir, ENGINE_LEASE_DIR);
    const tmp = path.join(leasePath, `${ENGINE_LEASE_HOLDER_FILE}.tmp-${process.pid}`);
    try {
      if (readEngineLeaseHolder(leasePath)?.id !== held.id) return;
      const next: EngineLease = { ...held, updated_at: now.toISOString() };
      fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
      // Compare-and-swap on the lease id, as late as the filesystem allows: a
      // reclaim between the first check and here must not be overwritten by a
      // stale heartbeat (rename has no CAS; this narrows the window to the
      // gap between this read and the rename).
      if (readEngineLeaseHolder(leasePath)?.id !== held.id) {
        fs.rmSync(tmp, { force: true });
        return;
      }
      fs.renameSync(tmp, path.join(leasePath, ENGINE_LEASE_HOLDER_FILE));
    } catch {
      fs.rmSync(tmp, { force: true });
      // Heartbeat is advisory; the pid-liveness check remains the source of truth.
    }
  }

  /** Acquire the engine lifecycle lease, separate from short-lived state mutation locks. */
  acquireEngineLease(): EngineLeaseAcquisition {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let reclaimed: ReclaimedEngineLease | undefined;
    const leasePath = path.join(this.dir, ENGINE_LEASE_DIR);
    const lease: EngineLease = {
      pid: process.pid,
      pid_start: procStartTime(process.pid),
      id: `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      updated_at: new Date().toISOString(),
    };
    while (true) {
      const pending = `${leasePath}.pending-${lease.id}`;
      // A unique pending directory must be created and populated successfully.
      // Permission, quota, or read-only filesystem failures are operational errors,
      // not contention, and must reach the caller.
      fs.mkdirSync(pending, { mode: 0o700 });
      try {
        fs.writeFileSync(
          path.join(pending, ENGINE_LEASE_HOLDER_FILE),
          `${JSON.stringify(lease)}\n`,
          {
            mode: 0o600,
          }
        );
        fs.renameSync(pending, leasePath);
        this.heldLease = lease;
        return { acquired: true, lease, ...(reclaimed ? { reclaimed } : {}) };
      } catch (err) {
        fs.rmSync(pending, { recursive: true, force: true });
        if (!isEngineLeaseRace(err)) throw err;
        const holder = readEngineLeaseHolder(leasePath);
        if (holder !== null && engineLeaseIsAlive(holder)) {
          return { acquired: false, holder: { pid: holder.pid, pid_start: holder.pid_start } };
        }
        // Renaming stale state prevents a concurrent reclaimer from deleting
        // a newly acquired lease after both observed the old holder.
        const stale = `${leasePath}.stale-${lease.id}`;
        try {
          fs.renameSync(leasePath, stale);
          if (holder !== null) {
            reclaimed = {
              pid: holder.pid,
              pid_start: holder.pid_start,
              updated_at: holder.updated_at ?? null,
            };
          }
          fs.rmSync(stale, { recursive: true, force: true });
        } catch (reclaimErr) {
          if (!isEngineLeaseRace(reclaimErr)) throw reclaimErr;
          // Another contender changed the directory; inspect and retry.
        }
      }
    }
  }

  /** Release only the lease created by this invocation. */
  releaseEngineLease(lease: EngineLease): void {
    const leasePath = path.join(this.dir, ENGINE_LEASE_DIR);
    if (readEngineLeaseHolder(leasePath)?.id === lease.id) {
      fs.rmSync(leasePath, { recursive: true, force: true });
    }
    if (this.heldLease?.id === lease.id) this.heldLease = null;
  }

  /** Synchronous, non-reentrant locked read. Requires directory write access even
   * for healthy state, may throw LockTimeoutError, and may publish quarantine
   * evidence/state recovery. Inside withLock use its supplied state, not load(). */
  load(): SchedState {
    acquireLock(this.dir);
    try {
      return this.loadLocked();
    } finally {
      releaseLock(this.dir);
    }
  }

  private warnQuarantined(state: SchedState): void {
    for (const batch of state.batches) {
      if (
        batch.blocked_reason?.startsWith(QUARANTINE_MARKER) &&
        !this.warnedQuarantines.has(batch.blocked_reason)
      ) {
        console.error(`⚠ Scheduler ${this.statePath}: ${batch.blocked_reason}`);
        this.warnedQuarantines.add(batch.blocked_reason);
      }
    }
  }

  /** Read an atomic state file without taking a write lock or repairing corrupt records. */
  snapshot(): SchedState {
    return this.readState(false);
  }

  private loadLocked(): SchedState {
    return this.readState(true);
  }

  private readState(repair: boolean): SchedState {
    const statePath = this.statePath;
    let raw: Buffer;
    try {
      const fd = fs.openSync(
        statePath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
      );
      try {
        if (!fs.fstatSync(fd).isFile())
          throw new Error('state must be a regular file, not a special filesystem object');
        raw = fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return createEmptyState();
      // An I/O failure (permissions, disk, read-only mount) is NOT corruption —
      // the destructive "rename to reset" advice must not attach to it.
      throw new CorruptStateError(
        statePath,
        new Error(
          `could not READ the file (${(err as Error).message}) — this is an I/O failure, not corruption; renaming will not fix it`
        )
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
      const state = validateState(parsed);
      this.warnQuarantined(state);
      return state;
    } catch (err) {
      // A newer-than-installed schema is not corruption (#537) — rethrow as
      // itself so callers (`handleKnownError`) can give the specific
      // upgrade-the-engine message instead of "rename or remove it".
      if (err instanceof EngineTooOldError) throw err;
      if (!repair || parsed === undefined) throw new CorruptStateError(statePath, err);
      const digest = createHash('sha256').update(raw).digest('hex');
      const evidence = path.join(this.dir, QUARANTINE_DIR, `${digest}.json`);
      try {
        const isolated = isolateTerminalBatches(parsed, evidence);
        if (isolated.records.length === 0) throw err;
        preserveQuarantine(this.dir, digest, raw, isolated.records);
        this.save(isolated.state);
        this.warnQuarantined(isolated.state);
        return isolated.state;
      } catch (recoveryError) {
        if (recoveryError instanceof EngineTooOldError) throw recoveryError;
        throw new CorruptStateError(
          statePath,
          new Error(
            `${(err as Error).message}; terminal quarantine refused (${(recoveryError as Error).message}); evidence location ${evidence}`
          )
        );
      }
    }
  }

  save(state: SchedState): void {
    writeAtomic(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  /**
   * Load → mutate → save under the cross-process lock. The mutator must be
   * pure (state in, state out) — same contract as pool's `withLock`.
   */
  withLock<T>(fn: (state: SchedState) => { state: SchedState; result: T }): T {
    acquireLock(this.dir);
    try {
      const current = this.loadLocked();
      const { state, result } = fn(current);
      this.save(state);
      return result;
    } finally {
      releaseLock(this.dir);
    }
  }

  loadConfig(): SchedConfig {
    const userProfiles = this.loadUserProfiles();
    let config: SchedConfig;
    if (!fs.existsSync(this.configPath)) {
      config = { max_slots: DEFAULT_MAX_SLOTS };
      return mergeDispatchProfiles(config, userProfiles);
    }
    try {
      config = this.parseConfigFile();
    } catch (err) {
      // Deliberate degrade-to-default (unlike state.json, config is re-derivable
      // operator intent and hard-failing every command on a typo would brick
      // even `sched status`) — but never silently. The whole file degrades, not
      // just the invalid field: name the full blast radius so an operator does
      // not read "unreadable" and assume only the field named in the message
      // reverted (#495 — a `dispatch.*` typo used to look like a narrow issue).
      console.error(
        `⚠ Scheduler config ${this.configPath} is unreadable (${(err as Error).message}) — ` +
          `ALL config (max_slots, stall_timeout_ms, reconcile_interval_ms, pr_poll_interval_ms, ` +
          `label_poll_interval_ms, ` +
          `dispatch command/prompt/models/tiers/phase-timeouts/fence-takeover-timeout/disallowed-tools, auto_upgrade, ` +
          `dissolve_policy, default_batch_priority, max_full_review_members, member_parallelism) reverted to built-in defaults (max_slots=${DEFAULT_MAX_SLOTS}); fix the file and re-run`
      );
      config = { max_slots: DEFAULT_MAX_SLOTS };
    }
    return mergeDispatchProfiles(config, userProfiles);
  }

  /** Parse + strictly validate the project config file (throws on ANY problem). */
  private parseConfigFile(): SchedConfig {
    let config: SchedConfig;
    const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf-8')) as SchedConfigFile;
    const version = String(parsed.schema_version);
    if (version !== CONFIG_SCHEMA_VERSION && !LEGACY_CONFIG_SCHEMA_VERSIONS.includes(version)) {
      throw new Error(`unsupported schema version ${version}`);
    }
    if (
      !Number.isInteger(parsed.max_slots) ||
      parsed.max_slots < MIN_MAX_SLOTS ||
      parsed.max_slots > MAX_MAX_SLOTS
    ) {
      throw new Error(`max_slots must be an integer between ${MIN_MAX_SLOTS} and ${MAX_MAX_SLOTS}`);
    }
    config = { max_slots: parsed.max_slots };
    if (parsed.stall_timeout_ms !== undefined) {
      config.stall_timeout_ms = requirePositiveIntMs('stall_timeout_ms', parsed.stall_timeout_ms);
    }
    if (parsed.reconcile_interval_ms !== undefined) {
      config.reconcile_interval_ms = requirePositiveIntMs(
        'reconcile_interval_ms',
        parsed.reconcile_interval_ms
      );
    }
    if (parsed.pr_poll_interval_ms !== undefined) {
      config.pr_poll_interval_ms = requirePositiveIntMs(
        'pr_poll_interval_ms',
        parsed.pr_poll_interval_ms
      );
    }
    if (parsed.label_poll_interval_ms !== undefined) {
      config.label_poll_interval_ms = requirePositiveIntMs(
        'label_poll_interval_ms',
        parsed.label_poll_interval_ms
      );
    }
    if (parsed.dispatch !== undefined) {
      config.dispatch = validateDispatchConfig(parsed.dispatch);
    }
    if (parsed.auto_upgrade !== undefined) {
      if (typeof parsed.auto_upgrade !== 'boolean') {
        throw new Error('auto_upgrade must be a boolean');
      }
      config.auto_upgrade = parsed.auto_upgrade;
    }
    if (parsed.dissolve_policy !== undefined) {
      config.dissolve_policy = validateDissolvePolicy(parsed.dissolve_policy);
    }
    if (parsed.default_batch_priority !== undefined) {
      if (!Number.isInteger(parsed.default_batch_priority)) {
        throw new Error(
          `default_batch_priority must be an integer, got ${JSON.stringify(parsed.default_batch_priority)}`
        );
      }
      config.default_batch_priority = parsed.default_batch_priority;
    }
    if (parsed.max_full_review_members !== undefined) {
      if (!Number.isInteger(parsed.max_full_review_members) || parsed.max_full_review_members < 0) {
        throw new Error(
          `max_full_review_members must be a non-negative integer, got ${JSON.stringify(parsed.max_full_review_members)}`
        );
      }
      config.max_full_review_members = parsed.max_full_review_members;
    }
    if (parsed.member_parallelism !== undefined) {
      if (!Number.isInteger(parsed.member_parallelism) || parsed.member_parallelism < 1) {
        throw new Error(
          `member_parallelism must be a positive integer, got ${JSON.stringify(parsed.member_parallelism)}`
        );
      }
      config.member_parallelism = parsed.member_parallelism;
    }
    return config;
  }

  /**
   * `loadConfig` without the degrade-to-defaults safety net (#883): THROWS on
   * an unreadable/invalid project config or user profiles. The running
   * engine's hot reload uses it so a bad edit keeps the last good config
   * instead of silently reverting every setting to built-in defaults.
   */
  loadConfigStrict(onUserConfigError?: (message: string) => void): SchedConfig {
    // A broken USER config is tolerated exactly as at startup (its profiles
    // are ignored) so it can never block a valid project-config reload; the
    // caller is told, naming the file.
    const userProfiles = this.loadUserProfiles(onUserConfigError);
    if (!fs.existsSync(this.configPath)) {
      return mergeDispatchProfiles({ max_slots: DEFAULT_MAX_SLOTS }, userProfiles);
    }
    return mergeDispatchProfiles(this.parseConfigFile(), userProfiles);
  }

  /**
   * Cheap change detector for the two config files (mtime + size, or `absent`)
   * — the engine stats this every tick and reloads only when it moves (#883).
   */
  configFingerprint(): string {
    const stamp = (file: string): string => {
      try {
        const st = fs.statSync(file);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return 'absent';
      }
    };
    return `${stamp(this.configPath)}|${stamp(this.userConfigPath)}`;
  }

  saveConfig(config: SchedConfig): void {
    const file: SchedConfigFile = {
      schema_version: CONFIG_SCHEMA_VERSION,
      max_slots: config.max_slots,
      ...(config.stall_timeout_ms !== undefined
        ? { stall_timeout_ms: config.stall_timeout_ms }
        : {}),
      ...(config.reconcile_interval_ms !== undefined
        ? { reconcile_interval_ms: config.reconcile_interval_ms }
        : {}),
      ...(config.pr_poll_interval_ms !== undefined
        ? { pr_poll_interval_ms: config.pr_poll_interval_ms }
        : {}),
      ...(config.label_poll_interval_ms !== undefined
        ? { label_poll_interval_ms: config.label_poll_interval_ms }
        : {}),
      ...(config.dispatch !== undefined
        ? {
            dispatch: (() => {
              const {
                dispatch_profile_sources: sources,
                dispatch_profiles: profiles,
                ...dispatch
              } = config.dispatch;
              const projectProfiles = Object.fromEntries(
                Object.entries(profiles ?? {}).filter(([name]) => sources?.[name] !== 'user')
              );
              return {
                ...dispatch,
                ...(Object.keys(projectProfiles).length > 0
                  ? { dispatch_profiles: projectProfiles }
                  : {}),
              };
            })(),
          }
        : {}),
      ...(config.auto_upgrade !== undefined ? { auto_upgrade: config.auto_upgrade } : {}),
      ...(config.dissolve_policy !== undefined ? { dissolve_policy: config.dissolve_policy } : {}),
      ...(config.default_batch_priority !== undefined
        ? { default_batch_priority: config.default_batch_priority }
        : {}),
      ...(config.max_full_review_members !== undefined
        ? { max_full_review_members: config.max_full_review_members }
        : {}),
      ...(config.member_parallelism !== undefined
        ? { member_parallelism: config.member_parallelism }
        : {}),
    };
    writeAtomic(this.configPath, `${JSON.stringify(file, null, 2)}\n`);
  }

  private loadUserProfiles(onError?: (message: string) => void): Record<string, DispatchProfile> {
    if (!fs.existsSync(this.userConfigPath)) return {};
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.userConfigPath, 'utf-8'));
      const userConfig = requirePlainObject('user config', raw);
      if (userConfig.dispatch_profiles === undefined) return {};
      return validateDispatchProfiles('dispatch_profiles', userConfig.dispatch_profiles);
    } catch (err) {
      if (onError) {
        onError(
          `user config ${this.userConfigPath} has unreadable dispatch_profiles (${(err as Error).message}) — ignoring user profiles`
        );
        return {};
      }
      console.error(
        `⚠ User config ${this.userConfigPath} has unreadable dispatch_profiles (${(err as Error).message}) — ignoring user profiles; fix the file and re-run`
      );
      return {};
    }
  }
}

function mergeDispatchProfiles(
  config: SchedConfig,
  userProfiles: Record<string, DispatchProfile>
): SchedConfig {
  const projectProfiles = config.dispatch?.dispatch_profiles ?? {};
  const profiles = { ...userProfiles, ...projectProfiles };
  if (Object.keys(profiles).length === 0) return config;
  const sources: Record<string, DispatchProfileSource> = Object.fromEntries(
    Object.keys(profiles).map((name) => [name, name in projectProfiles ? 'project' : 'user'])
  );
  return {
    ...config,
    dispatch: {
      ...config.dispatch,
      dispatch_profiles: profiles,
      dispatch_profile_sources: sources,
    },
  };
}

/** Validates `dissolve_policy` (#563): a fraction in (0, 1], and a positive-integer floor. */
function validateDissolvePolicy(raw: unknown): DissolvePolicy {
  const policy = requirePlainObject('dissolve_policy', raw);
  if (
    typeof policy.fraction !== 'number' ||
    !Number.isFinite(policy.fraction) ||
    policy.fraction <= 0 ||
    policy.fraction > 1
  ) {
    throw new Error(
      `dissolve_policy.fraction must be a number in (0, 1]; got ${JSON.stringify(policy.fraction)}`
    );
  }
  const minEvictions = requirePositiveInt(
    'dissolve_policy.min_evictions_before_dissolve',
    policy.min_evictions_before_dissolve
  );
  return { fraction: policy.fraction, min_evictions_before_dissolve: minEvictions };
}

const MODEL_TIERS: readonly ModelTier[] = ['mechanical', 'mid', 'strong'];

/** Every phase name a `dispatch.phase_stall_timeout_ms` key may legally name (#495). */
const STALL_PHASES: readonly string[] = [...PHASES, ...BATCH_PHASES];

/** A positive-integer field, validated once and reused by every integer-floor config key. */
function requirePositiveInt(label: string, value: unknown, unitSuffix = ''): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(
      `${label} must be a positive integer${unitSuffix}; got ${JSON.stringify(value)}`
    );
  }
  return value;
}

/** A positive-integer-milliseconds field, validated once and reused by every `*_ms` config key. */
function requirePositiveIntMs(label: string, value: unknown): number {
  return requirePositiveInt(label, value, ' (milliseconds)');
}

/** A plain (non-array, non-null) object field, validated once and reused by every map-shaped config key. */
function requirePlainObject(label: string, value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      `${label} must be an object; got ${Array.isArray(value) ? 'array' : typeof value}`
    );
  }
  return value as Record<string, unknown>;
}

/** A non-empty array of non-empty strings, validated once and reused by every command-array config key (top-level `dispatch.command` and each `dispatch.tiers.<tier>.command`). */
function requireNonEmptyStringArray(label: string, value: unknown): void {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((c) => typeof c !== 'string' || c.length === 0)
  ) {
    throw new Error(`${label} must be a non-empty array of non-empty strings`);
  }
}

/** Strict validation of one `dispatch.tiers[<tier>]` spec (#527). */
function validateTierDispatchSpec(tier: string, raw: unknown): void {
  const spec = requirePlainObject(`dispatch.tiers.${tier}`, raw);
  if (spec.command !== undefined) {
    requireNonEmptyStringArray(`dispatch.tiers.${tier}.command`, spec.command);
  }
  if (spec.model !== undefined && (typeof spec.model !== 'string' || spec.model.length === 0)) {
    throw new Error(`dispatch.tiers.${tier}.model must be a non-empty string`);
  }
  if (spec.prompt !== undefined && (typeof spec.prompt !== 'string' || spec.prompt.length === 0)) {
    throw new Error(`dispatch.tiers.${tier}.prompt must be a non-empty string`);
  }
}

/** Strict validation of one `dispatch.dispatch_profiles[<name>]` entry (#707). */
function validateDispatchProfile(name: string, raw: unknown): void {
  const profile = requirePlainObject(`dispatch.dispatch_profiles.${name}`, raw);
  const allowedKeys = new Set(['command', 'prompt', 'tier_models', 'tiers']);
  for (const key of Object.keys(profile)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`dispatch.dispatch_profiles.${name}: unknown key '${key}'`);
    }
  }
  if (profile.command !== undefined) {
    requireNonEmptyStringArray(`dispatch.dispatch_profiles.${name}.command`, profile.command);
  }
  if (
    profile.prompt !== undefined &&
    (typeof profile.prompt !== 'string' || profile.prompt.length === 0)
  ) {
    throw new Error(`dispatch.dispatch_profiles.${name}.prompt must be a non-empty string`);
  }
  if (profile.tier_models !== undefined) {
    const tierModels = requirePlainObject(
      `dispatch.dispatch_profiles.${name}.tier_models`,
      profile.tier_models
    );
    for (const [tier, model] of Object.entries(tierModels)) {
      if (!MODEL_TIERS.includes(tier as ModelTier)) {
        throw new Error(`dispatch.dispatch_profiles.${name}.tier_models: unknown tier '${tier}'`);
      }
      if (typeof model !== 'string' || model.length === 0) {
        throw new Error(
          `dispatch.dispatch_profiles.${name}.tier_models.${tier} must be a non-empty string`
        );
      }
    }
  }
  if (profile.tiers !== undefined) {
    const tiers = requirePlainObject(`dispatch.dispatch_profiles.${name}.tiers`, profile.tiers);
    for (const [tier, spec] of Object.entries(tiers)) {
      if (!MODEL_TIERS.includes(tier as ModelTier)) {
        throw new Error(`dispatch.dispatch_profiles.${name}.tiers: unknown tier '${tier}'`);
      }
      validateTierDispatchSpec(tier, spec);
    }
  }
}

function validateDispatchProfiles(label: string, raw: unknown): Record<string, DispatchProfile> {
  const profiles = requirePlainObject(label, raw);
  for (const [name, profile] of Object.entries(profiles)) {
    if (!DISPATCH_PROFILE_RE.test(name)) {
      throw new Error(
        `${label}: profile name '${name}' must match ${DISPATCH_PROFILE_RE} (lowercase, no whitespace or path separators)`
      );
    }
    validateDispatchProfile(name, profile);
  }
  return profiles as Record<string, DispatchProfile>;
}

/** Strict validation of the optional `dispatch` section (#464). */
function validateDispatchConfig(raw: unknown): DispatchConfig {
  const dispatch = requirePlainObject('dispatch', raw);
  if (dispatch.command !== undefined) {
    requireNonEmptyStringArray('dispatch.command', dispatch.command);
  }
  if (dispatch.prompt !== undefined && typeof dispatch.prompt !== 'string') {
    throw new Error('dispatch.prompt must be a string');
  }
  if (dispatch.report_prompt !== undefined && typeof dispatch.report_prompt !== 'string') {
    throw new Error('dispatch.report_prompt must be a string');
  }
  if (dispatch.fix_prompt !== undefined && typeof dispatch.fix_prompt !== 'string') {
    throw new Error('dispatch.fix_prompt must be a string');
  }
  if (dispatch.member_prompt !== undefined && typeof dispatch.member_prompt !== 'string') {
    throw new Error('dispatch.member_prompt must be a string');
  }
  if (dispatch.batch_tail_prompt !== undefined && typeof dispatch.batch_tail_prompt !== 'string') {
    throw new Error('dispatch.batch_tail_prompt must be a string');
  }
  if (dispatch.suite_command !== undefined) {
    requireNonEmptyStringArray('dispatch.suite_command', dispatch.suite_command);
  }
  if (
    dispatch.batch_report_prompt !== undefined &&
    typeof dispatch.batch_report_prompt !== 'string'
  ) {
    throw new Error('dispatch.batch_report_prompt must be a string');
  }
  if (dispatch.tier_models !== undefined) {
    const tierModels = requirePlainObject('dispatch.tier_models', dispatch.tier_models);
    for (const [tier, model] of Object.entries(tierModels)) {
      if (!MODEL_TIERS.includes(tier as ModelTier)) {
        throw new Error(`dispatch.tier_models: unknown tier '${tier}'`);
      }
      if (typeof model !== 'string' || model.length === 0) {
        throw new Error(`dispatch.tier_models.${tier} must be a non-empty string`);
      }
    }
  }
  if (dispatch.tiers !== undefined) {
    const tiers = requirePlainObject('dispatch.tiers', dispatch.tiers);
    for (const [tier, spec] of Object.entries(tiers)) {
      if (!MODEL_TIERS.includes(tier as ModelTier)) {
        throw new Error(`dispatch.tiers: unknown tier '${tier}'`);
      }
      validateTierDispatchSpec(tier, spec);
    }
  }
  if (dispatch.dispatch_profiles !== undefined) {
    validateDispatchProfiles('dispatch.dispatch_profiles', dispatch.dispatch_profiles);
  }
  if (dispatch.phase_stall_timeout_ms !== undefined) {
    const phaseTimeouts = requirePlainObject(
      'dispatch.phase_stall_timeout_ms',
      dispatch.phase_stall_timeout_ms
    );
    for (const [phase, ms] of Object.entries(phaseTimeouts)) {
      if (!STALL_PHASES.includes(phase)) {
        throw new Error(
          `dispatch.phase_stall_timeout_ms: unknown phase '${phase}' (expected one of: ${STALL_PHASES.join(', ')})`
        );
      }
      requirePositiveIntMs(`dispatch.phase_stall_timeout_ms.${phase}`, ms);
    }
  }
  if (dispatch.fence_takeover_timeout_ms !== undefined) {
    requirePositiveIntMs('dispatch.fence_takeover_timeout_ms', dispatch.fence_takeover_timeout_ms);
  }
  if (dispatch.disallowed_tools !== undefined) {
    // Not `requireNonEmptyStringArray` — an empty array is the documented opt-out (#591), so
    // only the element shape is checked, not the array's length.
    if (
      !Array.isArray(dispatch.disallowed_tools) ||
      dispatch.disallowed_tools.some((t) => typeof t !== 'string' || t.length === 0)
    ) {
      throw new Error(
        `dispatch.disallowed_tools must be an array of non-empty strings; got ${JSON.stringify(dispatch.disallowed_tools)}`
      );
    }
  }
  const out: DispatchConfig = {};
  if (dispatch.command !== undefined) out.command = dispatch.command as string[];
  if (dispatch.prompt !== undefined) out.prompt = dispatch.prompt as string;
  if (dispatch.report_prompt !== undefined) out.report_prompt = dispatch.report_prompt as string;
  if (dispatch.fix_prompt !== undefined) out.fix_prompt = dispatch.fix_prompt as string;
  if (dispatch.member_prompt !== undefined) out.member_prompt = dispatch.member_prompt as string;
  if (dispatch.batch_tail_prompt !== undefined) {
    out.batch_tail_prompt = dispatch.batch_tail_prompt as string;
  }
  if (dispatch.suite_command !== undefined) {
    out.suite_command = dispatch.suite_command as string[];
  }
  if (dispatch.batch_report_prompt !== undefined) {
    out.batch_report_prompt = dispatch.batch_report_prompt as string;
  }
  if (dispatch.tier_models !== undefined) {
    out.tier_models = dispatch.tier_models as Partial<Record<ModelTier, string>>;
  }
  if (dispatch.tiers !== undefined) {
    out.tiers = dispatch.tiers as Partial<Record<ModelTier, TierDispatchSpec>>;
  }
  // #707: copied through the allowlist EXPLICITLY — the trap this function's
  // own regression test documents is a field declared on `DispatchConfig`,
  // read by `resolveDispatch`, and never copied here, silently reverting to
  // the default on every load.
  if (dispatch.dispatch_profiles !== undefined) {
    out.dispatch_profiles = dispatch.dispatch_profiles as Record<string, DispatchProfile>;
  }
  if (dispatch.phase_stall_timeout_ms !== undefined) {
    out.phase_stall_timeout_ms = dispatch.phase_stall_timeout_ms as Record<string, number>;
  }
  if (dispatch.fence_takeover_timeout_ms !== undefined) {
    out.fence_takeover_timeout_ms = dispatch.fence_takeover_timeout_ms as number;
  }
  if (dispatch.disallowed_tools !== undefined) {
    out.disallowed_tools = dispatch.disallowed_tools as string[];
  }
  return out;
}
