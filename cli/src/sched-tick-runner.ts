/**
 * Main-thread side of the off-thread tick (#1233): owns the tick worker
 * (`sched-tick-worker.ts`) and turns one tick into a promise, so `runLoop`'s
 * event loop stays free — lease heartbeat, SIGTERM/SIGINT handling and the
 * `engine-exit` journal line all keep working during a long batch gate.
 *
 * A worker that dies mid-tick (an uncaught error, a `process.exit` inside the
 * tick, which in a worker ends only the worker) rejects that tick — `runLoop`
 * journals it as `tick-failed` — and the next tick starts a fresh worker.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  clearStoppingMarker,
  releaseOwnStateLock,
  type SchedConfig,
  type TickResult,
} from '@ai-dossier/sched';
import { describePark, isParkedMessage, type ParkInfo } from './engine-stop-control';
import type {
  SerializedError,
  TickRequest,
  TickResponse,
  TickWorkerData,
} from './sched-tick-worker';

/** `DOSSIER_SCHED_INLINE_TICK=1` keeps the pre-#1233 inline (main-thread) tick. */
export const INLINE_TICK_ENV = 'DOSSIER_SCHED_INLINE_TICK';

export interface TickRunner {
  runTick(config: SchedConfig): Promise<TickResult>;
  close(): Promise<void>;
  hasUnreapedChildren?(): boolean;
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
  /**
   * #1301: the worker parked for a stop (`engine-stop-control.ts`) — it will
   * never answer the pending tick. The engine journals `info` and exits.
   */
  onParked?: (info: ParkInfo) => void
): TickRunner {
  let worker: Worker | null = null;
  let nextId = 1;
  let unreapedChildren = false;

  const ensure = (): Worker => {
    if (worker === null) {
      const w = makeWorker(workerFile, data);
      w.on('message', (msg: unknown) => {
        if (isParkedMessage(msg)) onParked?.(msg.parked);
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
        const onMessage = (msg: TickResponse) => {
          if (isParkedMessage(msg) || msg.id !== id) return;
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
  process.stderr.write(`⏹ sched: ${detail} — exiting\n`);
  try {
    releaseOwnStateLock(opts.stateDir);
    clearStoppingMarker(opts.stateDir);
  } catch {
    // best effort: a stale lock/marker of a dead pid is recovered by the next engine
  }
  console.log('⏹ Engine stopped');
  return (opts.exit ?? ((code: number) => process.exit(code)))(0);
}
