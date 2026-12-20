import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseDossierContent } from '@ai-dossier/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tsx = createRequire(import.meta.url).resolve('tsx');
const cli = path.resolve(__dirname, '../../cli.ts');
const fixtureScript = path.resolve(__dirname, '../../../test/smoke/codex-fixture.mjs');
const promptLine = 'Literal prompt: "quotes", $HOME, and café';
const credential = 'FAKE_CODEX_TOKEN_NEVER_PRINT';
const response = 'Final answer\nsecond line';
const nativeThreadId = '00000000-0000-7000-8000-00000000d053';
const threadStarted = { type: 'thread.started', thread_id: 'local-fixture' };
const turnStarted = { type: 'turn.started' };
const commentary = {
  type: 'item.completed',
  item: { id: 'item_0', type: 'agent_message', phase: 'commentary', text: promptLine },
};
const finalAnswer = {
  type: 'item.completed',
  item: { id: 'item_1', type: 'agent_message', phase: 'final_answer', text: response },
};
const turnCompleted = {
  type: 'turn.completed',
  usage: {
    input_tokens: 50,
    cached_input_tokens: 12,
    cache_write_input_tokens: 5,
    output_tokens: 25,
    reasoning_output_tokens: 10,
  },
};

function events(...records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

const completeStream = events(threadStarted, turnStarted, commentary, finalAnswer, turnCompleted);

function makeDossier(body: string, extra: Record<string, unknown> = {}): string {
  const metadata = {
    title: 'Codex fixture',
    version: '1.0.0',
    risk_level: 'low',
    checksum: { algorithm: 'sha256', hash: createHash('sha256').update(body).digest('hex') },
    ...extra,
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
const { spawnSync } = require('node:child_process');
const command = path.basename(process.argv[1]);
const headless = process.argv[2] === 'exec';
const stdin = headless ? fs.readFileSync(0, 'utf8') : undefined;
if (headless) {
  fs.writeSync(1, process.env.STUB_EVENTS ?? '');
  fs.writeSync(2, process.env.STUB_STDERR ?? '');
}
const context = process.env.STUB_RECORD_CONTEXT ? {
  scoped: process.env.AI_DOSSIER_CODEX_CHILD === '1',
  thread: process.env.CODEX_THREAD_ID ?? null,
} : undefined;
fs.appendFileSync(process.env.STUB_LAUNCHES, JSON.stringify({
  command, args: process.argv.slice(2), cwd: process.cwd(), stdin, context,
}) + '\\n');
if (command === 'codex' && process.env.STUB_FOLLOW_DOSSIER) {
  const prompt = stdin ?? process.argv.at(-1);
  const childName = /^Run: ai-dossier run ([^\\s]+)$/m.exec(prompt)?.[1];
  if (!childName) process.exit(33);
  const env = { ...process.env };
  delete env.STUB_FOLLOW_DOSSIER;
  for (const attempt of ['nested', 'recursion']) {
    const stdout = fs.openSync(path.join(process.env.TMPDIR, attempt + '.stdout'), 'w');
    const stderr = fs.openSync(path.join(process.env.TMPDIR, attempt + '.stderr'), 'w');
    const extraArgs = attempt === 'recursion' ? ['--llm', 'codex'] : [];
    const result = spawnSync(process.execPath, [
      '--import', process.env.STUB_TSX, process.env.STUB_CLI, 'run', childName, ...extraArgs,
    ], { env, stdio: ['ignore', stdout, stderr], timeout: 12000 });
    fs.closeSync(stdout);
    fs.closeSync(stderr);
    fs.writeFileSync(path.join(process.env.TMPDIR, attempt + '.status'), String(result.status));
  }
}
if (process.env.STUB_SIGNAL) process.kill(process.pid, process.env.STUB_SIGNAL);
else if (process.env.STUB_WAIT) setInterval(() => {}, 1000);
else process.exit(Number(process.env.STUB_EXIT ?? 0));
`;
    for (const command of ['codex', 'claude', 'opencode']) {
      fs.writeFileSync(path.join(bin, command), stub, { mode: 0o700 });
    }
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(
    args: string[] = [],
    extraEnv: NodeJS.ProcessEnv = {},
    settings: { interruptParent?: boolean; dossier?: string; llm?: string | null } = {}
  ) {
    const llmArgs = settings.llm === null ? [] : ['--llm', settings.llm ?? 'codex'];
    return invoke(
      ['run', settings.dossier ?? file, ...llmArgs, ...args],
      extraEnv,
      settings.interruptParent
    );
  }

  async function invoke(args: string[], extraEnv: NodeJS.ProcessEnv = {}, interruptParent = false) {
    const stdoutPath = path.join(root, 'stdout.txt');
    const stderrPath = path.join(root, 'stderr.txt');
    const stdout = fs.openSync(stdoutPath, 'w');
    const stderr = fs.openSync(stderrPath, 'w');
    try {
      const child = spawn(process.execPath, ['--import', tsx, cli, ...args], {
        cwd,
        env: {
          HOME: home,
          USERPROFILE: home,
          PATH: bin,
          TMPDIR: root,
          STUB_LAUNCHES: launches,
          STUB_CLI: cli,
          STUB_TSX: tsx,
          ...extraEnv,
        },
        // The interactive child inherits these descriptors too.
        stdio: ['ignore', stdout, stderr],
        timeout: 15_000,
      });
      const completion = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (interruptParent) {
        await vi.waitFor(() => expect(fs.existsSync(launches)).toBe(true), { timeout: 10_000 });
        child.kill('SIGTERM');
      }
      return {
        status: await completion,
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

  function writeCached(name: string, dossier: string): string {
    const dir = path.join(home, '.dossier', 'cache', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '1.0.0.ds.md'), dossier);
    return `${name}@1.0.0`;
  }

  function chooseClaudeDefault(): string {
    const dir = path.join(home, '.dossier');
    fs.mkdirSync(dir, { recursive: true });
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, '{"defaultLlm":"claude-code"}\n');
    return configPath;
  }

  it('launches exactly one interactive session with the verified dossier and requested model', async () => {
    const result = await run(['--model', 'test-codex-model']);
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

  it('propagates the Codex exit status without falling back', async () => {
    const result = await run([], { STUB_EXIT: '17' });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(17);
    expect(result.stdout).toContain('Execution failed');
    expect(readLaunches()).toEqual([{ command: 'codex', args: ['--', content], cwd }]);
    expect(JSON.parse(readRunLog())).toMatchObject({ llm: 'codex', exit_code: 17 });
  });

  it.each([
    { args: [], command: 'codex -- "<prompt from example dossier.ds.md>"' },
    {
      args: ['--headless'],
      command: 'codex exec --json - (stdin: <prompt from example dossier.ds.md>)',
    },
  ])('previews a redacted Codex invocation without launching anything ($args)', async ({
    args,
    command,
  }) => {
    const plan = path.join(root, 'plan.json');
    const result = await run([...args, '--dry-run', '--plan-out', plan]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const planContent = fs.readFileSync(plan, 'utf8');
    expect(result.stdout).toContain(command);
    expect(JSON.parse(planContent)).toMatchObject({ execution: { command } });
    expect(`${result.stdout}${result.stderr}${planContent}${readRunLog()}`).not.toContain(
      promptLine
    );
    expect(fs.existsSync(launches)).toBe(false);
  });

  it.each([
    { args: [] },
    { args: ['--headless'] },
  ])('refuses a tampered dossier even from an existing agent host ($args)', async ({ args }) => {
    fs.writeFileSync(file, content.replace(promptLine, 'Tampered prompt'));
    const result = await run(args, { OPENCODE: '1' });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain('Verification failed - cannot execute');
    expect(`${result.stdout}${result.stderr}`).not.toContain('Tampered prompt');
    expect(fs.existsSync(launches)).toBe(false);
    expect(JSON.parse(readRunLog())).toMatchObject({ verification: 'failed', exit_code: 1 });
  });

  it.each([
    { args: [] },
    { args: ['--headless'] },
  ])('reports a missing Codex executable without trying another agent ($args)', async ({
    args,
  }) => {
    fs.unlinkSync(path.join(bin, 'codex'));
    const result = await run(args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Codex executable not found');
    expect(`${result.stdout}${result.stderr}${readRunLog()}`).not.toContain(promptLine);
    expect(fs.existsSync(launches)).toBe(false);
  });

  it.each([
    ['--budget', '1'],
    ['--permission-mode', 'plan'],
    ['--allowed-tools', 'Read'],
  ])('rejects the unsupported %s option without launching anything', async (flag, value) => {
    const result = await run(['--headless', flag, value]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`--llm codex does not support ${flag}`);
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('keeps malformed prompt data out of spawn errors', async () => {
    fs.writeFileSync(file, makeDossier(`${promptLine}\0`));
    const result = await run();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('The Codex prompt contains a null byte');
    expect(`${result.stdout}${result.stderr}${readRunLog()}`).not.toContain(promptLine);
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('passes the verified prompt through stdin and emits only the confirmed final response', async () => {
    const result = await run(['--headless', '--model', 'test-codex-model'], {
      STUB_EVENTS: completeStream,
      STUB_STDERR: credential,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`\n${response}\n`);
    expect(readLaunches()).toEqual([
      {
        command: 'codex',
        args: ['exec', '--json', '--model', 'test-codex-model', '-'],
        cwd,
        stdin: content,
      },
    ]);
    const logged = readRunLog();
    expect(JSON.parse(logged)).toMatchObject({
      llm: 'codex',
      exit_code: 0,
      model: 'test-codex-model',
      input_tokens: 50,
      output_tokens: 25,
      reasoning_tokens: 10,
      cache_read_tokens: 12,
      cache_creation_tokens: 5,
      total_cost_usd: null,
    });
    expect(`${result.stdout}${result.stderr}${logged}`).not.toContain(credential);
    expect(`${result.stdout}${result.stderr}${logged}`).not.toContain(promptLine);
    expect(result.stdout).not.toContain('turn.completed');
    expect(logged).not.toContain(response.split('\n')[0]);
  });

  it.each([
    {
      kind: 'malformed JSONL',
      stream: `${completeStream}{ "detail": "${credential}`,
      message: 'malformed JSONL',
    },
    {
      kind: 'incomplete turn',
      stream: events(threadStarted, turnStarted, finalAnswer),
      message: 'without a completed turn and final response',
    },
    {
      kind: 'unfinished goal continuation after a completed turn',
      stream: `${completeStream}${events(turnStarted, commentary)}`,
      message: 'without a completed turn and final response',
    },
    {
      kind: 'commentary without a final answer',
      stream: events(threadStarted, turnStarted, commentary, turnCompleted),
      message: 'without a completed turn and final response',
    },
    {
      kind: 'failed turn',
      stream: events(threadStarted, turnStarted, finalAnswer, {
        type: 'turn.failed',
        error: { message: credential },
      }),
      message: 'reported an agent failure',
    },
    {
      kind: 'fatal stream error',
      stream: events({ type: 'error', message: credential }),
      message: 'reported an agent failure',
    },
  ])('returns a redacted failure for $kind even after a zero exit', async ({ stream, message }) => {
    const result = await run(['--headless'], { STUB_EVENTS: stream, STUB_STDERR: credential });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(message);
    expect(JSON.parse(readRunLog())).toMatchObject({ exit_code: 2 });
    const reported = `${result.stdout}${result.stderr}${readRunLog()}`;
    for (const privateText of [response, credential, promptLine]) {
      expect(reported).not.toContain(privateText);
    }
  });

  it('uses the last completed response across successive Codex goal turns', async () => {
    const finalGoal = 'Goal complete.';
    const unphasedMessage = {
      type: 'item.completed',
      item: { id: 'item_2', type: 'agent_message', text: finalGoal },
    };
    const result = await run(['--headless'], {
      STUB_EVENTS: `${completeStream}${events(turnStarted, unphasedMessage, turnCompleted)}`,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(finalGoal);
    expect(result.stdout).not.toContain(response);
    expect(JSON.parse(readRunLog())).toMatchObject({ input_tokens: 100, output_tokens: 50 });
  });

  it('propagates a nonzero Codex exit even when the event stream looks successful', async () => {
    const result = await run(['--headless'], {
      STUB_EVENTS: completeStream,
      STUB_STDERR: credential,
      STUB_EXIT: '17',
    });
    expect(result.status).toBe(17);
    expect(result.stderr).toContain('Codex exited unsuccessfully');
    expect(JSON.parse(readRunLog())).toMatchObject({ exit_code: 17 });
    expect(`${result.stdout}${result.stderr}${readRunLog()}`).not.toContain(credential);
    expect(result.stdout).not.toContain(response);
  });

  it('returns signal status when Codex is interrupted', async () => {
    const result = await run(['--headless'], {
      STUB_EVENTS: completeStream,
      STUB_SIGNAL: 'SIGINT',
    });
    expect(result.status).toBe(130);
    expect(result.stderr).toContain('Codex was interrupted (SIGINT)');
    expect(result.stdout).not.toContain(response);
    expect(JSON.parse(readRunLog())).toMatchObject({ exit_code: 130 });
  });

  it('forwards cancellation to Codex and suppresses a previously completed turn', async () => {
    const result = await run(
      ['--headless'],
      { STUB_EVENTS: completeStream, STUB_WAIT: '1' },
      {
        interruptParent: true,
      }
    );
    expect(result.status).toBe(143);
    expect(result.stderr).toContain('Codex was interrupted (SIGTERM)');
    expect(result.stdout).not.toContain(response);
    expect(JSON.parse(readRunLog())).toMatchObject({ exit_code: 143 });
  });

  it('installs, follows, updates, and removes a signed registry skill from an isolated Codex home', async () => {
    const generated = spawnSync(process.execPath, [fixtureScript, root], {
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(generated.status, generated.stderr).toBe(0);
    chooseClaudeDefault();
    const source = 'walkthrough/codex-smoke-skill';
    const parentName = 'walkthrough/codex-smoke-parent@1.0.0';
    const childName = 'walkthrough/codex-smoke-child@1.0.0';
    const registry = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'));
    const env = {
      DOSSIER_WALKTHROUGH_FIXTURE: root,
      DOSSIER_REGISTRY_URL: 'https://dossier-walkthrough.invalid',
      NODE_OPTIONS: `--import=${pathToFileURL(fixtureScript).href}`,
    };
    const command = async (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
      const result = await invoke(args, { ...env, ...extraEnv });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      return result;
    };

    const siblingFiles = ['.claude', '.config/opencode'].map((sibling) =>
      path.join(home, sibling, 'skills', 'codex-smoke-skill', 'SKILL.md')
    );
    for (const file of siblingFiles) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `Existing skill: ${file}\n`);
    }
    const siblingBytes = siblingFiles.map((file) => fs.readFileSync(file));
    const key = fs.readFileSync(path.join(root, 'fixture.pub'), 'utf8').trim();
    await command(['keys', 'add', '--', key, 'walkthrough-fixture']);

    const installed = await command(['install-skill', source, '--for', 'codex', '--json']);
    const skillsDir = path.join(home, '.agents', 'skills');
    const skillFile = path.join(skillsDir, 'codex-smoke-skill', 'SKILL.md');
    expect(JSON.parse(installed.stdout)).toMatchObject({
      target: 'codex',
      source,
      location: skillFile,
      version: '1.0.0',
    });
    expect(fs.readdirSync(skillsDir)).toEqual(['codex-smoke-skill']);
    const skill = fs.readFileSync(skillFile, 'utf8');
    expect(skill).toBe(registry[source]['1.0.0']);
    expect(parseDossierContent(skill).rawFrontmatter).toMatchObject({
      name: 'codex-smoke-skill',
      description: 'Run the Codex walkthrough fixture.',
    });
    expect((await command(['verify', skillFile])).stdout).toContain('Signature VERIFIED');

    // Follow the discovered skill's command and then its child inside one simulated native thread.
    const follow = async (prompt: string) => {
      const name = /^Run: ai-dossier run ([^\s]+)$/m.exec(prompt)?.[1];
      if (!name) throw new Error('Fixture did not provide its next dossier command');
      return command(['run', name], { CODEX_THREAD_ID: nativeThreadId });
    };
    const parent = await follow(skill);
    const child = await follow(parent.stdout);
    expect(parent.stdout).toBe(registry['walkthrough/codex-smoke-parent']['1.0.0']);
    expect(child.stdout).toBe(registry['walkthrough/codex-smoke-child']['1.0.0']);
    expect(parent.stderr).toContain('Signature VERIFIED');
    expect(child.stderr).toContain('Signature VERIFIED');
    expect(fs.existsSync(launches)).toBe(false);
    expect(
      readRunLog()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    ).toEqual(
      [parentName, childName].map((dossier) =>
        expect.objectContaining({
          dossier,
          llm: 'codex',
          verification: 'passed',
          nested: true,
          spawned_command: null,
          agent: 'codex',
          session_id: nativeThreadId,
        })
      )
    );

    // This time start a Codex process explicitly and check its real nested CLI invocation.
    const outer = await command(['run', parentName, '--llm', 'codex', '--headless'], {
      STUB_FOLLOW_DOSSIER: '1',
      STUB_RECORD_CONTEXT: '1',
      STUB_EVENTS: events(
        threadStarted,
        turnStarted,
        {
          ...finalAnswer,
          item: { ...finalAnswer.item, text: 'DOSSIER_CODEX_SMOKE_OK' },
        },
        turnCompleted
      ),
    });
    expect(outer.stdout).toContain('DOSSIER_CODEX_SMOKE_OK');
    expect(outer.stdout).toContain('Signature VERIFIED');
    expect(readLaunches()).toEqual([
      expect.objectContaining({ command: 'codex', context: { scoped: true, thread: null } }),
    ]);
    expect(fs.readFileSync(path.join(root, 'nested.status'), 'utf8')).toBe('0');
    expect(fs.readFileSync(path.join(root, 'nested.stdout'), 'utf8')).toBe(child.stdout);
    expect(fs.readFileSync(path.join(root, 'recursion.status'), 'utf8')).toBe('2');

    fs.writeFileSync(path.join(root, 'latest-skill-version'), '2.0.0\n');
    const list = () => command(['install-skill', '--for', 'codex', '--list', '--json']);
    expect(JSON.parse((await list()).stdout)).toMatchObject({
      skills: [
        {
          source,
          targets: ['codex'],
          installedVersion: '1.0.0',
          latestVersion: '2.0.0',
          status: 'behind',
        },
      ],
    });
    const updated = await command(['sync-skills', '--for', 'codex', '--json']);
    expect(JSON.parse(updated.stdout)).toMatchObject({
      target: 'codex',
      results: [{ name: source, status: 'ok', version: '2.0.0' }],
    });
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(registry[source]['2.0.0']);
    expect((await command(['verify', skillFile])).stdout).toContain('Signature VERIFIED');
    expect(JSON.parse((await list()).stdout)).toMatchObject({
      skills: [{ targets: ['codex'], installedVersion: '2.0.0', status: 'current' }],
    });
    const removed = await command([
      'install-skill',
      '--for',
      'codex',
      '--remove',
      'codex-smoke-skill',
      '--json',
    ]);
    expect(JSON.parse(removed.stdout)).toMatchObject({ target: 'codex', source, version: '2.0.0' });
    expect(JSON.parse((await list()).stdout)).toEqual({ target: 'codex', skills: [] });
    expect(fs.existsSync(skillFile)).toBe(false);
    expect(siblingFiles.map((file) => fs.readFileSync(file))).toEqual(siblingBytes);
  }, 60_000);

  it.each([
    { args: [] },
    { args: ['--headless'] },
  ])('contains a Codex launch and keeps the unrelated default ($args)', async ({ args }) => {
    const configPath = chooseClaudeDefault();
    const childDossier = makeDossier('Perform one harmless child step.\n');
    const childName = writeCached('org/nested-step', childDossier);
    const parentDossier = makeDossier(`Run: ai-dossier run ${childName}\n`);
    fs.writeFileSync(file, parentDossier);
    const result = await run(args, {
      STUB_FOLLOW_DOSSIER: '1',
      STUB_RECORD_CONTEXT: '1',
      STUB_EVENTS: completeStream,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readLaunches()).toEqual([
      expect.objectContaining({ command: 'codex', context: { scoped: true, thread: null } }),
    ]);
    const readAttempt = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
    expect(readAttempt('nested.status')).toBe('0');
    expect(readAttempt('nested.stdout')).toBe(childDossier);
    expect(readAttempt('recursion.status')).toBe('2');
    expect(readAttempt('recursion.stdout')).toBe('');
    expect(readAttempt('recursion.stderr')).toContain('already launched a Codex session');
    const rows = readRunLog()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      dossier: childName,
      llm: 'codex',
      nested: true,
      verification: 'passed',
    });
    expect(rows[1]).toMatchObject({ llm: 'codex', nested: false, verification: 'passed' });

    const unrelated = await run([], {}, { llm: null });
    expect(unrelated.status, unrelated.stderr).toBe(0);
    expect(readLaunches()).toEqual([
      expect.objectContaining({ command: 'codex' }),
      expect.objectContaining({ command: 'claude' }),
    ]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{"defaultLlm":"claude-code"}\n');
  });

  it('respects a deliberate override and clears Codex context only for its child', async () => {
    chooseClaudeDefault();
    const result = await run(
      [],
      {
        CODEX_THREAD_ID: nativeThreadId,
        AI_DOSSIER_CODEX_CHILD: '1',
        STUB_RECORD_CONTEXT: '1',
      },
      { llm: 'opencode' }
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readLaunches()).toEqual([
      expect.objectContaining({ command: 'opencode', context: { scoped: false, thread: null } }),
    ]);
  });

  it('fails verification before handing off anything from a Codex thread', async () => {
    fs.writeFileSync(file, content.replace(promptLine, 'Tampered prompt'));
    const result = await run([], { CODEX_THREAD_ID: nativeThreadId }, { llm: null });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Verification failed - cannot execute');
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('does not skip verification or apply process controls to a session handoff', async () => {
    const result = await run(
      ['--skip-all-checks', '--headless', '--model', 'unused'],
      {
        CODEX_THREAD_ID: nativeThreadId,
      },
      { llm: null }
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--model, --headless, --skip-all-checks');
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('identifies required Claude-only tooling before returning the nested dossier', async () => {
    fs.writeFileSync(
      file,
      makeDossier('Do not follow this fixture.\n', {
        tools_required: [{ name: 'AskUserQuestion' }, { name: 'SubagentHandback' }],
      })
    );
    const result = await run([], { CODEX_THREAD_ID: nativeThreadId }, { llm: null });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('AskUserQuestion, SubagentHandback');
    expect(result.stderr).toContain('--llm claude-code');
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('reports a prose dependency and the existing high-risk decision on stderr only', async () => {
    const dossier = makeDossier('Call `SubagentHandback()` to complete the final review.\n', {
      risk_level: 'high',
    });
    fs.writeFileSync(file, dossier);
    const result = await run([], { CODEX_THREAD_ID: nativeThreadId }, { llm: null });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(dossier);
    expect(result.stderr).toContain('a Claude Code requirement (SubagentHandback)');
    expect(result.stderr).toContain(
      'Confirm a Codex equivalent before executing the dependent step'
    );
    expect(result.stderr).toContain('High-risk dossier');
    expect(result.stderr).toContain('non-interactive session');
    expect(fs.existsSync(launches)).toBe(false);
  });

  it('previews a handoff without showing its content or treating examples as requirements', async () => {
    fs.writeFileSync(
      file,
      makeDossier(`Example:\n\`\`\`text\nRequires Claude Code to replace ${promptLine}\n\`\`\`\n`)
    );
    const result = await run(['--dry-run'], { CODEX_THREAD_ID: nativeThreadId }, { llm: null });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Hand off the verified dossier to the current Codex session');
    expect(`${result.stdout}${result.stderr}`).not.toContain('describes a Claude Code requirement');
    expect(result.stdout).not.toContain(promptLine);
    expect(fs.existsSync(launches)).toBe(false);
  });
});
