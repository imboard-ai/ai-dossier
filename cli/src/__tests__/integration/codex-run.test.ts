import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx');
const cli = path.resolve(__dirname, '../../cli.ts');
const promptLine = 'Literal prompt: "quotes", $HOME, and café';

function makeDossier(body: string): string {
  const metadata = {
    title: 'Codex fixture',
    version: '1.0.0',
    risk_level: 'low',
    checksum: { algorithm: 'sha256', hash: createHash('sha256').update(body).digest('hex') },
  };
  return `---dossier\n${JSON.stringify(metadata, null, 2)}\n---\n${body}`;
}

describe.skipIf(process.platform === 'win32')('run --llm codex subprocess', () => {
  let root: string;
  let home: string;
  let bin: string;
  let cwd: string;
  let file: string;
  let launches: string;
  let content: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dossier-codex-run-')));
    home = path.join(root, 'home');
    bin = path.join(root, 'bin');
    cwd = path.join(root, 'workspace');
    for (const dir of [home, bin, cwd]) fs.mkdirSync(dir);
    file = path.join(root, 'example dossier.ds.md');
    launches = path.join(root, 'launches.jsonl');
    content = makeDossier(`# Fixture\n\n${promptLine}\n--help\n\n`);
    fs.writeFileSync(file, content);
    const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(process.env.STUB_LAUNCHES, JSON.stringify({
  command: path.basename(process.argv[1]), args: process.argv.slice(2), cwd: process.cwd(),
}) + '\\n');
process.exit(Number(process.env.STUB_EXIT ?? 0));
`;
    for (const command of ['codex', 'claude', 'opencode']) {
      fs.writeFileSync(path.join(bin, command), stub, { mode: 0o700 });
    }
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function run(args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}) {
    const stdoutPath = path.join(root, 'stdout.txt');
    const stderrPath = path.join(root, 'stderr.txt');
    const stdout = fs.openSync(stdoutPath, 'w');
    const stderr = fs.openSync(stderrPath, 'w');
    try {
      const result = spawnSync(
        process.execPath,
        ['--import', tsx, cli, 'run', file, '--llm', 'codex', ...args],
        {
          cwd,
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: bin,
            TMPDIR: root,
            STUB_LAUNCHES: launches,
            ...extraEnv,
          },
          // The interactive child inherits these descriptors too.
          stdio: ['ignore', stdout, stderr],
          timeout: 15_000,
        }
      );
      if (result.error) throw result.error;
      return {
        status: result.status,
        stdout: fs.readFileSync(stdoutPath, 'utf8'),
        stderr: fs.readFileSync(stderrPath, 'utf8'),
      };
    } finally {
      fs.closeSync(stdout);
      fs.closeSync(stderr);
    }
  }

  function readRunLog(): string {
    return fs.readFileSync(path.join(home, '.dossier', 'runs.jsonl'), 'utf8');
  }

  function readLaunches(): unknown[] {
    return fs
      .readFileSync(launches, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  it('launches exactly one interactive session with the verified dossier and requested model', () => {
    const result = run(['--model', 'test-codex-model']);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('Checksum VALID');
    expect(result.stdout).toContain('Mode: interactive');
    expect(readLaunches()).toEqual([
      { command: 'codex', args: ['--model', 'test-codex-model', '--', content], cwd },
    ]);
    const logged = readRunLog();
    expect(JSON.parse(logged)).toMatchObject({
      llm: 'codex',
      verification: 'passed',
      spawned_command: 'codex --model test-codex-model -- "<prompt from example dossier.ds.md>"',
      model: 'test-codex-model',
      exit_code: 0,
    });
    expect(`${result.stdout}${result.stderr}${logged}`).not.toContain(promptLine);
  });

  it('propagates the Codex exit status without falling back', () => {
    const result = run([], { STUB_EXIT: '17' });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(17);
    expect(result.stdout).toContain('Execution failed');
    expect(readLaunches()).toEqual([{ command: 'codex', args: ['--', content], cwd }]);
    expect(JSON.parse(readRunLog())).toMatchObject({ llm: 'codex', exit_code: 17 });
  });

  it('previews a redacted Codex invocation without launching anything', () => {
    const plan = path.join(root, 'plan.json');
    const result = run(['--dry-run', '--plan-out', plan]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const command = 'codex -- "<prompt from example dossier.ds.md>"';
    const planContent = fs.readFileSync(plan, 'utf8');
    expect(result.stdout).toContain(command);
    expect(JSON.parse(planContent)).toMatchObject({ execution: { command } });
    expect(`${result.stdout}${result.stderr}${planContent}${readRunLog()}`).not.toContain(
      promptLine
    );
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('refuses a tampered dossier even from an existing agent host', () => {
    fs.writeFileSync(file, content.replace(promptLine, 'Tampered prompt'));
    const result = run([], { OPENCODE: '1' });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('Verification failed - cannot execute');
    expect(`${result.stdout}${result.stderr}`).not.toContain('Tampered prompt');
    expect(fs.existsSync(launches)).toBe(false);
    expect(JSON.parse(readRunLog())).toMatchObject({ verification: 'failed', exit_code: 1 });
  });

  it('reports a missing Codex executable without trying another agent', () => {
    fs.unlinkSync(path.join(bin, 'codex'));
    const result = run();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Codex executable not found');
    expect(`${result.stdout}${result.stderr}${readRunLog()}`).not.toContain(promptLine);
    expect(fs.existsSync(launches)).toBe(false);
  });

  it.each([
    ['--headless'],
    ['--budget', '1'],
    ['--permission-mode', 'plan'],
    ['--allowed-tools', 'Read'],
  ])('rejects the unsupported %s option without launching anything', (flag, value) => {
    const result = run(value === undefined ? [flag] : [flag, value]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`--llm codex does not support ${flag}`);
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('keeps malformed prompt data out of spawn errors', () => {
    fs.writeFileSync(file, makeDossier(`${promptLine}\0`));
    const result = run();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('The Codex prompt contains a null byte');
    expect(`${result.stdout}${result.stderr}${readRunLog()}`).not.toContain(promptLine);
    expect(fs.existsSync(launches)).toBe(false);
  });
});
