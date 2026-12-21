import cp from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../fixtures/workflow-regression-offline.mjs';

// Keep the normal result and diagnostics while using private descriptors for
// fixture commands. Some sandbox profiles discard synchronously captured pipes.
const spawnSync = cp.spawnSync;
const execFileSync = cp.execFileSync;
const fixtureCommands = ['systemctl', 'crontab', 'git', 'gh'];
function capture(command, args, options) {
  const root = fs.mkdtempSync(join(tmpdir(), 'acceptance-child-'));
  const stdout = join(root, 'stdout');
  const stderr = join(root, 'stderr');
  const fds = [fs.openSync(stdout, 'w'), fs.openSync(stderr, 'w')];
  try {
    const result = spawnSync(command, args, { ...options, stdio: ['ignore', ...fds] });
    result.stdout = fs.readFileSync(
      stdout,
      options?.encoding === 'buffer' ? null : options?.encoding
    );
    result.stderr = fs.readFileSync(
      stderr,
      options?.encoding === 'buffer' ? null : options?.encoding
    );
    result.output = [null, result.stdout, result.stderr];
    return result;
  } finally {
    for (const fd of fds) fs.closeSync(fd);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

cp.spawnSync = (command, args, options) => {
  if (!Array.isArray(args)) {
    options = args;
    args = [];
  }
  return options?.stdio === undefined &&
    options?.input === undefined &&
    (fixtureCommands.includes(command) ||
      (options?.shell && (process.env.PILOT_CONFORMANCE || command.startsWith('fixture-cap '))))
    ? capture(command, args, options)
    : spawnSync(command, args, options);
};

cp.execFileSync = (command, args, options) => {
  if (!fixtureCommands.includes(command) || options?.input !== undefined) {
    return execFileSync(command, args, options);
  }
  const result = capture(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Object.assign(new Error(`${command} exited ${result.status}`), result);
  return result.stdout;
};
syncBuiltinESMExports();

const mode = process.env.PILOT_REGISTRY_CASE;
if (mode) {
  const refuse = globalThis.fetch;
  const good = fs.readFileSync(process.env.PILOT_GOOD_CONTENT, 'utf8');
  const digest = createHash('sha256').update(good).digest('hex');
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (
      !['https://primary.invalid', 'https://secondary.invalid'].includes(url.origin) ||
      (init?.method ?? 'GET') !== 'GET'
    ) {
      return refuse();
    }
    if (url.pathname.endsWith('/evidence')) return new Response(null, { status: 404 });
    if (!url.pathname.endsWith('/content')) {
      return Response.json({ name: 'pilot/example', version: '1.0.0' });
    }

    attempts++;
    fs.appendFileSync(process.env.PILOT_CONTENT_CALLS, `${url.origin}\n`);
    if (mode === 'unauthorized' || url.hostname === 'secondary.invalid') {
      return Response.json(
        { error: { message: 'Unauthorized fixture response' } },
        { status: 401 }
      );
    }
    if (mode === 'run-pull-registry-errors' || (mode === 'transient-not-found' && attempts === 1)) {
      return Response.json({ error: { message: 'Not found fixture response' } }, { status: 404 });
    }
    const body =
      mode === 'persistent-digest' || (mode === 'transient-digest' && attempts === 1)
        ? '# Incorrect fixture\n'
        : good;
    return new Response(body, { headers: { 'X-Dossier-Digest': `sha256:${digest}` } });
  };
}
