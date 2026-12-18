// Child-process engine for the #1301 graceful-stop tests: the REAL lease,
// exit logging, runLoop, worker tick runner, shared stop control and
// park-exit from the BUILT packages, wired the way `sched start` wires them.
// The tick worker is `graceful-stop-worker.cjs` (a real worker thread running
// the real tracked launcher). argv: <stateDir> <worktree> <cliDistDir>
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [stateDir, worktree, distDir] = process.argv.slice(2);
const require = createRequire(path.join(distDir, 'cli.js'));
const sched = require('@ai-dossier/sched');
const stopControl = require('./engine-stop-control.js');
const tickRunner = require('./sched-tick-runner.js');

const store = new sched.SchedStore(stateDir, path.join(stateDir, 'user-config.json'));
const acquisition = store.acquireEngineLease();
if (!acquisition.acquired) {
  console.error('lease held');
  process.exit(3);
}
const journal = new sched.Journal(stateDir);
let stopping = false;
let logger;
process.once('exit', () => {
  if (logger?.shouldReleaseLease() ?? true) store.releaseEngineLease(acquisition.lease);
});
const control = stopControl.createStopControl();
logger = sched.installEngineExitLogging({
  journal,
  requestStop: () => {
    stopping = true;
    stopControl.raiseStop(control);
  },
  markStopping: (signal) =>
    sched.writeStoppingMarker(stateDir, { pid: process.pid, signal, at: new Date().toISOString() }),
});
journal.append({ event: 'engine-started', pid: process.pid, detail: 'fixture' }, new Date());

const runner = tickRunner.createWorkerTickRunner(
  path.join(here, 'graceful-stop-worker.cjs'),
  {
    stateDir,
    repoDir: worktree,
    worktree,
    distDir,
    inFlightDir: sched.inFlightDir(stateDir),
    stopControl: control,
  },
  undefined,
  (info) => tickRunner.exitAfterPark(info, { logStopExit: (d) => logger.logStopExit(d), stateDir })
);

console.log('ready');
let ticks = 0;
await sched.runLoop(
  { store, journal, now: () => new Date() },
  { reconcile_interval_ms: 100 },
  () => stopping,
  (result) => {
    ticks += 1;
    console.log(`tick ${ticks} [${result.spawned.join(' ')}]`);
  },
  { runTick: (cfg) => runner.runTick(cfg) }
);
await runner.close();
logger.logNormalExit('loop returned after a stop request');
sched.clearStoppingMarker(stateDir);
fs.writeSync(1, 'stopped\n');
