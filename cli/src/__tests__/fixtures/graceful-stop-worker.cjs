// Stand-in tick worker for the #1301 graceful-stop tests. It speaks the
// `sched-tick-worker.ts` protocol and installs the stop control through the
// SAME function that worker uses (`installWorkerStopControl`), and its first
// tick runs the member exit-verification gate pair (`typecheck.run` then
// `test.focused`) through the REAL tracked launcher from the BUILT CLI. Later
// ticks do nothing. workerData: { distDir, worktree, inFlightDir, stopControl,
// raiseStopBetweenGates? } — the last one raises the stop itself right after
// the first gate's verdict, i.e. a SIGTERM that lands between the two gates.
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const stop = require(path.join(workerData.distDir, 'engine-stop-control.js'));
const tracked = require(path.join(workerData.distDir, 'cap-run-tracked.js'));

stop.installWorkerStopControl(workerData, parentPort);

let ran = false;
parentPort.on('message', ({ id }) => {
  const spawned = [];
  if (!ran) {
    ran = true;
    for (const cap of ['typecheck.run', 'test.focused']) {
      const run = tracked.runTrackedCapRun(cap, workerData.worktree, {
        timeoutMs: 120_000,
        inFlightDir: workerData.inFlightDir,
        maxBuffer: 1 << 20,
      });
      spawned.push(`${cap}:${run.spawned.status}`);
      run.release();
      if (workerData.raiseStopBetweenGates) stop.raiseStop(workerData.stopControl);
    }
  }
  parentPort.postMessage({ id, ok: true, result: { spawned } });
});
