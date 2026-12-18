/**
 * Main-thread side of the off-thread tick (#1233): owns the tick worker
 * (`sched-tick-worker.ts`) and turns one tick into a promise, so `runLoop`'s
 * event loop stays free — lease heartbeat, SIGTERM/SIGINT handling and the
 * `engine-exit` journal line all keep working during a long batch gate.
 *
 * A worker that dies mid-tick (an uncaught error, a `process.exit` inside the
 * tick, which in a worker ends only the worker) rejects that tick — `runLoop`
 * journals it as `tick-failed` — and the next tick starts a fresh worker.
 *
 * #1301: a worker that PARKS for a stop (`engine-stop-control.ts`) posts a
 * `{ parked }` message and never answers its tick. The runner hands it to
 * `onParked`, and `sched start` exits through {@link GracefulStop} /
 * {@link exitAfterPark} — journaling the gate left for adoption — without
 * settling that tick.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  clearStoppingMarker,
  describeInFlight,
  type EngineExitLogger,
  inFlightDir,
  listOwnInFlight,
  releaseOwnStateLock,
  type SchedConfig,
  type TickResult,
} from '@ai-dossier/sched';
import {
  createStopControl,
  describePark,
  isParkedMessage,
  isStopBlockedMessage,
  type ParkInfo,
  raiseStop,
  stopRaised,
} from './engine-stop-control';
import type {
  SerializedError,
  TickRequest,
  TickWorkerData,
  WorkerMessage,
} from './sched-tick-worker';

/** `DOSSIER_SCHED_INLINE_TICK=1` keeps the pre-#1233 inline (main-thread) tick. */
export const INLINE_TICK_ENV = 'DOSSIER_SCHED_INLINE_TICK';

export interface TickRunner {
  runTick(config: SchedConfig): Promise<TickResult>;
  close(): Promise<void>;
  hasUnreapedChildren?(): boolean;
}

/** #1301: the worker's stop messages (see `sched-tick-worker.ts` WorkerMessage). */
export interface StopHandlers {
  /** The worker parked for a stop — it will never answer the pending tick. */
  onParked?: (info: ParkInfo) => void;
  /** Something the worker cannot park on (an unrecorded gate) holds the stop. */
  onStopBlocked?: (info: ParkInfo) => void;
}

/**
 * The compiled worker entry next to this module, or null when it cannot run
 * here (running from TypeScript sources under a test runner, a stripped build).
 */
export function tickWorkerFile(dir: string = __dirname): string | null {
  const file = path.join(dir, 'sched-tick-worker.js');
  return fs.existsSync(file) ? file : null;
}

function revive(error: SerializedError): Error {
  const err = new Error(error.message);
  err.name = error.name;
  if (error.stack) err.stack = error.stack;
  return err;
}

export function createWorkerTickRunner(
  workerFile: string,
  data: TickWorkerData,
  makeWorker: (file: string, data: TickWorkerData) => Worker = (file, d) =>
    new Worker(file, { workerData: d }),
  stop: StopHandlers = {}
): TickRunner {
  let worker: Worker | null = null;
  let nextId = 1;
  let unreapedChildren = false;
  /** Rejects the tick in flight — used when a park has no `onParked` to exit through. */
  let rejectPending: ((err: Error) => void) | null = null;

  const ensure = (): Worker => {
    if (worker === null) {
      const w = makeWorker(workerFile, data);
      w.on('message', (msg: WorkerMessage) => {
        if (isStopBlockedMessage(msg)) {
          stop.onStopBlocked?.(msg.stopBlocked);
        } else if (isParkedMessage(msg)) {
          if (stop.onParked !== undefined) {
            stop.onParked(msg.parked);
          } else {
            // Nothing will exit the process for it: never leave the tick hanging.
            rejectPending?.(
              new Error(`sched tick worker parked for a stop: ${describePark(msg.parked)}`)
            );
          }
        }
      });
      worker = w;
    }
    return worker;
  };

  return {
    runTick(config) {
      const w = ensure();
      const id = nextId++;
      return new Promise<TickResult>((resolve, reject) => {
        const cleanup = () => {
          rejectPending = null;
          w.off('message', onMessage);
          w.off('error', onError);
          w.off('exit', onExit);
        };
        const drop = () => {
          if (worker === w) worker = null;
          // A worker that died inside `withLock` left the state lock naming this
          // (live) pid — nothing else would ever take it over (#1233).
          if (releaseOwnStateLock(data.stateDir)) {
            process.stderr.write(
              '⚠ sched: tick worker died holding the state lock — released it\n'
            );
          }
        };
        const onMessage = (msg: WorkerMessage) => {
          if (isParkedMessage(msg) || isStopBlockedMessage(msg) || msg.id !== id) return;
          cleanup();
          if (msg.ok) {
            unreapedChildren = msg.unreapedChildren ?? false;
            resolve(msg.result);
          } else reject(revive(msg.error));
        };
        const onError = (err: Error) => {
          cleanup();
          drop();
          void w.terminate();
          reject(err);
        };
        const onExit = (code: number) => {
          cleanup();
          drop();
          reject(new Error(`sched tick worker exited (code ${code}) before finishing the tick`));
        };
        rejectPending = (err) => {
          cleanup();
          drop();
          void w.terminate();
          reject(err);
        };
        w.on('message', onMessage);
        w.on('error', onError);
        w.on('exit', onExit);
        const request: TickRequest = { id, config };
        w.postMessage(request);
      });
    },
    async close() {
      const w = worker;
      worker = null;
      if (w !== null) await w.terminate();
    },
    hasUnreapedChildren: () => unreapedChildren,
  };
}

/**
 * #1301: the gates THIS engine launched or is waiting on, one line each — the
 * `stop-timeout` detail, so a forced stop names what it orphaned. Null when
 * there are none; throws when the registry cannot be read (the caller reports
 * that, rather than claiming nothing is in flight).
 */
export function describeOwnInFlight(stateDir: string, pid: number = process.pid): string | null {
  const own = listOwnInFlight(inFlightDir(stateDir), pid);
  return own.length > 0 ? own.map(describeInFlight).join('; ') : null;
}

/**
 * #1301: what `sched start` does when the tick worker parks for a stop — the
 * worker will never answer its tick, so the engine exits now instead of
 * waiting out a gate (or its stop-timeout). Journals `engine-exit
 * signal:<SIG>` naming the gate left for adoption, releases the state lock the
 * frozen worker may hold (it is this pid's), clears the stopping marker (a
 * clean stop, not a stop gone wrong) and exits 0 — the process `exit` listener
 * releases the engine lease. The gate keeps running in its own process group;
 * the next engine adopts it (#1233).
 */
export function exitAfterPark(
  info: ParkInfo,
  opts: {
    logStopExit: (detail: string) => void;
    stateDir: string;
    exit?: (code: number) => never;
  }
): never {
  const detail = describePark(info);
  try {
    opts.logStopExit(detail);
  } catch {
    // the exit must still happen
  }
  let lockNote = '';
  try {
    // The parks are never inside a `withLock` mutator, so this is normally a no-op.
    if (releaseOwnStateLock(opts.stateDir)) lockNote = ' (released the state lock it held)';
  } catch (err) {
    process.stderr.write(`⚠ sched: could not release the state lock: ${(err as Error).message}\n`);
  }
  try {
    clearStoppingMarker(opts.stateDir);
  } catch (err) {
    process.stderr.write(
      `⚠ sched: could not clear the stopping marker: ${(err as Error).message} — the next start reports this stop as one gone wrong\n`
    );
  }
  process.stderr.write(`⏹ sched: ${detail}${lockNote} — exiting\n`);
  console.log('⏹ Engine stopped');
  return (opts.exit ?? ((code: number) => process.exit(code)))(0);
}

/**
 * #1301: the main thread's half of a graceful stop, in one place so `sched
 * start` and the real-process tests wire exactly the same thing:
 *
 *   - {@link request} raises the stop flag shared with the tick worker
 *     (`workerData.stopControl`, from {@link workerData});
 *   - {@link handlers} exit at once when the worker parks ({@link exitAfterPark})
 *     and remember an unrecorded gate that holds the stop;
 *   - {@link inFlightDetail} names what a `stop-timeout` would orphan.
 *
 * Attach the engine's exit logger ({@link attach}) once it exists — it is
 * created with {@link request} / {@link inFlightDetail} as its callbacks.
 */
export class GracefulStop {
  readonly control: SharedArrayBuffer = createStopControl();
  private logger: Pick<EngineExitLogger, 'logStopExit'> | null = null;
  private readonly blockedBy = new Map<string, string>();

  constructor(
    private readonly stateDir: string,
    private readonly exit?: (code: number) => never
  ) {}

  attach(logger: Pick<EngineExitLogger, 'logStopExit'>): void {
    this.logger = logger;
  }

  /** Raise the shared stop flag (the exit logger's `requestStop`). */
  readonly request = (): void => raiseStop(this.control);

  /** Whether a stop was requested (a signal), as opposed to the loop stopping itself. */
  readonly requested = (): boolean => stopRaised(this.control);

  /** The `TickWorkerData` field that carries the shared flag. */
  workerData(): { stopControl: SharedArrayBuffer } {
    return { stopControl: this.control };
  }

  handlers(): Required<StopHandlers> {
    return {
      onParked: (info) =>
        exitAfterPark(info, {
          logStopExit: (detail) => this.logger?.logStopExit(detail),
          stateDir: this.stateDir,
          ...(this.exit !== undefined ? { exit: this.exit } : {}),
        }),
      onStopBlocked: (info) => {
        const detail = describePark(info);
        this.blockedBy.set(`${info.kind}:${info.capability}:${info.cwd}`, detail);
        process.stderr.write(`⏹ sched: stop held by ${detail}\n`);
      },
    };
  }

  /** The `stop-timeout` detail: recorded gates of this engine, plus any unrecorded gate holding the stop. */
  readonly inFlightDetail = (): string | null => {
    const parts = [describeOwnInFlight(this.stateDir), ...this.blockedBy.values()].filter(
      (p): p is string => p !== null
    );
    return parts.length > 0 ? parts.join('; ') : null;
  };
}
