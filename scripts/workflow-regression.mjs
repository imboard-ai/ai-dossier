// Run with node --import tsx scripts/workflow-regression.mjs [--repeat N].
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDossierContent } from '@ai-dossier/core';
import { failLines, mergeRuns } from './test-report.mjs';

const require = createRequire(import.meta.url);
const tsx = require.resolve('tsx');
const { readReexecTargetVersions } = require('../cli/src/engine-version.ts');
const { computeResume, parseMilestones } = require('../cli/src/runstate.ts');
const { compareVersions } = require('../cli/src/version.ts');
const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const cli = file('../cli/src/cli.ts');
const signedFixture = file('../cli/test/smoke/codex-fixture.mjs');
const guard = file('./fixtures/workflow-regression-offline.mjs');
const executor = file('./fixtures/workflow-regression-codex.cjs');
const fixtureVersion = '1.0.0';
const dossierName = 'walkthrough/codex-smoke-child';
const dossierVersion = '1.0.0';
const bodyDigest = '9ebf399a8e4efd49b1c6c5de42917bd04837add53bf2aeef3c73689f05ee777f';
const expectedCliVersion = '0.110.0-next.827.1';
const finalAnswer = 'DOSSIER_CODEX_SMOKE_OK';
const digest = (value) => createHash('sha256').update(value).digest('hex');

function workspace(parent, name) {
  const root = join(parent, name);
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const forbidden = join(root, 'forbidden');
  const launches = join(root, 'launches.jsonl');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin);
  return {
    root,
    home,
    bin,
    forbidden,
    launches,
    env: {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: root,
      PATH: bin,
      DOSSIER_SKIP_UPDATE_CHECK: '1',
      WORKFLOW_FIXTURE_FORBIDDEN: forbidden,
      WORKFLOW_FIXTURE_LAUNCHES: launches,
    },
  };
}

function runChild(w, command, args, env = {}) {
  const out = join(w.root, 'stdout');
  const err = join(w.root, 'stderr');
  const descriptors = [fs.openSync(out, 'w'), fs.openSync(err, 'w')];
  try {
    const result = spawnSync(command, args, {
      cwd: w.root,
      env: { ...w.env, ...env },
      stdio: ['ignore', ...descriptors],
      timeout: 20_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null, 'runner child must exit normally');
    return {
      status: result.status,
      stdout: fs.readFileSync(out, 'utf8'),
      stderr: fs.readFileSync(err, 'utf8'),
    };
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
  }
}

function node(w, args, env) {
  return runChild(w, process.execPath, ['--import', guard, ...args], env);
}

function runCli(w, args, env) {
  return node(w, ['--import', tsx, cli, ...args], env);
}

function createBin(path, contents) {
  fs.writeFileSync(path, `#!${process.execPath}\n${contents}\n`, { mode: 0o700, flag: 'wx' });
}

function installVersion(w, version) {
  const target = join(w.root, 'installations', version, 'bin', 'ai-dossier');
  fs.mkdirSync(dirname(target), { recursive: true });
  fs.writeFileSync(
    join(dirname(target), '..', 'package.json'),
    JSON.stringify({ name: '@ai-dossier/cli', version })
  );
  createBin(target, "process.stdout.write(require('../package.json').version + '\\n');");
  return target;
}

function observeCli(w, path, firstDirectory, version) {
  const resolved = runChild(w, '/bin/sh', ['-c', 'command -v ai-dossier'], { PATH: path });
  assert.equal(resolved.status, 0, 'PATH must resolve an executable');
  const executable = resolved.stdout.trim();
  assert.equal(
    executable,
    join(firstDirectory, 'ai-dossier'),
    'PATH precedence must be observable'
  );
  const invoked = runChild(w, 'ai-dossier', ['--version'], { PATH: path });
  assert.equal(invoked.status, 0, 'version fixture must run');
  assert.equal(invoked.stdout.trim(), version, 'executed manifest must match scenario');
  const selected = readReexecTargetVersions(executable).cli;
  assert.equal(selected, invoked.stdout.trim(), 'production lookup must match invoked binary');
  return { selected, comparison: Math.sign(compareVersions(selected, expectedCliVersion)) };
}

function staleCli(w) {
  const local = join(w.root, 'node_modules', '.bin');
  const global = join(w.home, '.local', 'bin');
  for (const directory of [local, global]) fs.mkdirSync(directory, { recursive: true });
  fs.symlinkSync(installVersion(w, expectedCliVersion), join(global, 'ai-dossier'));
  const localLink = join(local, 'ai-dossier');
  const selectedVersions = [];
  for (const version of ['0.8.1', '0.93.5']) {
    fs.rmSync(localLink, { force: true });
    fs.symlinkSync(installVersion(w, version), localLink);
    const { selected, comparison } = observeCli(w, [local, global].join(delimiter), local, version);
    assert.equal(comparison, -1, 'old local CLI must be detected despite installed global CLI');
    selectedVersions.push(selected);
  }
  const { selected, comparison } = observeCli(
    w,
    [global, local].join(delimiter),
    global,
    expectedCliVersion
  );
  assert.equal(comparison, 0, 'corrected PATH must resolve the exact pinned CLI');
  return {
    knownFailure: { scope: 'local', selectedVersions, stale: true },
    corrected: { scope: 'global', selectedVersion: selected, stale: false },
  };
}

function falseGreen(w) {
  const observe = (status) => {
    const child = node(w, [
      '-e',
      `require('node:fs').writeSync(1, JSON.stringify({
        success: true,
        testResults: [{ name: 'fixture.test.js', status: 'passed',
          assertionResults: [{ status: 'passed', fullName: 'green-looking test' }] }]
      })); process.exit(${status});`,
    ]);
    const report = JSON.parse(child.stdout);
    assert.equal(report.success, true, 'child report must appear green');
    assert.equal(report.testResults[0].assertionResults[0].status, 'passed');
    assert.equal(child.status, status, 'actual child exit must match the fixture');
    const merged = mergeRuns(
      [{ label: 'fixture suite', dir: '.', exitCode: child.status, report, tail: child.stderr }],
      w.root
    );
    return {
      reportGreen: report.success,
      childExit: child.status,
      gateGreen: merged.success,
      failingAssertions: merged.numFailedTests,
      diagnostics: failLines(merged),
    };
  };
  const knownFailure = observe(17);
  const corrected = observe(0);
  assert.equal(knownFailure.gateGreen, false, 'gate must reject a nonzero child exit');
  assert.equal(knownFailure.failingAssertions, 1);
  assert.match(knownFailure.diagnostics[0], /exited 17 with no failing test/);
  assert.equal(corrected.gateGreen, true, 'gate must accept the corrected child');
  assert.equal(corrected.failingAssertions, 0);
  assert.deepEqual(corrected.diagnostics, []);
  return { knownFailure, corrected };
}

function prepareSignedFixture(w) {
  const generated = node(w, [signedFixture, w.root]);
  assert.equal(generated.status, 0, 'signed walkthrough fixture generation must succeed');
  const records = JSON.parse(fs.readFileSync(join(w.root, 'registry.json'), 'utf8'));
  const bytes = records[dossierName][dossierVersion];
  const { frontmatter, body } = parseDossierContent(bytes);
  assert.equal(frontmatter.name, basename(dossierName));
  assert.equal(frontmatter.version, dossierVersion);
  assert.equal(frontmatter.checksum.hash, bodyDigest);
  assert.equal(digest(body), bodyDigest, 'dossier body must match the pinned fixture');
  assert.equal(fs.existsSync(join(w.root, 'fixture.pem')), false, 'private key must be deleted');
  const path = join(w.root, `${basename(dossierName)}.ds.md`);
  fs.writeFileSync(path, bytes);
  const publicKey = fs.readFileSync(join(w.root, 'fixture.pub'), 'utf8').trim();
  return { path, publicKey, digest: digest(bytes) };
}

function readJsonLines(path) {
  if (!fs.existsSync(path)) return [];
  return fs
    .readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function executorScenario(w, dossier, interrupted) {
  for (const command of ['claude', 'opencode', 'gh', 'git', 'npm', 'npx', 'curl', 'ssh', 'wget']) {
    createBin(
      join(w.bin, command),
      `require('node:fs').appendFileSync(process.env.WORKFLOW_FIXTURE_FORBIDDEN, '${command}\\n'); process.exit(98);`
    );
  }
  const trusted = runCli(w, [
    'keys',
    'add',
    '--',
    dossier.publicKey,
    'workflow-regression-fixture',
  ]);
  assert.equal(trusted.status, 0, 'isolated CLI trust store must accept the fixture signing key');

  const install = () => createBin(join(w.bin, 'codex'), fs.readFileSync(executor, 'utf8'));
  const invoke = (interrupt) => {
    const before = readJsonLines(w.launches).length;
    const result = runCli(w, ['run', dossier.path, '--llm', 'codex', '--headless'], {
      WORKFLOW_FIXTURE_INTERRUPT: interrupt ? '1' : '0',
    });
    const launches = readJsonLines(w.launches).slice(before);
    for (const launch of launches) {
      assert.deepEqual(launch, {
        args: ['exec', '--json', '-'],
        cwd: w.root,
        digest: dossier.digest,
      });
    }
    assert.match(result.stdout, /Signature VERIFIED - from trusted author/);
    assert.doesNotMatch(result.stdout + result.stderr, /"type":"turn.completed"/);
    assert.doesNotMatch(result.stdout + result.stderr, /# Codex walkthrough child/);
    return {
      exit: result.status,
      launches: launches.length,
      finalAnswer: result.stdout.split('\n').includes(finalAnswer),
      stderr: result.stderr,
    };
  };

  if (interrupted) install();
  const { stderr, ...knownFailure } = invoke(interrupted);
  assert.deepEqual(
    knownFailure,
    interrupted
      ? { exit: 143, launches: 1, finalAnswer: false }
      : { exit: 2, launches: 0, finalAnswer: false }
  );
  assert.match(stderr, interrupted ? /interrupted \(SIGTERM\)/ : /Codex executable not found/);
  if (!interrupted) install();
  const { stderr: correctedError, ...corrected } = invoke(false);
  assert.deepEqual(corrected, { exit: 0, launches: 1, finalAnswer: true });
  assert.doesNotMatch(correctedError, /Codex executable not found|interrupted \(SIGTERM\)/);
  const audit = readJsonLines(join(w.home, '.dossier', 'runs.jsonl'));
  assert.deepEqual(
    audit.map((record) => [record.llm, record.exit_code]),
    [
      ['codex', knownFailure.exit],
      ['codex', corrected.exit],
    ]
  );
  assert.doesNotMatch(JSON.stringify(audit), /DOSSIER_CODEX_SMOKE_OK|# Codex walkthrough child/);
  return {
    knownFailure: { ...knownFailure, auditedExit: audit[0].exit_code },
    corrected: { ...corrected, auditedExit: audit[1].exit_code },
  };
}

function missingProof(w) {
  const runId = 'r-1343-abcd';
  const milestones = parseMilestones([
    `<!-- runstate:v1 -->\nphase=report status=done run=${runId} at=2026-01-01T00:00:00Z\nnext=done\n`,
  ]);
  assert.equal(milestones.length, 1);
  const evidence = join(w.root, 'issue-state.json');
  const unexpectedProbe = () => {
    fs.appendFileSync(w.forbidden, 'unexpected probe\n');
    throw new Error('Unexpected branch, pull request, or worktree probe.');
  };
  const observe = () => {
    let proofReads = 0;
    const result = computeResume(
      milestones,
      {
        branchOnRemote: unexpectedProbe,
        headOnRemote: unexpectedProbe,
        dirExists: unexpectedProbe,
        prState: unexpectedProbe,
        issueClosed: () => {
          proofReads++;
          return fs.existsSync(evidence)
            ? JSON.parse(fs.readFileSync(evidence, 'utf8')).state === 'CLOSED'
            : null;
        },
      },
      '2026-01-02T00:00:00Z'
    );
    assert.ok(proofReads > 0, 'resolver must seek independent downstream proof');
    assert.equal(result.run_id, runId, 'resolver must keep the original run');
    assert.equal(result.prior_run, undefined, 'resolver must not mint a successor');
    return { phase: result.resume_from, runId: result.run_id, verified: result.verified };
  };
  assert.equal(fs.existsSync(evidence), false);
  const knownFailure = observe();
  assert.deepEqual(knownFailure, { phase: 'report', runId, verified: [] });
  fs.writeFileSync(evidence, '{"state":"CLOSED"}\n', { flag: 'wx' });
  const corrected = observe();
  assert.deepEqual(corrected, { phase: 'done', runId, verified: ['issue-closed'] });
  return { knownFailure, corrected };
}

function runOnce(progress) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'workflow-regression-')));
  try {
    const signing = workspace(root, 'signing');
    const dossier = prepareSignedFixture(signing);
    const definitions = [
      ['stale-cli-shadowing', staleCli],
      ['false-green-check', falseGreen],
      ['unavailable-executor', (w) => executorScenario(w, dossier, false)],
      ['interrupted-run', (w) => executorScenario(w, dossier, true)],
      ['missing-downstream-proof', missingProof],
    ];
    const scenarios = definitions.map(([id, run]) => {
      const w = workspace(root, id);
      try {
        const result = run(w);
        assert.equal(
          fs.existsSync(w.forbidden) ? fs.readFileSync(w.forbidden, 'utf8') : '',
          '',
          'fixture attempted a forbidden effect'
        );
        if (progress.iteration === 1) {
          progress.firstAttempt.knownFailuresDetected++;
          progress.firstAttempt.correctionsPassed++;
        }
        return { id, ...result };
      } catch (error) {
        throw new Error(`${id}: ${error.message}`, { cause: error });
      }
    });
    assert.equal(
      fs.existsSync(signing.forbidden),
      false,
      'signing fixture attempted network access'
    );
    return scenarios;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function main(args, progress) {
  let repeat = 2;
  if (args.length > 0) {
    if (args.length !== 2 || args[0] !== '--repeat' || !/^(?:[1-9]|10)$/.test(args[1])) {
      throw new Error('Usage: node --import tsx scripts/workflow-regression.mjs [--repeat 1-10]');
    }
    repeat = Number(args[1]);
  }
  progress.iteration = 1;
  const scenarios = runOnce(progress);
  for (let iteration = 2; iteration <= repeat; iteration++) {
    progress.iteration = iteration;
    assert.deepEqual(runOnce(progress), scenarios, 'repeated runs must agree');
  }
  return {
    schemaVersion: 1,
    mode: 'offline',
    fixtureVersion,
    dossier: { name: dossierName, version: dossierVersion, bodySha256: bodyDigest },
    repeat,
    firstAttempt: progress.firstAttempt,
    consistent: repeat > 1 ? true : null,
    scenarios,
    passed: true,
  };
}

const progress = {
  iteration: null,
  firstAttempt: { knownFailuresDetected: 0, correctionsPassed: 0 },
};
try {
  process.stdout.write(`${JSON.stringify(main(process.argv.slice(2), progress), null, 2)}\n`);
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ schemaVersion: 1, mode: 'offline', passed: false, ...progress, error: error.message })}\n`
  );
  process.exitCode = 1;
}
