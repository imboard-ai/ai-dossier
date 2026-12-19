// A separate process that launches a gate through the REAL tracked launcher of
// the BUILT CLI (#1314), so a test can hang it (SIGSTOP), let another engine
// adopt its run, and let it continue. argv: distDir capability worktree
// inFlightDir. Prints the verdict it read as one JSON line.
const path = require('node:path');

const [distDir, capability, worktree, inFlightDir] = process.argv.slice(2);
const { spawnCapRun } = require(path.join(distDir, 'cap-envelope.js'));

const run = spawnCapRun(capability, worktree, { timeoutMs: 60_000, inFlightDir });
process.stdout.write(
  `${JSON.stringify({ outcome: run.envelope?.outcome ?? null, status: run.spawned.status, stdout: run.spawned.stdout })}\n`
);
