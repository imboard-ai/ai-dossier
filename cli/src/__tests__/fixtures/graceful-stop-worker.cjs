// Stand-in tick worker for the #1301 graceful-stop tests. It speaks the
// `sched-tick-worker.ts` protocol and installs the stop control through the
// SAME function that worker uses (`installWorkerStopControl`), and its first
// tick runs the member exit-verification gate pair (`typecheck.run` then
// `test.focused`) through the REAL tracked launcher from the BUILT CLI. Later
// ticks do nothing. workerData: { distDir, worktree, inFlightDir, stopControl,
// raiseStopBetweenGates? } — the last one raises the stop itself right after
// the first gate's verdict, i.e. a SIGTERM that lands between the two gates.
// #1303: with `GATE_CTX` (a JSON CapabilityGateContext) in the environment the
// gates run through the REAL batch capability runner instead, with the state
// dir's journal, as `sched start` wires it; `STOP_BETWEEN_GATES=1` is then the
// environment form of `raiseStopBetweenGates`.
const { createRequire } = require('node:module');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const stop = require(path.join(workerData.distDir, 'engine-stop-control.js'));
const tracked = require(path.join(workerData.distDir, 'cap-run-tracked.js'));

stop.installWorkerStopControl(workerData, parentPort);

const gateCtx = process.env.GATE_CTX ? JSON.parse(process.env.GATE_CTX) : null;
const stopBetween = workerData.raiseStopBetweenGates || process.env.STOP_BETWEEN_GATES === '1';

/** One gate through the real runner; a `<cap>:<outcome>` line for the tick summary. */
function runMemberGate(cap) {
  const { Journal } = createRequire(path.join(workerData.distDir, 'cli.js'))('@ai-dossier/sched');
  const { createBatchCapabilityRunner } = require(
    path.join(workerData.distDir, 'commands', 'sched.js')
  );
  const run = createBatchCapabilityRunner({
    timeoutMs: 120_000,
    inFlightDir: workerData.inFlightDir,
    journal: new Journal(workerData.stateDir),
  });
  return `${cap}:${run(workerData.worktree, cap, gateCtx).outcome}`;
}

let ran = false;
parentPort.on('message', ({ id }) => {
  const spawned = [];
  if (!ran) {
    ran = true;
    for (const cap of ['typecheck.run', 'test.focused']) {
      if (gateCtx !== null) {
        spawned.push(runMemberGate(cap));
        if (stopBetween) stop.raiseStop(workerData.stopControl);
        continue;
      }
      const run = tracked.runTrackedCapRun(cap, workerData.worktree, {
        timeoutMs: 120_000,
        inFlightDir: workerData.inFlightDir,
        maxBuffer: 1 << 20,
      });
      spawned.push(`${cap}:${run.spawned.status}`);
      run.release();
      if (stopBetween) stop.raiseStop(workerData.stopControl);
    }
  }
  parentPort.postMessage({ id, ok: true, result: { spawned } });
});
