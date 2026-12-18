/**
 * Graceful stop across the off-thread tick (#1301).
 *
 * The engine's stop flag lived only on the main thread (`stopping` in `sched
 * start`). The tick worker (#1233) never saw it, so a SIGTERM during exit
 * verification let the stopping tick LAUNCH a new gate (`test.focused` after
 * `typecheck.run`) and then block in its synchronous wait until the engine's
 * stop-timeout killed it — orphaning the gate (2026-12-18, cli 0.96.0).
 *
 * This module shares one `Int32Array` over a `SharedArrayBuffer` between the
 * two threads (passed in `workerData`):
 *
 *   - the main thread raises the flag on the first stop signal
 *     ({@link raiseStop}) and wakes any sleeper (`Atomics.notify`);
 *   - the worker reads it synchronously ({@link stopRequested}), sleeps on it
 *     ({@link waitOrStop} — a stop wakes it at once), and at a known-safe point
 *     PARKS ({@link parkForStop}): it posts a message naming what it left
 *     behind, then blocks forever. The main thread journals that, releases the
 *     state lock and the lease and exits. Freezing the worker there is
 *     equivalent to a SIGKILL at that point — exactly the case the #1233
 *     in-flight record and adoption path already recover from.
 *   - where it cannot park (an UNRECORDED gate: leaving it would make the next
 *     engine launch a duplicate), the worker posts a non-blocking notice
 *     ({@link noteStopBlocked}) so a later `stop-timeout` names that gate.
 *
 * The control is per-thread module state, installed once by the tick worker
 * ({@link installWorkerStopControl}). Off the engine worker (an operator's
 * `sched resume --batch`, the inline tick, tests) nothing is installed:
 * {@link stopRequested} is false and {@link waitOrStop} is a plain sleep —
 * behaviour is unchanged.
 */

/** Index of the stop flag in the shared `Int32Array`. */
const STOP_FLAG = 0;
/** Index slept on once the stop is raised or the worker parked (never notified). */
const PARK_SLOT = 1;
const CONTROL_SLOTS = 2;

/** What a parked (or stop-blocked) worker left behind — becomes journal detail. */
export type ParkInfo =
  | {
      /** A recorded gate is still running; the next engine adopts it. */
      kind: 'gate-in-flight';
      capability: string;
      pid: number;
      startedAt: string;
      cwd: string;
      /** The run directory (stdout/stderr/status of the gate). */
      runDir: string;
    }
  | {
      /** A gate was about to launch; the stop refused it. */
      kind: 'launch-refused';
      capability: string;
      cwd: string;
      /** `DOSSIER_BATCH_ID` of the refused gate, when it gated a batch. */
      batchId?: string;
    }
  | {
      /** An UNRECORDED gate holds the stop (not parkable); it will be orphaned at the stop-timeout. */
      kind: 'gate-unrecorded';
      capability: string;
      pid: number;
      cwd: string;
    };

/** Worker → main: the worker parked for a stop and will never answer its tick. */
export interface ParkedMessage {
  parked: ParkInfo;
}

/** Worker → main: a stop is held by something the worker cannot park on (no block). */
export interface StopBlockedMessage {
  stopBlocked: ParkInfo;
}

function hasObjectField(msg: unknown, field: string): boolean {
  if (msg === null || typeof msg !== 'object' || !(field in msg)) return false;
  const value = (msg as Record<string, unknown>)[field];
  return value !== null && typeof value === 'object';
}

export function isParkedMessage(msg: unknown): msg is ParkedMessage {
  return hasObjectField(msg, 'parked');
}

export function isStopBlockedMessage(msg: unknown): msg is StopBlockedMessage {
  return hasObjectField(msg, 'stopBlocked');
}

/** A fresh shared control buffer (main thread; pass it in `workerData`). */
export function createStopControl(): SharedArrayBuffer {
  return new SharedArrayBuffer(CONTROL_SLOTS * Int32Array.BYTES_PER_ELEMENT);
}

/** Main thread: request a stop and wake a worker sleeping in {@link waitOrStop}. */
export function raiseStop(buffer: SharedArrayBuffer): void {
  const view = new Int32Array(buffer);
  Atomics.store(view, STOP_FLAG, 1);
  Atomics.notify(view, STOP_FLAG);
}

/** Main thread: whether {@link raiseStop} was called on this buffer. */
export function stopRaised(buffer: SharedArrayBuffer): boolean {
  return Atomics.load(new Int32Array(buffer), STOP_FLAG) === 1;
}

/** One cell to block on for a plain synchronous sleep (never notified). */
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

/** Block this thread for `ms` (a synchronous sleep; safe in a worker or the main thread). */
export function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

let control: Int32Array | null = null;
let announce: ((message: ParkedMessage | StopBlockedMessage) => void) | null = null;

/**
 * Worker thread: install the shared control and how to talk to the main
 * thread (normally `parentPort.postMessage`). Returns an uninstaller (tests).
 */
export function installStopControl(
  buffer: SharedArrayBuffer,
  post: (message: ParkedMessage | StopBlockedMessage) => void
): () => void {
  control = new Int32Array(buffer);
  announce = post;
  return () => {
    control = null;
    announce = null;
  };
}

/**
 * The tick worker's install step, shared by `sched-tick-worker.ts` and the
 * graceful-stop test worker so both wire the same thing: install the control
 * from `workerData.stopControl` (if any) and return the probe the engine deps
 * take as `stopRequested`, or undefined when there is no control.
 */
export function installWorkerStopControl(
  data: { stopControl?: SharedArrayBuffer },
  port: { postMessage(message: unknown): void }
): (() => boolean) | undefined {
  if (data.stopControl === undefined) return undefined;
  installStopControl(data.stopControl, (message) => port.postMessage(message));
  return stopRequested;
}

/** Whether the engine asked this thread's work to stop. False when nothing is installed. */
export function stopRequested(): boolean {
  return control !== null && Atomics.load(control, STOP_FLAG) === 1;
}

/** Whether {@link parkForStop} can run here (a control and an announcer are installed). */
export function canPark(): boolean {
  return control !== null && announce !== null;
}

/**
 * Sleep up to `ms`, waking at once when a stop is raised. Returns
 * {@link stopRequested} afterwards. Once the stop is raised it still sleeps the
 * full `ms` (a poll loop that cannot park must not spin). Without an installed
 * control this is a plain {@link sleepSync} that returns false.
 */
export function waitOrStop(ms: number): boolean {
  const view = control;
  if (view === null) {
    sleepSync(ms);
    return false;
  }
  if (Atomics.load(view, STOP_FLAG) === 1) {
    Atomics.wait(view, PARK_SLOT, 0, ms);
    return true;
  }
  Atomics.wait(view, STOP_FLAG, 0, ms);
  return Atomics.load(view, STOP_FLAG) === 1;
}

/**
 * Worker thread: announce `info` and block forever. The main thread exits the
 * process on the announcement; this thread must touch nothing else first.
 * Throws when nothing is installed (callers check {@link canPark}).
 */
export function parkForStop(info: ParkInfo): never {
  const view = control;
  const post = announce;
  if (view === null || post === null) {
    throw new Error('parkForStop: no stop control installed');
  }
  post({ parked: info });
  for (;;) Atomics.wait(view, PARK_SLOT, 0);
}

/** Worker thread: tell the main thread what holds the stop, without blocking. No-op when not installed. */
export function noteStopBlocked(info: ParkInfo): void {
  announce?.({ stopBlocked: info });
}

/** The journal detail for a park / stop-blocked notice — names the gate (#1301 AC2). */
export function describePark(info: ParkInfo): string {
  switch (info.kind) {
    case 'gate-in-flight':
      return `gate ${info.capability} pid ${info.pid} left for adoption (started ${info.startedAt} in ${info.cwd}; logs ${info.runDir})`;
    case 'launch-refused':
      return (
        `stop requested before launching gate ${info.capability} in ${info.cwd}` +
        (info.batchId !== undefined ? ` (batch ${info.batchId})` : '') +
        '; no gate left running — the next engine re-runs this verification step from its start'
      );
    case 'gate-unrecorded':
      return `gate ${info.capability} pid ${info.pid} in ${info.cwd} is UNRECORDED (its in-flight record could not be written) — it cannot be left for adoption, so the stop waits for it`;
  }
}
