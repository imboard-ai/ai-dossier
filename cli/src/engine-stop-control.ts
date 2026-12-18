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
 *
 * Off the engine worker (an operator's `sched resume --batch`, the inline
 * tick, tests) nothing is installed: {@link stopRequested} is false and
 * {@link waitOrStop} is a plain sleep — behaviour is unchanged.
 */

/** Index of the stop flag in the shared `Int32Array`. */
const STOP_FLAG = 0;
/** Index the parked worker sleeps on (never notified). */
const PARK_SLOT = 1;
const CONTROL_SLOTS = 2;

/** What a parked worker left behind — becomes the `engine-exit` detail. */
export type ParkInfo =
  | {
      /** A recorded gate is still running; the next engine adopts it. */
      kind: 'gate-in-flight';
      capability: string;
      pid: number;
      startedAt: string;
      cwd: string;
    }
  | {
      /** A gate was about to launch; the stop refused it. */
      kind: 'launch-refused';
      capability: string;
      cwd: string;
    };

/** The message a parked worker posts to the main thread. */
export interface ParkedMessage {
  parked: ParkInfo;
}

export function isParkedMessage(msg: unknown): msg is ParkedMessage {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    'parked' in msg &&
    typeof (msg as { parked: unknown }).parked === 'object' &&
    (msg as { parked: unknown }).parked !== null
  );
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

let control: Int32Array | null = null;
let onPark: ((info: ParkInfo) => void) | null = null;

/**
 * Worker thread: install the shared control and how to announce a park
 * (normally `parentPort.postMessage`). Returns an uninstaller (tests).
 */
export function installStopControl(
  buffer: SharedArrayBuffer,
  announce: (info: ParkInfo) => void
): () => void {
  control = new Int32Array(buffer);
  onPark = announce;
  return () => {
    control = null;
    onPark = null;
  };
}

/** Whether the engine asked this thread's work to stop. False when nothing is installed. */
export function stopRequested(): boolean {
  return control !== null && Atomics.load(control, STOP_FLAG) === 1;
}

/** Whether {@link parkForStop} can run here (a control and an announcer are installed). */
export function canPark(): boolean {
  return control !== null && onPark !== null;
}

/**
 * Sleep up to `ms`, waking at once when a stop is raised. Returns
 * {@link stopRequested} afterwards. Without an installed control this is a
 * plain synchronous sleep that returns false.
 */
export function waitOrStop(ms: number): boolean {
  const view = control;
  if (view === null) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return false;
  }
  if (Atomics.load(view, STOP_FLAG) === 0) Atomics.wait(view, STOP_FLAG, 0, ms);
  return Atomics.load(view, STOP_FLAG) === 1;
}

/**
 * Worker thread: announce `info` and block forever. The main thread exits the
 * process on the announcement; this thread must touch nothing else first.
 * Throws when nothing is installed (callers check {@link canPark}).
 */
export function parkForStop(info: ParkInfo): never {
  const view = control;
  const announce = onPark;
  if (view === null || announce === null) {
    throw new Error('parkForStop: no stop control installed');
  }
  announce(info);
  for (;;) Atomics.wait(view, PARK_SLOT, 0);
}

/** The `engine-exit` detail for a park — names the gate left for adoption (#1301 AC2). */
export function describePark(info: ParkInfo): string {
  return info.kind === 'gate-in-flight'
    ? `gate ${info.capability} pid ${info.pid} left for adoption (started ${info.startedAt} in ${info.cwd})`
    : `stop requested before launching gate ${info.capability} in ${info.cwd}; no gate left running`;
}
