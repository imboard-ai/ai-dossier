/** Opt-in historical comparison. Run from the repository checkout on Linux. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const repo = here('../../');
const oracleSource = fs.readFileSync(here('./workflow-oracles.json'), 'utf8');
const oracle = JSON.parse(oracleSource);
const loader = createRequire(import.meta.url).resolve('tsx');
const preload = here('./workflow-pilot-preload.mjs');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fixed = {
  1240: 'af4666eacccac655d30348c8d9e394dc35d5e475',
  1243: 'ecbffef3885bbd46d6c98960d5ca2c38bfbf517b',
  1284: '92cc549365580cebecf616b428cd8f0f805a18ce',
};
const conformance = {
  1240: ['src/__tests__/multi-registry.test.ts', 'src/__tests__/commands/run.test.ts'],
  1243: ['src/__tests__/sched-service.test.ts'],
  1284: ['src/__tests__/commands/cap.test.ts'],
};
const controls = {
  1240: 'unauthorized',
  1243: 'active-without-lease',
  1284: 'declared-four',
};

function run(command, args, cwd, env, timeout = 30_000) {
  const io = fs.mkdtempSync(join(tmpdir(), 'acceptance-io-'));
  const stdout = join(io, 'stdout');
  const stderr = join(io, 'stderr');
  const fds = [fs.openSync(stdout, 'w'), fs.openSync(stderr, 'w')];
  try {
    const result = spawnSync(command, args, { cwd, env, stdio: ['ignore', ...fds], timeout });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    const output = fs.readFileSync(stdout, 'utf8');
    return {
      status: result.status,
      output: output + fs.readFileSync(stderr, 'utf8'),
      stdout: output,
    };
  } finally {
    for (const fd of fds) fs.closeSync(fd);
    fs.rmSync(io, { recursive: true, force: true });
  }
}

function setup(root, id) {
  const cwd = join(root, id);
  const home = join(cwd, 'home');
  const bin = join(cwd, 'bin');
  const forbidden = join(cwd, 'forbidden');
  const scratch = join(cwd, 'scratch');
  for (const dir of [home, bin, scratch]) fs.mkdirSync(dir, { recursive: true });
  return {
    cwd,
    home,
    bin,
    forbidden,
    env: {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: scratch,
      PATH: bin,
      DOSSIER_SKIP_UPDATE_CHECK: '1',
      WORKFLOW_FIXTURE_FORBIDDEN: forbidden,
    },
  };
}

function cli(w, snapshot, args) {
  const result = run(
    process.execPath,
    ['--import', preload, '--import', loader, join(snapshot, 'cli/src/cli.ts'), ...args],
    w.cwd,
    w.env
  );
  assert.equal(fs.existsSync(w.forbidden), false, 'attempted a forbidden operation');
  assert.doesNotMatch(result.output, /\bEPERM\b|ERR_MODULE_NOT_FOUND|Cannot find module/);
  return result;
}

function script(w, name, body) {
  fs.writeFileSync(join(w.bin, name), `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
}

function read(path) {
  return fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : '';
}

function writeJson(path, value) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, JSON.stringify(value));
}

function registry(w, snapshot, id) {
  const body = '# Offline acceptance fixture\n';
  const good = `---dossier\n${JSON.stringify({
    name: 'example',
    title: 'Offline acceptance',
    version: '1.0.0',
    risk_level: 'low',
    checksum: { algorithm: 'sha256', hash: digest(body) },
  })}\n---\n${body}`;
  const content = join(w.cwd, 'good.ds.md');
  const calls = join(w.cwd, 'calls');
  fs.writeFileSync(content, good);
  const registries = { pilotPrimary: { url: 'https://primary.invalid' } };
  if (id === 'run-pull-registry-errors') {
    registries.pilotSecondary = { url: 'https://secondary.invalid' };
  }
  writeJson(join(w.home, '.dossier/config.json'), { registries });
  Object.assign(w.env, {
    PILOT_REGISTRY_CASE: id,
    PILOT_GOOD_CONTENT: content,
    PILOT_CONTENT_CALLS: calls,
  });
  const args =
    id === 'run-pull-registry-errors'
      ? ['run', 'pilot/example@1.0.0', '--pull', '--dry-run']
      : ['pull', 'pilot/example@1.0.0', '--force'];
  const { status, output } = cli(w, snapshot, args);
  const observed = {
    attempts: read(calls).trim().split('\n').filter(Boolean).length,
    exit: status === 0 ? 'success' : 'failure',
    cachedFixture: read(join(w.home, '.dossier/cache/pilot/example/1.0.0.ds.md')) === good,
  };
  const diagnostics = [
    ['registry', 'https://primary.invalid'],
    ['status', /status:\s*200/],
    ['expected-digest', digest(good)],
    ['actual-digest', digest('# Incorrect fixture\n')],
    ['primary-registry', 'pilotPrimary'],
    ['secondary-registry', 'pilotSecondary'],
    ['not-found', 'Not found fixture response'],
    ['unauthorized', 'Unauthorized fixture response'],
  ];
  return {
    ...observed,
    diagnostics: diagnostics
      .filter(([, pattern]) =>
        typeof pattern === 'string' ? output.includes(pattern) : pattern.test(output)
      )
      .map(([label]) => label),
  };
}

function service(w, snapshot, id) {
  const rejected = id.startsWith('rejected-');
  const inspection = 'Fixture manager rejected the unit setting';
  const units = join(w.cwd, 'units');
  const unit = join(units, 'dossier-sched-pilot-case.service');
  const shared = ['--project', 'pilot-case', '--unit-dir', units];
  fs.mkdirSync(units);
  script(
    w,
    'gh',
    `
const args = process.argv.slice(2);
if (JSON.stringify(args) !== '["repo","view","--json","owner,name"]') {
  require('node:fs').appendFileSync(process.env.WORKFLOW_FIXTURE_FORBIDDEN, 'forge command');
  process.exit(98);
}
console.log(JSON.stringify({ owner: { login: 'pilot' }, name: 'case' }));
`
  );
  script(
    w,
    'systemctl',
    `
const action = process.argv[3];
if (action === 'show') {
  console.log(${JSON.stringify(
    rejected
      ? `LoadState=bad-setting\nActiveState=inactive\nLoadError=${inspection}`
      : `LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${process.pid}`
  )});
} else if (['start', 'restart'].includes(action) && ${rejected}) {
  console.error(${JSON.stringify(inspection)});
  process.exitCode = 1;
} else if (!['daemon-reload', 'enable', 'start', 'restart', 'is-active', 'is-enabled'].includes(action)) {
  process.exitCode = 1;
}
`
  );
  script(w, 'crontab', 'process.exitCode = 1;');
  if (id === 'active-with-lease') {
    writeJson(join(w.home, '.dossier/sched/pilot-case/.sched-engine-lease/holder.json'), {
      pid: process.pid,
      pid_start: null,
      id: 'offline-pilot',
    });
  }
  const install = [
    'sched',
    'service',
    'install',
    '--repo-dir',
    w.cwd,
    '--mode',
    'systemd',
    ...shared,
  ];
  if (id === 'rejected-status') {
    // Render through the public CLI before asking for status.
    const rendered = cli(w, snapshot, [...install, '--no-activate']);
    assert.equal(rendered.status, 0, `unit setup failed: ${rendered.output}`);
    return {
      reasonVisible: cli(w, snapshot, ['sched', 'service', 'status', ...shared]).output.includes(
        inspection
      ),
    };
  }
  const { status, output } = cli(w, snapshot, install);
  const rendered = read(unit);
  return {
    exit: status === 0 ? 'success' : 'failure',
    workingDirectory: rendered.split('\n').includes(`WorkingDirectory=${w.cwd}`)
      ? 'unquoted-absolute'
      : 'missing-or-invalid',
    reasonVisible: rejected ? output.includes(inspection) : /no live engine lease/.test(output),
    reportsSuccess: /supervisor installed\/updated/i.test(output),
  };
}

function capability(w, snapshot, id) {
  const folder = join(w.cwd, '.dossier', 'automation');
  fs.mkdirSync(folder, { recursive: true });
  script(w, 'fixture-cap', 'process.exitCode = Number(process.argv[2]);');
  const code = id === 'declared-four' ? 4 : 3;
  const decline = id.startsWith('declared-') ? '    decline_exit_code: 3\n' : '';
  fs.writeFileSync(
    join(folder, 'manifest.yaml'),
    `capabilities:\n  pilot.check:\n    command: fixture-cap ${code}\n${decline}`
  );
  const path = join(w.cwd, 'envelope.json');
  cli(w, snapshot, [
    'cap',
    'run',
    id === 'undeclared' ? 'pilot.missing' : 'pilot.check',
    '--envelope-file',
    path,
  ]);
  const output = JSON.parse(read(path));
  return { classification: output.outcome, envelopeExit: output.exit_code };
}

const probes = { 1240: registry, 1243: service, 1284: capability };

function differences(expected, actual) {
  return Object.entries(expected).flatMap(([key, value]) => {
    const observed = actual[key];
    const matches = Array.isArray(value)
      ? value.every((item) => observed?.includes(item))
      : Object.is(value, observed);
    return matches ? [] : [{ key, expected: value, observed }];
  });
}

function archive(root, label, ref) {
  const dest = join(root, label);
  fs.mkdirSync(dest);
  const tar = join(root, `${label}.tar`);
  assert.equal(
    run(
      'git',
      ['archive', '--output', tar, ref, 'cli', 'packages/sched', 'test-support'],
      repo,
      process.env
    ).status,
    0
  );
  assert.equal(run('tar', ['-xf', tar, '-C', dest], repo, process.env).status, 0);
  fs.unlinkSync(tar);
  fs.symlinkSync(resolve(repo, 'node_modules'), join(dest, 'node_modules'));
  return dest;
}

function weaken(snapshot, issue) {
  const variants = {
    1240: ['multi-registry.ts', 'e.statusCode === 404', '(e.statusCode ?? 0) >= 400'],
    1243: ['sched-service.ts', /lease\?\.alive &&\s*lease\.pid === state\.pid &&/, ''],
    1284: ['capability.ts', 'res.status === declineExitCode', 'res.status >= declineExitCode'],
  };
  const [source, from, to] = variants[issue];
  const path = join(snapshot, 'cli', 'src', source);
  const input = fs.readFileSync(path, 'utf8');
  const updated = input.replace(from, to);
  assert.notEqual(input, updated, `failed to apply control for #${issue}`);
  fs.writeFileSync(path, updated);
}

function measure(root, issue, label, ref, mutation = false) {
  const snapshot = archive(root, label, ref);
  if (mutation) weaken(snapshot, issue);
  const start = performance.now();
  const cases = Object.entries(oracle[issue].cases).map(([id, expected]) => {
    const observed = probes[issue](setup(root, `${label}-${id}`), snapshot, id);
    return { id, observed, findings: differences(expected, observed) };
  });
  const probeMs = Math.round(performance.now() - start);
  const existing = setup(root, `${label}-conformance`);
  for (const command of [
    'gh',
    'curl',
    'wget',
    'ssh',
    'npm',
    'npx',
    'codex',
    'claude',
    'systemctl',
    'crontab',
  ]) {
    script(
      existing,
      command,
      "require('node:fs').appendFileSync(process.env.WORKFLOW_FIXTURE_FORBIDDEN, 'external command'); process.exitCode = 98;"
    );
  }
  const config = join(snapshot, 'cli', 'pilot-vitest.config.mjs');
  fs.writeFileSync(
    config,
    `import upstream from './vitest.config.ts'; export default { ...upstream, cacheDir: ${JSON.stringify(join(existing.cwd, 'vite-cache'))} };\n`
  );
  const conformanceStart = performance.now();
  const result = run(
    process.execPath,
    [
      resolve(repo, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--config',
      config,
      ...conformance[issue],
      '--reporter=json',
    ],
    join(snapshot, 'cli'),
    {
      ...existing.env,
      PATH: `${existing.bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      PILOT_CONFORMANCE: '1',
      NODE_OPTIONS: `--import=${pathToFileURL(preload)}`,
    },
    120_000
  );
  const conformanceMs = Math.round(performance.now() - conformanceStart);
  let report = {};
  try {
    report = JSON.parse(result.stdout);
  } catch {
    // Missing or corrupt protocol output is inconclusive, independently of exit status.
  }
  const suites = Array.isArray(report.testResults) ? report.testResults : [];
  const setupFailed =
    suites.length !== conformance[issue].length ||
    suites.some((suite) => !suite.assertionResults?.length);
  const namedFailures = suites.flatMap((suite) =>
    (suite.assertionResults ?? [])
      .filter((test) => test.status === 'failed')
      .map((test) => test.fullName)
  );
  const unavailable =
    setupFailed ||
    fs.existsSync(existing.forbidden) ||
    !((report.numPassedTests ?? 0) + (report.numFailedTests ?? 0)) ||
    (result.status !== 0 && namedFailures.length === 0);
  return {
    ref,
    cases,
    probeMs,
    conformance: {
      elapsedMs: conformanceMs,
      exit: result.status,
      passed: report.numPassedTests ?? null,
      failed: report.numFailedTests ?? null,
      namedFailures,
      verdict: unavailable ? 'inconclusive' : result.status === 0 ? 'pass' : 'assertion-failures',
    },
  };
}

function main(issues) {
  assert.equal(process.platform, 'linux', 'Only the Linux fixtures are implemented.');
  assert.ok(
    issues.every((issue) => Object.hasOwn(oracle, issue)),
    'Use issue numbers 1240, 1243, or 1284.'
  );
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'workflow-acceptance-')));
  try {
    return issues.map((issue) => {
      const original = measure(root, issue, `${issue}-original`, oracle[issue].original);
      const corrected = measure(root, issue, `${issue}-corrected`, fixed[issue]);
      const weakened = measure(root, issue, `${issue}-weakened`, fixed[issue], true);
      assert.ok(
        original.cases.some((row) => row.findings.length),
        `original #${issue} was not detected`
      );
      assert.ok(
        corrected.cases.every((row) => !row.findings.length),
        `#${issue} corrected acceptance failure: ${JSON.stringify(corrected.cases)}`
      );
      assert.deepEqual(
        weakened.cases.filter((row) => row.findings.length).map((row) => row.id),
        [controls[issue]],
        `weakened #${issue} must fail only its boundary control`
      );
      return { issue: Number(issue), original, corrected, weakened };
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

try {
  const args = process.argv.slice(2);
  process.stdout.write(
    `${JSON.stringify(
      {
        schemaVersion: 1,
        mode: 'shadow',
        oracleSha256: digest(oracleSource),
        issues: main(args.length ? args : Object.keys(oracle)),
      },
      null,
      2
    )}\n`
  );
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ schemaVersion: 1, mode: 'shadow', error: error.message })}\n`
  );
  process.exitCode = 1;
}
