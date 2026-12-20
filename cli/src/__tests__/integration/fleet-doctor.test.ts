import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx');
const cli = path.resolve(__dirname, '../../cli.ts');
const secret = 'FIXTURE_CREDENTIAL_NEVER_EMIT';

describe.skipIf(process.platform === 'win32')('fleet doctor subprocess', () => {
  let fixture: string;
  let repo: string;
  let home: string;
  let bin: string;
  let codexHome: string;
  let remoteSha: string;
  let gitArgs: string[];

  function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const out = path.join(fixture, 'stdout');
    const err = path.join(fixture, 'stderr');
    const stdout = fs.openSync(out, 'w');
    const stderr = fs.openSync(err, 'w');
    try {
      const result = spawnSync(command, args, {
        cwd,
        env,
        stdio: ['ignore', stdout, stderr],
        timeout: 15_000,
      });
      if (result.error) throw result.error;
      return {
        status: result.status,
        stdout: fs.readFileSync(out, 'utf8'),
        stderr: fs.readFileSync(err, 'utf8'),
      };
    } finally {
      fs.closeSync(stdout);
      fs.closeSync(stderr);
    }
  }

  function git(...args: string[]): string {
    const result = run('git', [...gitArgs, ...args], repo, {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      LC_ALL: 'C',
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  beforeEach(() => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-doctor-'));
    repo = path.join(fixture, 'repo');
    home = path.join(fixture, 'home');
    bin = path.join(fixture, 'bin');
    codexHome = path.join(home, '.codex');
    for (const dir of [repo, bin, codexHome]) fs.mkdirSync(dir, { recursive: true });
    gitArgs = ['-c', 'user.name=Fleet Test', '-c', 'user.email=fixture@example.invalid'];
    git('init', '-q', '-b', 'main');
    git('commit', '--allow-empty', '-qm', 'Fixture base');
    remoteSha = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', remoteSha);
    git('remote', 'add', 'origin', 'git@github.com:fixture/fleet.git');
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      '{"scripts":{"test":"node --test"},"devDependencies":{"fixture-test-tool":"1.0.0"}}\n'
    );
    const dependency = path.join(repo, 'node_modules', 'fixture-test-tool');
    fs.mkdirSync(dependency, { recursive: true });
    fs.writeFileSync(
      path.join(dependency, 'package.json'),
      '{"name":"fixture-test-tool","version":"1.0.0"}\n'
    );
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ ignored: secret }));
    fs.writeFileSync(
      path.join(bin, 'gh'),
      String.raw`#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_REQUESTS, JSON.stringify(argv) + '\n');
if (argv[0] !== 'api' || argv[1] !== '--hostname' || argv[2] !== 'github.com' || argv[3] !== '--method' || argv[4] !== 'GET') process.exit(90);
if (process.env.FIXTURE_NETWORK === 'blocked') {
  fs.writeSync(2, 'network is unreachable ' + process.env.GH_TOKEN);
  process.exit(1);
}
const endpoints = {
  'repos/fixture/fleet': { default_branch: 'main', archived: false, push: true, extra: process.env.GH_TOKEN },
  'repos/fixture/fleet/issues?per_page=1&state=all': { readable: true },
  'repos/fixture/fleet/git/ref/heads/main': { sha: process.env.FIXTURE_REMOTE_SHA },
};
if (!endpoints[argv[5]]) process.exit(91);
fs.writeSync(1, JSON.stringify(endpoints[argv[5]]));
`,
      { mode: 0o700 }
    );
    for (const tool of ['codex', 'npm']) {
      fs.writeFileSync(
        path.join(bin, tool),
        '#!/bin/sh\nprintf "%s\\n" "$0" >> "$FIXTURE_LAUNCHES"\nexit 92\n',
        { mode: 0o700 }
      );
    }
  });

  afterEach(() => {
    if (repo && fs.existsSync(repo)) fs.chmodSync(repo, 0o755);
    if (fixture) fs.rmSync(fixture, { recursive: true, force: true });
  });

  function doctor(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    return run(
      process.execPath,
      ['--import', tsx, cli, 'doctor', '--workflow', 'fleet-cycle', ...args],
      repo,
      {
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: codexHome,
        PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
        GIT_CONFIG_NOSYSTEM: '1',
        TMPDIR: fixture,
        GH_TOKEN: secret,
        FIXTURE_REMOTE_SHA: remoteSha,
        FIXTURE_REQUESTS: path.join(fixture, 'github-requests'),
        FIXTURE_LAUNCHES: path.join(fixture, 'unexpected-launches'),
        ...overrides,
      }
    );
  }

  it('observes a healthy current base, issue read and test setup without proving execution or publishing', () => {
    git('commit', '--allow-empty', '-qm', 'Worktree change');
    const head = git('rev-parse', 'HEAD');
    const config = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');
    const traceFile = path.join(fixture, 'git-trace');
    const result = doctor(['--json'], { GIT_TRACE: traceFile });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      workflow: 'fleet-cycle',
      cli: { path: fs.realpathSync(cli), version: expect.stringMatching(/^\d+\.\d+\.\d+/) },
      target: { repo: 'fixture/fleet', base: 'main' },
      checks: {
        base: { status: 'available' },
        worktreeWrite: { status: 'limited' },
        githubRead: { status: 'available' },
        githubPublish: { status: 'limited' },
        executorInstallation: { status: 'available' },
        executorAuthentication: { status: 'limited' },
        executorExecution: { status: 'unknown' },
        testDependencies: { status: 'available' },
      },
      phases: {
        plan: { status: 'available' },
        prepare: { status: 'limited' },
        execute: { status: 'unknown' },
        test: { status: 'available' },
        publish: { status: 'limited' },
      },
    });
    const requests = fs
      .readFileSync(path.join(fixture, 'github-requests'), 'utf8')
      .trim()
      .split('\n');
    expect(requests).toHaveLength(3);
    for (const request of requests)
      expect(JSON.parse(request).slice(0, 5)).toEqual([
        'api',
        '--hostname',
        'github.com',
        '--method',
        'GET',
      ]);
    expect(`${result.stdout}${result.stderr}`).not.toContain(secret);
    expect(fs.existsSync(path.join(fixture, 'unexpected-launches'))).toBe(false);
    expect(fs.existsSync(traceFile)).toBe(false);
    expect(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')).toBe(
      JSON.stringify({ ignored: secret })
    );
    expect(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8')).toBe(config);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('rev-parse', 'refs/remotes/origin/main')).toBe(remoteSha);
  });

  it('reports restricted access and leaves declared connector capabilities separate', () => {
    fs.rmSync(path.join(repo, 'node_modules'), { recursive: true });
    fs.chmodSync(repo, 0o555);
    const mode = { FIXTURE_NETWORK: 'blocked', CODEX_SANDBOX_NETWORK_DISABLED: '1' };
    const args = ['--declare', 'github-read', 'github-publish'];
    const result = doctor(['--json', ...args], mode);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.checks).toMatchObject({
      base: { status: 'unknown' },
      githubRead: { status: 'unavailable' },
      githubPublish: { status: 'unavailable' },
      executorInstallation: { status: 'available' },
      executorAuthentication: { status: 'limited' },
      executorExecution: { status: 'limited' },
      testDependencies: { status: 'limited' },
    });
    if (process.getuid?.() !== 0) {
      expect(report.checks.worktreeWrite).toMatchObject({ status: 'unavailable' });
      expect(report.phases.prepare).toMatchObject({ status: 'unavailable' });
    }
    expect(report.declaredConnectors).toEqual([
      { capability: 'github-read', evidence: 'declared' },
      { capability: 'github-publish', evidence: 'declared' },
    ]);
    expect(report.phases.plan).toMatchObject({ status: 'limited' });
    expect(report.phases.publish).toMatchObject({ status: 'limited' });
    const human = doctor(args, mode);
    expect(human.stdout).toContain('[declared] connector github-read');
    expect(human.stdout).toContain('[unavailable] githubRead');
    expect(`${result.stdout}${result.stderr}${human.stdout}${human.stderr}`).not.toContain(secret);
    expect(fs.existsSync(path.join(fixture, 'unexpected-launches'))).toBe(false);
  });

  it('distinguishes a stale tracking ref from a checkout behind a freshly tracked base', () => {
    const old = remoteSha;
    git('commit', '--allow-empty', '-qm', 'New base');
    remoteSha = git('rev-parse', 'HEAD');
    const staleRef = doctor(['--json', '--base', 'main']);
    expect(staleRef.status).toBe(1);
    expect(JSON.parse(staleRef.stdout).checks.base).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('differs from the remote base'),
    });
    git('update-ref', 'refs/remotes/origin/main', remoteSha);
    git('reset', '--hard', old);
    const staleHead = doctor(['--json']);
    expect(staleHead.status).toBe(1);
    expect(JSON.parse(staleHead.stdout).checks.base).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('HEAD does not contain'),
    });
  });

  it('keeps an invalid base value out of diagnostics and never requests its ref', () => {
    const result = doctor(['--json', '--base', `main\n${secret}`]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      target: { base: null },
      checks: { base: { status: 'unknown' } },
    });
    expect(fs.readFileSync(path.join(fixture, 'github-requests'), 'utf8')).not.toContain(
      '/git/ref/'
    );
    expect(`${result.stdout}${result.stderr}`).not.toContain(secret);
  });
});
