import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RunLogEntry } from '@ai-dossier/core';
import * as scheduler from '@ai-dossier/sched';
import {
  assignToIdleSlot,
  CorruptStateError,
  patchBatch,
  SchedStore,
  transitionSlot,
} from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withBlockedBatch } from '../../../../packages/sched/src/__tests__/helpers/blocked-batch';
import { graphqlIssueResponse } from '../../../../packages/sched/src/__tests__/helpers/graphql-fixtures';
import { reexecUpdatedCli, registerSchedCommand, upgradeHasAgents } from '../../commands/sched';
import {
  checkCliStaleness,
  checkEngineStaleness,
  readReexecTargetVersions,
} from '../../engine-version';
import { readRunLog } from '../../run-log';
import { createTestProgram, type ExecStub, execHandles, execReturns } from '../helpers/test-utils';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn(),
    execFile: vi.fn(),
    spawn: vi.fn(),
    // Persistence's inherited-descriptor kernel lock must stay real in CLI
    // tests; automation subprocesses remain mocked (#1245).
    spawnSync: vi.fn((...args: Parameters<typeof actual.spawnSync>) =>
      args[0] === '/usr/bin/flock' ? actual.spawnSync(...args) : undefined
    ),
  };
});
// `cli/src/run-log.ts`'s LOG_FILE is computed once at import time from
// `os.homedir()` — this file's `vi.stubEnv('HOME', home)` (below) does not
// retroactively change it, so `sched stats` tests mock `readRunLog` directly
// rather than relying on real disk under the stubbed home (unlike the sched
// package's own state, which resolves `os.homedir()` fresh per call).
vi.mock('../../run-log');
// #1300: `sched start` probes the engine's own gh through the async
// `execFile`, which this file mocks to a no-op that never calls back. The
// probe has its own tests (sched-blind*.test.ts); here it reports sighted.
vi.mock('../../sched-blind', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../sched-blind')>();
  return { ...actual, probeGhAuth: vi.fn(async () => ({ ok: true, ghPath: null })) };
});
// `engine-version.ts`'s own cache dir is the same "computed once at import
// time from os.homedir()" shape (#537) — mock `checkEngineStaleness`
// directly (like `run-log`) rather than fighting the real path under the
// stubbed home. Keep the real `formatEngineStaleWarning` — it's a pure
// string formatter with no filesystem/network dependency, and an
// auto-mocked version silently returns undefined (an empty rendered line,
// not a thrown error — the kind of failure a test wouldn't defend against
// without this comment as the tripwire).
vi.mock('../../engine-version', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../engine-version')>();
  return {
    ...actual,
    checkEngineStaleness: vi.fn(),
    checkCliStaleness: vi.fn(),
    readReexecTargetVersions: vi.fn(),
  };
});

let home: string;
let logs: string[];

/** Parse sched args against a fresh program, capturing console output. */
async function runSched(args: string[]): Promise<void> {
  const program = createTestProgram();
  registerSchedCommand(program);
  await program.parseAsync(['node', 'dossier', ...args]);
}

function stubProcessExecve() {
  const target = process as unknown as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(target, 'execve');
  const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  Object.defineProperty(target, 'execve', {
    configurable: true,
    writable: true,
    value: (file: string, args: string[], env: NodeJS.ProcessEnv) => {
      calls.push({ file, args, env });
    },
  });
  return {
    calls,
    restore: () => {
      if (descriptor) Object.defineProperty(target, 'execve', descriptor);
      else delete target.execve;
    },
  };
}

describe('reexecUpdatedCli', () => {
  it('replaces the process with the same Node executable, CLI args, and environment', () => {
    const previousArgv = process.argv;
    process.argv = ['/node', '/global/bin/ai-dossier', 'sched', 'start', '--auto-upgrade'];
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => {
      calls.push({ file, args, env });
      return undefined as never;
    };
    try {
      expect(reexecUpdatedCli(execve)).toBe(true);
    } finally {
      process.argv = previousArgv;
    }
    expect(calls).toEqual([
      {
        file: process.execPath,
        args: [process.execPath, '/global/bin/ai-dossier', 'sched', 'start', '--auto-upgrade'],
        env: process.env,
      },
    ]);
  });

  it('returns false when process replacement is unavailable so the caller can request supervisor restart', () => {
    expect(reexecUpdatedCli(null)).toBe(false);
  });
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-cli-test-home-'));
  vi.stubEnv('HOME', home);
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((msg) => {
    logs.push(String(msg));
  });
  // Default: every enqueue-time label lookup ('gh issue view --json labels') finds no
  // hard-block labels, so existing tests keep their pre-#507 behavior unchanged.
  execReturns('{"labels":[]}');
  // Default: not stale, so every pre-#537 test keeps its old behavior
  // unchanged (no warning line, no journal entry, no auto-upgrade attempt).
  vi.mocked(checkEngineStaleness).mockResolvedValue({
    installed: '0.12.1',
    latest: null,
    stale: false,
  });
  vi.mocked(checkCliStaleness).mockResolvedValue({
    installed: '0.89.6',
    latest: null,
    stale: false,
  });
  // Default: the re-exec target is unresolvable (running from sources), so
  // the post-install verification is skipped and handoff proceeds.
  vi.mocked(readReexecTargetVersions).mockReturnValue({
    cli: null,
    sched: null,
    packageDir: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function statePath(): string {
  return path.join(home, '.dossier', 'sched', 'test-proj', 'state.json');
}

function configPath(): string {
  return path.join(home, '.dossier', 'sched', 'test-proj', 'config.json');
}

function readState(): unknown {
  return JSON.parse(fs.readFileSync(statePath(), 'utf-8'));
}

function journalPath(): string {
  return path.join(home, '.dossier', 'sched', 'test-proj', 'events.jsonl');
}

/** Parsed `events.jsonl` lines, or `[]` if the journal doesn't exist yet. */
function journalEvents(): Array<Record<string, unknown>> {
  if (!fs.existsSync(journalPath())) return [];
  return fs
    .readFileSync(journalPath(), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('ai-dossier sched enqueue', () => {
  it('enqueues issues via flags and persists them', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '101,102',
      '--mode',
      'full',
      '--deps',
      '100',
      '--tier',
      'strong',
      '--project',
      'test-proj',
    ]);
    expect(logs.join('\n')).toContain('Enqueued 2 issue(s)');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries).toHaveLength(2);
    expect(state.entries[0]).toMatchObject({
      issue: 101,
      mode: 'full',
      tier: 'strong',
      deps: [100],
      status: 'queued',
    });
  });

  it('enqueues from a manifest file (AC1)', async () => {
    const manifest = path.join(home, 'manifest.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        project: 'test-proj',
        entries: [
          { issue: 1, mode: 'full' },
          { issue: 2, mode: 'slot', batch: 'b1', deps: [1] },
        ],
      })
    );
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('Enqueued 2 issue(s)');
    const state = readState() as { entries: unknown[]; batches: Array<Record<string, unknown>> };
    expect(state.entries).toHaveLength(2);
    expect(state.batches[0]).toMatchObject({ id: 'b1', members: [2] });
  });

  it('--more-members-expected holds a batch open; the next call without it seals (#535 AC1)', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '1',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--more-members-expected',
      '--project',
      'test-proj',
    ]);
    let state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b1', status: 'forming' });

    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '2',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--project',
      'test-proj',
    ]);
    state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b1', status: 'ready', members: [1, 2] });
  });

  it('flags and manifest entries combine into one enqueue', async () => {
    const manifest = path.join(home, 'manifest.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({ entries: [{ issue: 9, mode: 'slot', batch: 'bz' }] })
    );
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '8',
      '--from-manifest',
      manifest,
      '--project',
      'test-proj',
    ]);
    const state = readState() as { entries: number[] };
    expect(state.entries).toHaveLength(2);
  });

  it('--json emits machine-readable output', async () => {
    await runSched(['sched', 'enqueue', '--issues', '5', '--project', 'test-proj', '--json']);
    const parsed = JSON.parse(logs.join(''));
    expect(parsed).toMatchObject({ project: 'test-proj', enqueued: 1, queue_depth: 1 });
  });

  it('rejects slot mode without a batch (state file untouched)', async () => {
    await expect(
      runSched(['sched', 'enqueue', '--issues', '7', '--mode', 'slot', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it('rejects garbage issue numbers', async () => {
    await expect(
      runSched(['sched', 'enqueue', '--issues', 'abc', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
  });

  it('rejects a dependency cycle across two enqueues', async () => {
    await runSched(['sched', 'enqueue', '--issues', '1', '--deps', '2', '--project', 'test-proj']);
    await expect(
      runSched(['sched', 'enqueue', '--issues', '2', '--deps', '1', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
  });

  it('#507: an issue carrying a hard-block label lands blocked, not queued', async () => {
    execReturns('{"labels":[{"name":"decision-pending"},{"name":"bug"}]}');
    await runSched(['sched', 'enqueue', '--issues', '9', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('0 queued, 1 blocked-by-label');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({
      issue: 9,
      status: 'blocked',
      reason: 'label:decision-pending',
    });
    expect(journalEvents()).toContainEqual(
      expect.objectContaining({
        event: 'label-blocked',
        issue: 9,
        reason: 'label:decision-pending',
      })
    );
  });

  it('#507: label matching is case-insensitive', async () => {
    execReturns('{"labels":[{"name":"Epic"}]}');
    await runSched(['sched', 'enqueue', '--issues', '13', '--project', 'test-proj']);
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 13, status: 'blocked', reason: 'label:epic' });
  });

  it('#507: an issue without a hard-block label enqueues as queued, as before', async () => {
    execReturns('{"labels":[{"name":"bug"},{"name":"priority-high"}]}');
    await runSched(['sched', 'enqueue', '--issues', '10', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('1 queued');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 10, status: 'queued', reason: null });
  });

  it('#507: a failed gh label lookup fails open — enqueues as queued with a warning, and journals it', async () => {
    execHandles(() => {
      throw Object.assign(new Error('gh: command not found'), { code: 'ENOENT' });
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((msg) => {
      errors.push(String(msg));
    });
    await runSched(['sched', 'enqueue', '--issues', '11', '--project', 'test-proj']);
    expect(errors.join('\n')).toContain('Could not read labels for issue #11');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 11, status: 'queued', reason: null });
    expect(journalEvents()).toContainEqual(
      expect.objectContaining({ event: 'label-check-failed', issue: 11 })
    );
  });

  it('#507: --json reports blocked_by_label, label_check_failed, and queued alongside queue_depth', async () => {
    execReturns('{"labels":[{"name":"epic"}]}');
    await runSched(['sched', 'enqueue', '--issues', '12', '--project', 'test-proj', '--json']);
    const parsed = JSON.parse(logs[0]);
    expect(parsed).toMatchObject({
      project: 'test-proj',
      enqueued: 1,
      queued: 0,
      blocked_by_label: [{ issue: 12, label: 'epic' }],
      label_check_failed: [],
      queue_depth: 1,
    });
  });

  it('#507: a mixed enqueue reports the correct per-issue split', async () => {
    execHandles((_file, args) =>
      args[2] === '20' ? '{"labels":[{"name":"epic"}]}' : '{"labels":[]}'
    );
    await runSched(['sched', 'enqueue', '--issues', '20,21,22', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('2 queued, 1 blocked-by-label');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries.find((e) => e.issue === 20)).toMatchObject({ status: 'blocked' });
    expect(state.entries.find((e) => e.issue === 21)).toMatchObject({ status: 'queued' });
    expect(state.entries.find((e) => e.issue === 22)).toMatchObject({ status: 'queued' });
  });

  it('#507: --repo is forwarded to the gh label lookup', async () => {
    const seenArgs: string[][] = [];
    execHandles((_file, args) => {
      seenArgs.push(args);
      return '{"labels":[]}';
    });
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '30',
      '--project',
      'test-proj',
      '--repo',
      'imboard-ai/ai-dossier',
    ]);
    expect(seenArgs).toContainEqual(expect.arrayContaining(['--repo', 'imboard-ai/ai-dossier']));
  });

  it('#507: rejects a malformed --repo before any gh call', async () => {
    await expect(
      runSched([
        'sched',
        'enqueue',
        '--issues',
        '30',
        '--project',
        'test-proj',
        '--repo',
        'not-a-slug',
      ])
    ).rejects.toThrow('process.exit(1)');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it('#507: caps the manifest-path label pre-screen at MAX_ISSUE_SELECTION (uncapped before #507)', async () => {
    const manifest = path.join(home, 'manifest.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        entries: Array.from({ length: 201 }, (_, i) => ({ issue: i + 1, mode: 'full' })),
      })
    );
    await expect(
      runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it('#565: --priority sets a full-cycle entry priority; omitted defaults to 0', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '101',
      '--priority',
      '7',
      '--project',
      'test-proj',
    ]);
    await runSched(['sched', 'enqueue', '--issues', '102', '--project', 'test-proj']);
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries.find((e) => e.issue === 101)?.priority).toBe(7);
    expect(state.entries.find((e) => e.issue === 102)?.priority).toBe(0);
  });

  it('#565: a --mode slot batch defaults to priority 10, and --priority overrides it', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '201',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--project',
      'test-proj',
    ]);
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '202',
      '--mode',
      'slot',
      '--batch',
      'b2',
      '--priority',
      '99',
      '--project',
      'test-proj',
    ]);
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches.find((b) => b.id === 'b1')?.priority).toBe(10);
    expect(state.batches.find((b) => b.id === 'b2')?.priority).toBe(99);
  });

  it('#565: --priority rejects a non-integer', async () => {
    await expect(
      runSched([
        'sched',
        'enqueue',
        '--issues',
        '101',
        '--priority',
        'high',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
  });

  it('#565: --priority is rejected with --from-manifest (would otherwise be silently discarded)', async () => {
    const manifest = path.join(home, 'manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({ entries: [{ issue: 1, mode: 'full' }] }));
    await expect(
      runSched([
        'sched',
        'enqueue',
        '--from-manifest',
        manifest,
        '--priority',
        '5',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it('#565: a second enqueue call joining an existing batch does not re-point its priority (review regression)', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '201',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--priority',
      '99',
      '--more-members-expected',
      '--project',
      'test-proj',
    ]);
    // No --priority on the second call — the CLI must NOT inject the
    // configured default (10) here, or enqueue.ts's assertBatchFactsAgree
    // rejects the call as "refusing to re-point" a priority the operator
    // never touched.
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '202',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--project',
      'test-proj',
    ]);
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches.find((b) => b.id === 'b1')).toMatchObject({
      priority: 99,
      status: 'ready',
      members: [201, 202],
    });
  });

  it('#565: --mode slot --priority sets the batch priority; the member entry keeps the default and status shows "-"', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '201',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--priority',
      '77',
      '--project',
      'test-proj',
    ]);
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 201, priority: 0 });

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const queueSection = logs.join('\n').split('== Batches ==')[0];
    expect(queueSection).toMatch(/#201\s+slot\s+b1\s+-/);
  });
});

describe('ai-dossier sched status (#776: health warnings)', () => {
  it('renders a long pause and a stale engine lease with remedies, and exposes warnings[] in --json', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '101',
      '--mode',
      'full',
      '--project',
      'test-proj',
    ]);
    await runSched(['sched', 'pause', '--project', 'test-proj']);
    const state = readState() as Record<string, unknown>;
    expect(typeof state.paused_at).toBe('string');
    // Backdate the pause three days — the incident's shape.
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        paused_at: new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
      })
    );
    // A lease whose holder pid is not running.
    const leaseDir = path.join(home, '.dossier', 'sched', 'test-proj', '.sched-engine-lease');
    fs.mkdirSync(leaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(leaseDir, 'holder.json'),
      JSON.stringify({ pid: 2 ** 22 + 12345, pid_start: null, id: 'dead-engine' })
    );

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toMatch(/⚠ scheduler has been paused for 3d .*→ .*sched resume/);
    expect(text).toMatch(/⚠ engine lease is stale .*→ start an engine with `sched start`/);

    logs.length = 0;
    await runSched(['sched', 'status', '--json', '--project', 'test-proj']);
    const report = JSON.parse(logs.join('\n')) as { warnings: Array<{ kind: string }> };
    expect(report.warnings.map((w) => w.kind)).toEqual(['long-pause', 'stale-engine-lease']);
  });
});

describe('ai-dossier sched start (#537: engine-stale detection)', () => {
  it('a contending --once exits successfully without output, while an interactive start names the holder pid', async () => {
    const leaseDir = path.join(home, '.dossier', 'sched', 'test-proj', '.sched-engine-lease');
    fs.mkdirSync(leaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(leaseDir, 'holder.json'),
      JSON.stringify({ pid: process.pid, pid_start: null, id: 'other-engine' })
    );

    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);
    expect(logs).toEqual([]);

    await runSched(['sched', 'start', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain(`already running (pid ${process.pid})`);

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain(`Engine lease: pid ${process.pid} (live)`);
  });

  it('#779: a failed --once tick releases the engine lease before the process exits', async () => {
    const leaseDir = path.join(home, '.dossier', 'sched', 'test-proj', '.sched-engine-lease');
    // The lease is taken before the tick runs, so a throw from the tick's first
    // state read is a genuine failed tick (not a pre-lease failure).
    const realLoad = SchedStore.prototype.load;
    let failed = false;
    vi.spyOn(SchedStore.prototype, 'load').mockImplementation(function (this: SchedStore) {
      if (!fs.existsSync(leaseDir) || failed) return realLoad.call(this);
      failed = true;
      throw new CorruptStateError(statePath(), new Error('boom'));
    });
    // process.exit(1) skips `finally` in production; the shared test setup's
    // throwing exit hides that by unwinding. Emit the real 'exit' event first
    // (what node does) and observe the lease right then.
    const testExit = process.exit;
    let leasePresentAtExit: boolean | null = null;
    process.exit = ((code?: number) => {
      process.emit('exit', code ?? 0);
      leasePresentAtExit ??= fs.existsSync(leaseDir);
      return testExit(code);
    }) as typeof process.exit;
    try {
      await expect(
        runSched(['sched', 'start', '--once', '--project', 'test-proj'])
      ).rejects.toThrow('process.exit(1)');
    } finally {
      process.exit = testExit;
    }
    expect(leasePresentAtExit).toBe(false);
    expect(fs.existsSync(leaseDir)).toBe(false);
  });

  it('does not materialize the journal on an idle tick (#1288)', async () => {
    const fullRead = vi.spyOn(scheduler.Journal.prototype, 'read');
    try {
      await runSched(['sched', 'start', '--project', 'test-proj', '--once', '--auto-upgrade']);
      expect(fullRead).not.toHaveBeenCalled();
    } finally {
      fullRead.mockRestore();
    }
  });

  it('runs a tick cleanly and journals nothing when the engine is not stale', async () => {
    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);
    expect(journalEvents().some((e) => e.event === 'engine-stale')).toBe(false);
  });

  it('journals engine-stale once when the installed engine is behind npm latest', async () => {
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });

    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);

    const staleEvents = journalEvents().filter((e) => e.event === 'engine-stale');
    expect(staleEvents).toHaveLength(1);
    expect(staleEvents[0]).toMatchObject({ installed_version: '0.12.1', latest_version: '0.13.0' });
  });

  it('does not journal a second engine-stale event for the same (installed, latest) pair', async () => {
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });

    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);
    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);
    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);

    const staleEvents = journalEvents().filter((e) => e.event === 'engine-stale');
    expect(staleEvents).toHaveLength(1);
  });

  it('journals a new engine-stale event once npm latest advances again', async () => {
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });
    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);

    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.14.0',
      stale: true,
    });
    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);

    const staleEvents = journalEvents().filter((e) => e.event === 'engine-stale');
    expect(staleEvents).toHaveLength(2);
    expect(staleEvents[1]).toMatchObject({ latest_version: '0.14.0' });
  });

  it('--once installs the new CLI after the tick and re-execs with the same argv', async () => {
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });
    vi.mocked(execFileSync).mockClear();
    const execve = stubProcessExecve();
    const previousArgv = process.argv;
    process.argv = [
      process.execPath,
      '/tmp/global/ai-dossier',
      'sched',
      'start',
      '--once',
      '--auto-upgrade',
      '--project',
      'test-proj',
    ];
    try {
      await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
    } finally {
      process.argv = previousArgv;
      execve.restore();
    }

    const upgradeCalls = vi
      .mocked(execFileSync)
      .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i');
    expect(upgradeCalls).toHaveLength(1);
    expect(upgradeCalls[0][1]).toEqual(['i', '-g', '@ai-dossier/cli@latest']);
    expect(execve.calls).toEqual([
      {
        file: process.execPath,
        args: [
          process.execPath,
          '/tmp/global/ai-dossier',
          'sched',
          'start',
          '--once',
          '--auto-upgrade',
          '--project',
          'test-proj',
        ],
        env: process.env,
      },
    ]);
    expect(
      fs.existsSync(path.join(home, '.dossier', 'sched', 'test-proj', '.sched-engine-lease'))
    ).toBe(false);
  });

  it('does not re-exec when npm installed into a different prefix, and does not retry that pair', async () => {
    vi.mocked(checkCliStaleness).mockResolvedValue({
      installed: '0.93.3',
      latest: '0.93.4',
      stale: true,
    });
    // npm "succeeded", but the bin the engine re-execs still holds 0.93.3.
    vi.mocked(readReexecTargetVersions).mockReturnValue({
      cli: '0.93.3',
      sched: '0.70.1',
      packageDir: '/old-prefix/lib/node_modules/@ai-dossier/cli',
    });
    const execve = stubProcessExecve();
    try {
      vi.mocked(execFileSync).mockClear();
      await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
      await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
    } finally {
      execve.restore();
    }

    expect(execve.calls).toHaveLength(0);
    const installs = vi
      .mocked(execFileSync)
      .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i');
    expect(installs).toHaveLength(1);
    const ineffective = journalEvents().filter(
      (event) => event.event === 'engine-auto-upgrade-ineffective'
    );
    expect(ineffective).toHaveLength(1);
    expect(ineffective[0]).toMatchObject({ installed_version: '0.93.3', latest_version: '0.93.4' });
    expect(String(ineffective[0].detail)).toContain('/old-prefix/lib/node_modules/@ai-dossier/cli');
  });

  it('retries after an ineffective upgrade once a newer release appears', async () => {
    vi.mocked(checkCliStaleness).mockResolvedValue({
      installed: '0.93.3',
      latest: '0.93.4',
      stale: true,
    });
    vi.mocked(readReexecTargetVersions).mockReturnValue({
      cli: '0.93.3',
      sched: '0.70.1',
      packageDir: '/old-prefix/lib/node_modules/@ai-dossier/cli',
    });
    const execve = stubProcessExecve();
    try {
      await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
      vi.mocked(checkCliStaleness).mockResolvedValue({
        installed: '0.93.3',
        latest: '0.93.5',
        stale: true,
      });
      vi.mocked(readReexecTargetVersions).mockReturnValue({
        cli: '0.93.5',
        sched: '0.70.2',
        packageDir: '/old-prefix/lib/node_modules/@ai-dossier/cli',
      });
      vi.mocked(execFileSync).mockClear();
      await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
    } finally {
      execve.restore();
    }

    const installs = vi
      .mocked(execFileSync)
      .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i');
    expect(installs).toHaveLength(1);
    expect(execve.calls).toHaveLength(1);
  });

  it('re-execs when only the scheduler was stale and the target now has the newer sched', async () => {
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.70.1',
      latest: '0.70.2',
      stale: true,
    });
    vi.mocked(readReexecTargetVersions).mockReturnValue({
      cli: '0.89.6',
      sched: '0.70.2',
      packageDir: '/prefix/lib/node_modules/@ai-dossier/cli',
    });
    const execve = stubProcessExecve();
    try {
      await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
    } finally {
      execve.restore();
    }
    expect(execve.calls).toHaveLength(1);
    expect(journalEvents().some((e) => e.event === 'engine-auto-upgrade-ineffective')).toBe(false);
  });

  it('without --auto-upgrade, stale never triggers an upgrade', async () => {
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });
    vi.mocked(execFileSync).mockClear();

    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);

    const upgradeCalls = vi
      .mocked(execFileSync)
      .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i');
    expect(upgradeCalls).toHaveLength(0);
  });

  it('auto-upgrades when the CLI is stale even if the scheduler package is current', async () => {
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.68.3',
      latest: '0.68.3',
      stale: false,
    });
    vi.mocked(checkCliStaleness).mockResolvedValue({
      installed: '0.89.5',
      latest: '0.89.6',
      stale: true,
    });
    vi.mocked(execFileSync).mockClear();
    const execve = stubProcessExecve();
    try {
      await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
    } finally {
      execve.restore();
    }

    const upgradeCalls = vi
      .mocked(execFileSync)
      .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i');
    expect(upgradeCalls).toHaveLength(1);
    expect(journalEvents().some((event) => event.event === 'engine-cli-stale')).toBe(true);
    expect(execve.calls).toHaveLength(1);
  });

  it('the continuous service loop upgrades at a tick boundary with no live pid', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    const state = readState() as Record<string, unknown>;
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        slots: [
          {
            id: 1,
            status: 'running',
            unit: 'issue:101',
            pid: null,
            phase: null,
            last_progress_at: null,
            recoveries: 0,
            updated_at: new Date().toISOString(),
          },
        ],
      })
    );
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });
    // #829: once `@ai-dossier/sched` is mockable, `sched start`'s tick
    // reconciles ground truth for every live unit — `ai-dossier runstate
    // last --issue 101` and `gh issue view 101 --json state` — before this
    // function's own re-read of `state.slots`. The file-scoped default
    // (`execReturns('{"labels":[]}')`, set in `beforeEach`) answers those
    // calls with valid-but-wrong JSON instead of a failure, which reads as
    // definitive ("no milestone, not closed") rather than unreachable — the
    // tick then reconciles the fabricated `pid: null` "running" slot as a
    // phantom and clears it, so by the time the busy-check below runs the
    // slot is already idle and the upgrade fires. Before #829 this couldn't
    // happen: those calls were unmocked native `execFileSync`, and in this
    // sandbox `gh`/`ai-dossier` against a nonexistent local `test-proj`
    // git remote fail outright — ground truth came back genuinely
    // unreachable, which the engine treats conservatively (never resolves
    // the unit, never touches the slot). Reproduce that same "unreachable"
    // signal here so the scenario this test is actually about — an
    // in-flight unit blocking auto-upgrade — is what's under test, not an
    // accident of which calls used to escape the mock.
    execHandles((file, args) => {
      if (file === 'gh' && args[0] === 'issue' && args[1] === 'view') {
        throw new Error('gh not available in test sandbox');
      }
      if (file === 'ai-dossier' && args[0] === 'runstate') {
        throw new Error('ai-dossier not available in test sandbox');
      }
      return '{"labels":[]}';
    });
    vi.mocked(execFileSync).mockClear();
    const execve = stubProcessExecve();
    try {
      await runSched(['sched', 'start', '--auto-upgrade', '--project', 'test-proj']);
    } finally {
      execve.restore();
    }

    const upgradeCalls = vi
      .mocked(execFileSync)
      .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i');
    expect(upgradeCalls).toHaveLength(1);
    expect(execve.calls).toHaveLength(1);
    // The live agent remains recorded; the restarted engine will reconcile its pid.
    expect(journalEvents().some((e) => e.event === 'engine-stale')).toBe(true);
    const finalState = readState() as { slots: Array<Record<string, unknown>> };
    expect(finalState.slots[0]).toMatchObject({ status: 'running', unit: 'issue:101' });
  });

  it.each([
    true,
    false,
  ])('#1244 defers upgrade with a live agent (once=%s), then upgrades after drain', async (once) => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    const store = new SchedStore(path.dirname(statePath()));
    store.withLock((state) => {
      const assigned = assignToIdleSlot(state, 'issue:101', null, new Date());
      const running = transitionSlot(assigned.state, assigned.slotId, 'running', { pid: 41244 });
      return { state: { ...running, paused: true }, result: undefined };
    });
    const kill = process.kill;
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) =>
      pid === 41244 ? true : kill(pid, signal)
    );
    execHandles((file, args) => {
      if (
        (file === 'gh' && args[0] === 'issue') ||
        (file === 'ai-dossier' && args[0] === 'runstate')
      )
        throw new Error('unreachable');
      return '{"labels":[]}';
    });
    const stale = { installed: '0.12.1', latest: '0.13.0', stale: true };
    vi.mocked(checkEngineStaleness)
      .mockImplementationOnce(async () => {
        // The guard already observed the live pid for this tick. Drain before
        // the next tick; no install may happen during this first check.
        store.withLock((s) => ({
          state: { ...s, slots: s.slots.map((slot) => ({ ...slot, pid: null })) },
          result: undefined,
        }));
        return stale;
      })
      .mockResolvedValue(stale);
    vi.mocked(execFileSync).mockClear();
    const execve = stubProcessExecve();
    try {
      await runSched([
        'sched',
        'start',
        ...(once ? ['--once'] : ['--interval', '1']),
        '--auto-upgrade',
        '--project',
        'test-proj',
      ]);
      const installs = () =>
        vi
          .mocked(execFileSync)
          .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i');
      expect(installs()).toHaveLength(once ? 0 : 1);
      expect(execve.calls).toHaveLength(once ? 0 : 1);
      expect(
        journalEvents().filter((event) => event.event === 'engine-auto-upgrade-deferred')
      ).toHaveLength(1);
      if (once) {
        await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
        expect(installs()).toHaveLength(1);
        expect(execve.calls).toHaveLength(1);
      }
      expect(
        journalEvents().filter((event) => event.event === 'engine-auto-upgrade-drained')
      ).toHaveLength(1);
    } finally {
      execve.restore();
    }
  });

  it.each([
    true,
    false,
  ])('#1244 a live-to-zombie boundary cannot authorize install or execve (once=%s)', async (once) => {
    await runSched(['sched', 'pause', '--project', 'test-proj']);
    let scans = 0;
    vi.spyOn(scheduler, 'procChildren').mockImplementation(() => [
      { pid: 41245, state: scans++ === 0 ? 'S' : 'Z' },
    ]);
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });
    const previousExitCode = process.exitCode;
    const execve = stubProcessExecve();
    vi.mocked(execFileSync).mockClear();
    try {
      await runSched([
        'sched',
        'start',
        ...(once ? ['--once'] : ['--interval', '1']),
        '--auto-upgrade',
        '--project',
        'test-proj',
      ]);
      if (once)
        await runSched(['sched', 'start', '--once', '--auto-upgrade', '--project', 'test-proj']);
      expect(scans).toBe(2);
      expect(process.exitCode).toBe(75);
      expect(execve.calls).toEqual([]);
      expect(
        vi
          .mocked(execFileSync)
          .mock.calls.filter(([file, args]) => file === 'npm' && (args as string[])[0] === 'i')
      ).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
      execve.restore();
    }
  });

  it('#1244 guards parallel member/tail/report slots and released-but-unreaped children', () => {
    const state = {
      slots: [
        { pid: 11, pid_start: 1, unit: 'batch:b:member:1' },
        { pid: 12, pid_start: 2, unit: 'batch:b:member:2' },
        { pid: 13, pid_start: 3, unit: 'batch:b' },
        { pid: 14, pid_start: 4, unit: 'report:1' },
      ],
    };
    const isAlive = vi.fn((pid: number, start?: number) => pid === 14 && start === 4);
    const deps = {
      store: { load: () => state },
      spawnDeps: { isAlive, hasUnreapedChildren: () => false },
    } as unknown as Parameters<typeof upgradeHasAgents>[0];
    expect(upgradeHasAgents(deps)).toBe(true);
    expect(isAlive.mock.calls).toEqual([
      [11, 1],
      [12, 2],
      [13, 3],
      [14, 4],
    ]);
    state.slots = [];
    expect(upgradeHasAgents(deps)).toBe(false);
    deps.spawnDeps.hasUnreapedChildren = () => true;
    expect(upgradeHasAgents(deps)).toBe(true);
  });
});

describe('ai-dossier sched status', () => {
  it('#1244 resume --batch refuses a live identity, then preserves the batch on agent exit', async () => {
    const store = new SchedStore(path.dirname(statePath()));
    store.withLock((state) => {
      const blocked = withBlockedBatch(state, {
        batchId: 'b1244',
        member: 12441,
        anchor: 12440,
        branch: 'batch/b1244',
        at: new Date(),
      });
      const assigned = assignToIdleSlot(
        patchBatch(blocked, 'b1244', { blocked_reason: 'agent-unkillable' }),
        'batch:b1244',
        null,
        new Date()
      );
      return {
        state: transitionSlot(assigned.state, assigned.slotId, 'running', { pid: 41244 }),
        result: undefined,
      };
    });
    const blocked = store.load();
    const kill = process.kill;
    const spy = vi
      .spyOn(process, 'kill')
      .mockImplementation((pid, signal) => (pid === 41244 ? true : kill(pid, signal)));
    await expect(
      runSched(['sched', 'resume', '--batch', 'b1244', '--project', 'test-proj', '--json'])
    ).rejects.toThrow('process.exit(1)');
    expect(store.load()).toEqual(blocked);
    spy.mockImplementation((pid, signal) => {
      if (pid === 41244) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return kill(pid, signal);
    });
    logs.length = 0;
    await runSched(['sched', 'resume', '--batch', 'b1244', '--project', 'test-proj', '--json']);
    expect(JSON.parse(logs.join(''))).toEqual({
      batch: 'b1244',
      outcome: 'resumed',
      from: 'agent-unkillable',
    });
    expect(store.load().entries).toEqual(blocked.entries);
    expect(store.load().slots).toEqual(blocked.slots);
    expect(store.load().batches[0]).toMatchObject({
      status: 'executing',
      blocked_reason: null,
      branch: 'batch/b1244',
    });
    expect(journalEvents().filter((e) => e.event === 'batch-resumed')).toHaveLength(1);
  });

  it('renders queue, slots, batches, blocked, and runnable units after enqueue', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101,102', '--project', 'test-proj']);
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('Scheduler [test-proj]');
    expect(text).toContain('Runnable units: issue:101, issue:102');
    expect(text).toContain('== Queue ==');
    expect(text).toContain('#101');
    expect(text).toContain('== Blocked ==');
    expect(text).toContain('(none)');
  });

  it('#790: --anchors on an unresolvable project repo skips BOTH the ledger and orphan sweeps with one note, never crashes', async () => {
    // #829: `@ai-dossier/sched`'s own `execFileSync` calls ARE reachable
    // through this file's `vi.mock('node:child_process')` now (the CLI
    // resolves `@ai-dossier/sched` to its TS source under test, per
    // `cli/vitest.config.ts`'s `resolve.alias`) — but this test doesn't
    // exercise that path specifically: it relies only on the file-scoped
    // default mock response (`execReturns('{"labels":[]}')`, set in
    // `beforeEach`), which has no `owner`/`name` fields, so `gh repo view`
    // resolves to no usable repo regardless of which "test-proj" project
    // slug is asked for — `anchorSweepFor` returns `undefined` for both
    // sweeps exactly as it did before the mocking gap closed. The pure
    // orphan-sweep logic (`sweepOrphanAnchors`, `classifyOrphanAnchor`) is
    // covered directly in `packages/sched/src/__tests__/anchor-close.test.ts`;
    // the end-to-end "repo resolves and the anchor read actually runs" case
    // is covered below by the #829 abandon tests.
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    logs.length = 0;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await runSched(['sched', 'status', '--project', 'test-proj', '--anchors']);

    const text = logs.join('\n');
    expect(text).not.toContain('== Open batch anchors ==');
    expect(text).not.toContain('== Orphaned batch anchors');
    const stderrLines = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(stderrLines).toContain('sched status: anchor check skipped');
    stderrSpy.mockRestore();
  });

  it('#544: a label-blocked entry reports when the engine last re-read labels', async () => {
    execReturns('{"labels":[{"name":"decision-pending"}]}');
    await runSched(['sched', 'enqueue', '--issues', '9', '--project', 'test-proj']);
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    // The section delimiter stays a fixed marker; the timestamp is its own line.
    expect(text).toContain('== Blocked ==');
    expect(text).toContain('(labels never checked)');
    expect(text).toContain('#9 [blocked] — label:decision-pending');
  });

  it('#544: a non-label block does not claim anything about labels', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '101',
      '--deps',
      '100',
      '--project',
      'test-proj',
    ]);
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('== Blocked ==');
    expect(text).not.toContain('labels never checked');
    expect(text).not.toContain('labels last checked');
  });

  it('#1308: names the exit of a suite-unreadable batch with nothing landed', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '101,102',
      '--mode',
      'slot',
      '--batch',
      'b-suite-unreadable',
      '--project',
      'test-proj',
    ]);
    const state = readState() as { batches: Array<Record<string, unknown>> };
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        batches: state.batches.map((batch) =>
          batch.id === 'b-suite-unreadable'
            ? { ...batch, status: 'blocked', blocked_reason: 'suite-unreadable' }
            : batch
        ),
      })
    );

    await runSched(['sched', 'status', '--project', 'test-proj']);

    const text = logs.join('\n');
    expect(text).toContain('suite-unreadable; nothing is landed');
    expect(text).toContain('sched abandon --batch b-suite-unreadable');
  });

  it('names deps that are not in the queue as blocked, not runnable', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '101',
      '--deps',
      '100',
      '--project',
      'test-proj',
    ]);
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('Runnable units: none');
    expect(text).toContain('#100 is not in the queue');
  });

  it('--json exposes the report', async () => {
    await runSched(['sched', 'enqueue', '--issues', '1', '--project', 'test-proj']);
    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj', '--json']);
    const parsed = JSON.parse(logs.join(''));
    expect(parsed).toMatchObject({
      project: 'test-proj',
      paused: false,
      max_slots: 3,
      runnable: 1,
      runnable_units: ['issue:1'],
    });
    expect(parsed.queue).toHaveLength(1);
  });

  it('#635: surfaces the latest tick failure in text and JSON status', async () => {
    await runSched(['sched', 'enqueue', '--issues', '1', '--project', 'test-proj']);
    const state = readState() as Record<string, unknown>;
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        last_tick_failure: {
          at: '2026-09-12T00:00:00.000Z',
          detail: 'Error: batch reconcile failed',
        },
      })
    );

    await runSched(['sched', 'status', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('Last tick failed at 2026-09-12T00:00:00.000Z');

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj', '--json']);
    expect(JSON.parse(logs.join('')).last_tick_failure).toMatchObject({
      detail: 'Error: batch reconcile failed',
    });
  });

  it('#505: renders a dispatch-health warning when suspect dispatches are recorded', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    const state = readState() as Record<string, unknown>;
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        consecutive_suspect_dispatches: 1,
        last_suspect_dispatch_unit: 'issue:101',
      })
    );

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('Dispatch health: 1 consecutive suspect-dispatch exit(s)');
    expect(text).toContain('issue:101');
    expect(text).toContain('informational, below the auto-pause threshold');
  });

  it('#629: renders a separate dispatch-health warning for confirmed dispatch failures, naming the provider reset time', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    const state = readState() as Record<string, unknown>;
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        paused: true,
        consecutive_dispatch_api_errors: 2,
        dispatch_pause_reset_at: '2026-09-06T20:40:00Z',
      })
    );

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('2 consecutive confirmed dispatch failure(s)');
    expect(text).toContain('provider reset at 2026-09-06T20:40:00Z');
    expect(text).toContain('likely why the scheduler is paused');
    // A #629 pause reports consecutive_suspect: 0 — no suspect-dispatch line.
    expect(text).not.toContain('suspect-dispatch exit(s)');
  });

  it('#505: the dispatch-health warning names the pause as the likely cause once paused', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    const state = readState() as Record<string, unknown>;
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        paused: true,
        consecutive_suspect_dispatches: 2,
        last_suspect_dispatch_unit: 'issue:102',
      })
    );

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('likely why the scheduler is paused');
  });

  it('#505: sched resume clears the dispatch-health streak', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    const state = readState() as Record<string, unknown>;
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        paused: true,
        consecutive_suspect_dispatches: 2,
        last_suspect_dispatch_unit: 'issue:102',
      })
    );

    await runSched(['sched', 'resume', '--project', 'test-proj']);

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).not.toContain('Dispatch health:');
    const resumed = readState() as Record<string, unknown>;
    expect(resumed.consecutive_suspect_dispatches).toBe(0);
    expect(resumed.last_suspect_dispatch_unit).toBeNull();
  });

  it('renders a corrupt state file as a clean error, not a stack trace', async () => {
    await runSched(['sched', 'enqueue', '--issues', '1', '--project', 'test-proj']);
    fs.writeFileSync(statePath(), '{ not json');
    await expect(runSched(['sched', 'status', '--project', 'test-proj'])).rejects.toThrow(
      'process.exit(1)'
    );
  });

  it('#537: renders an engine-stale warning naming both versions and the upgrade command', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    vi.mocked(checkEngineStaleness).mockResolvedValue({
      installed: '0.12.1',
      latest: '0.13.0',
      stale: true,
    });

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('Engine stale');
    expect(text).toContain('0.12.1');
    expect(text).toContain('0.13.0');
    expect(text).toContain('npm i -g @ai-dossier/cli@latest');
  });

  it('#537: no engine-stale warning when the installed engine is current', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    // beforeEach's default mock already reports stale: false.

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    expect(logs.join('\n')).not.toContain('Engine stale');
  });
});

describe('#771: per-member review level (sched enqueue / status)', () => {
  function writeManifest(entries: unknown[]): string {
    const manifest = path.join(home, 'manifest-771.json');
    fs.writeFileSync(manifest, JSON.stringify({ project: 'test-proj', entries }));
    return manifest;
  }

  it('enqueues review=full slot members and status shows review + the strong floor per member', async () => {
    const manifest = writeManifest([
      { issue: 1, mode: 'slot', batch: 'b1', tier: 'mid', review: 'full' },
      { issue: 2, mode: 'slot', batch: 'b1', tier: 'mid' },
    ]);
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries.map((e) => e.review)).toEqual(['full', 'light']);

    logs = [];
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const queue = logs.join('\n').split('== Slots ==')[0];
    const row = (issue: number) => queue.split('\n').find((l) => l.includes(`#${issue} `)) ?? '';
    expect(queue).toContain('review');
    expect(row(1)).toContain('mid→strong');
    expect(row(1)).toMatch(/\bfull\b/);
    expect(row(2)).toMatch(/\blight\b/);
    expect(row(2)).not.toContain('→');
  });

  it('rejects a third review=full member in one batch (state untouched)', async () => {
    const manifest = writeManifest([
      { issue: 1, mode: 'slot', batch: 'b1', review: 'full' },
      { issue: 2, mode: 'slot', batch: 'b1', review: 'full' },
      { issue: 3, mode: 'slot', batch: 'b1', review: 'full' },
    ]);
    await expect(
      runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it("honors config's max_full_review_members override", async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ schema_version: '1.4.0', max_slots: 3, max_full_review_members: 3 })
    );
    const manifest = writeManifest([
      { issue: 1, mode: 'slot', batch: 'b1', review: 'full' },
      { issue: 2, mode: 'slot', batch: 'b1', review: 'full' },
      { issue: 3, mode: 'slot', batch: 'b1', review: 'full' },
    ]);
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries.filter((e) => e.review === 'full')).toHaveLength(3);
  });

  it('--review full applies to --issues slot members; an invalid level is rejected', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '5',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--review',
      'full',
      '--project',
      'test-proj',
    ]);
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 5, review: 'full' });
    await expect(
      runSched([
        'sched',
        'enqueue',
        '--issues',
        '6',
        '--mode',
        'slot',
        '--batch',
        'b2',
        '--review',
        'deep',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
  });
});

describe('#777: sched enqueue refuses a batch whose only full gate is timeout-prone', () => {
  let repoDir: string;
  const writeCapManifest = (body: string): void => {
    fs.mkdirSync(path.join(repoDir, '.dossier', 'automation'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.dossier', 'automation', 'manifest.yaml'), body);
  };
  const enqueueBatch = (extra: string[] = []) =>
    runSched([
      'sched',
      'enqueue',
      '--issues',
      '1,2',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--skip-plan-check',
      '--project',
      'test-proj',
      ...extra,
    ]);

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-777-repo-'));
    vi.spyOn(process, 'cwd').mockReturnValue(repoDir);
  });
  afterEach(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const TIMEOUT_PRONE_FULL =
    'version: 1\ncapabilities:\n  test.full:\n    command: make test\n    timeout_prone: true\n';

  it('refuses to form the batch, says why, and leaves no state behind', async () => {
    writeCapManifest(TIMEOUT_PRONE_FULL);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((msg) => {
      errors.push(String(msg));
    });
    await expect(enqueueBatch()).rejects.toThrow('process.exit(1)');
    expect(errors.join('\n')).toContain('Cannot form batch b1');
    expect(errors.join('\n')).toContain('timeout_prone');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it('forms the batch when an active gate.batch is declared', async () => {
    writeCapManifest(`${TIMEOUT_PRONE_FULL}  gate.batch:\n    command: scripts/ci-parity.sh\n`);
    await enqueueBatch();
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b1', members: [1, 2] });
  });

  it('forms the batch when test.full is not marked timeout-prone', async () => {
    writeCapManifest('version: 1\ncapabilities:\n  test.full:\n    command: make test\n');
    await enqueueBatch();
    expect((readState() as { batches: unknown[] }).batches).toHaveLength(1);
  });

  it('does not screen full-mode entries', async () => {
    writeCapManifest(TIMEOUT_PRONE_FULL);
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '5',
      '--mode',
      'full',
      '--project',
      'test-proj',
    ]);
    expect((readState() as { entries: unknown[] }).entries).toHaveLength(1);
  });
});

describe('#645: sched enqueue warns when the member gate capabilities are undeclared', () => {
  let repoDir: string;
  let errors: string[];
  const enqueueBatch = (extra: string[] = []) =>
    runSched([
      'sched',
      'enqueue',
      '--issues',
      '1,2',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--skip-plan-check',
      '--project',
      'test-proj',
      ...extra,
    ]);

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-645-repo-'));
    vi.spyOn(process, 'cwd').mockReturnValue(repoDir);
    errors = [];
    vi.spyOn(console, 'error').mockImplementation((msg) => {
      errors.push(String(msg));
    });
  });
  afterEach(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  it('warns (naming the ids and cap init) on a manifest-less repo, but still enqueues without dispatching', async () => {
    await enqueueBatch();
    const out = errors.join('\n');
    expect(out).toContain('typecheck.run, test.focused');
    expect(out).toContain('ai-dossier cap init');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b1', members: [1, 2] });
    // enqueue only records state: no agent process was launched.
    expect(vi.mocked(execFileSync).mock.calls.some(([cmd]) => String(cmd).includes('claude'))).toBe(
      false
    );
  });

  it('--skip-gate-check silences the warning', async () => {
    await enqueueBatch(['--skip-gate-check']);
    expect(errors.join('\n')).not.toContain('gate capabilities undeclared');
  });

  it('DOSSIER_SKIP_GATE_CHECK=1 silences the warning', async () => {
    vi.stubEnv('DOSSIER_SKIP_GATE_CHECK', '1');
    await enqueueBatch();
    expect(errors.join('\n')).not.toContain('gate capabilities undeclared');
  });

  it('#895: `gates: none-declared-on-purpose` in the manifest silences the warning durably', async () => {
    fs.mkdirSync(path.join(repoDir, '.dossier', 'automation'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.dossier', 'automation', 'manifest.yaml'),
      'version: 1\ngates: none-declared-on-purpose\ncapabilities: {}\n'
    );
    await enqueueBatch();
    expect(errors.join('\n')).not.toContain('gate capabilities undeclared');
    expect((readState() as { batches: unknown[] }).batches).toHaveLength(1);
  });

  describe('#895: --repo enqueues', () => {
    let targetDir: string;
    beforeEach(() => {
      targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-895-target-'));
    });
    afterEach(() => fs.rmSync(targetDir, { recursive: true, force: true }));
    const writeTargetManifest = (yaml: string) => {
      fs.mkdirSync(path.join(targetDir, '.dossier', 'automation'), { recursive: true });
      fs.writeFileSync(path.join(targetDir, '.dossier', 'automation', 'manifest.yaml'), yaml);
    };
    it("warns from the TARGET repo's manifest (found via findDossierRoot), not the cwd's", async () => {
      // The cwd's manifest declares both gates; the target's does not.
      fs.mkdirSync(path.join(repoDir, '.dossier', 'automation'), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, '.dossier', 'automation', 'manifest.yaml'),
        'version: 1\ncapabilities:\n  typecheck.run:\n    command: tsc\n  test.focused:\n    command: vitest\n'
      );
      writeTargetManifest('version: 1\ncapabilities:\n  build:\n    command: make\n');
      const nested = path.join(targetDir, 'main');
      fs.mkdirSync(nested);
      await enqueueBatch(['--repo', 'acme/widgets', '--repo-dir', nested]);
      expect(errors.join('\n')).toContain('typecheck.run, test.focused');
    });

    it('the manifest opt-out silences a --repo enqueue too', async () => {
      writeTargetManifest('version: 1\ngates: none-declared-on-purpose\ncapabilities: {}\n');
      await enqueueBatch(['--repo', 'acme/widgets', '--repo-dir', targetDir]);
      expect(errors.join('\n')).not.toContain('gate capabilities undeclared');
    });

    it('says the check was skipped when no checkout of the repo can be verified (never reads the cwd for another repo)', async () => {
      await enqueueBatch(['--repo', 'acme/widgets']);
      const out = errors.join('\n');
      expect(out).toContain('gate check skipped');
      expect(out).toContain('--repo-dir');
      expect(out).not.toContain('gate capabilities undeclared');
    });
  });

  it('stays silent once both ids are declared', async () => {
    fs.mkdirSync(path.join(repoDir, '.dossier', 'automation'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.dossier', 'automation', 'manifest.yaml'),
      'version: 1\ncapabilities:\n  typecheck.run:\n    command: tsc\n  test.focused:\n    command: vitest\n'
    );
    await enqueueBatch();
    expect(errors.join('\n')).not.toContain('gate capabilities undeclared');
  });
});

describe('ai-dossier sched pause/resume/abandon', () => {
  it('pauses and resumes, persisting the flag', async () => {
    await runSched(['sched', 'pause', '--project', 'test-proj']);
    expect((readState() as { paused: boolean }).paused).toBe(true);
    await runSched(['sched', 'status', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('PAUSED');

    await runSched(['sched', 'resume', '--project', 'test-proj']);
    expect((readState() as { paused: boolean }).paused).toBe(false);
    expect(logs.join('\n')).toContain('resumed');
  });

  it('pause --json reports project and state', async () => {
    await runSched(['sched', 'pause', '--project', 'test-proj', '--json']);
    expect(JSON.parse(logs.join(''))).toEqual({ project: 'test-proj', paused: true });
  });

  it('describes pause as preventing recovery takeovers', async () => {
    const program = createTestProgram();
    registerSchedCommand(program);
    const sched = program.commands.find((command) => command.name() === 'sched');
    const pause = sched?.commands.find((command) => command.name() === 'pause');
    expect(pause?.description()).toContain('including recovery takeovers');
  });

  it('stops an issue with a terminal non-failed outcome', async () => {
    await runSched(['sched', 'enqueue', '--issues', '42', '--project', 'test-proj']);
    logs.length = 0;
    await runSched(['sched', 'stop', '--issue', '42', '--project', 'test-proj', '--json']);

    expect(JSON.parse(logs.join(''))).toEqual({
      stopped: 'issue:42',
      terminated: false,
      released_slots: [],
    });
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 42, status: 'stopped', reason: 'stopped' });
    expect(journalEvents()).toContainEqual(
      expect.objectContaining({ event: 'stopped', unit: 'issue:42' })
    );

    logs.length = 0;
    await runSched(['sched', 'status', '--project', 'test-proj']);
    expect(logs.join('')).toContain('== Stopped ==\n#42 — stopped');
  });

  it('stops a batch and all unfinished members together', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '42,43',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--skip-plan-check',
      '--project',
      'test-proj',
    ]);
    logs.length = 0;
    await runSched(['sched', 'stop', '--batch', 'b1', '--project', 'test-proj', '--json']);

    expect(JSON.parse(logs.join(''))).toEqual({
      stopped: 'batch:b1',
      terminated: false,
      released_slots: [],
      stopped_members: [42, 43],
    });
    const state = readState() as {
      entries: Array<Record<string, unknown>>;
      batches: Array<Record<string, unknown>>;
    };
    expect(state.batches[0].status).toBe('stopped');
    expect(state.entries.map((entry) => entry.status)).toEqual(['stopped', 'stopped']);
  });

  it('abandons an issue, recording the reason', async () => {
    await runSched(['sched', 'enqueue', '--issues', '42', '--project', 'test-proj']);
    await runSched([
      'sched',
      'abandon',
      '--issue',
      '42',
      '--reason',
      'operator test',
      '--project',
      'test-proj',
    ]);
    expect(logs.join('\n')).toContain('Abandoned issue #42');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({
      issue: 42,
      status: 'failed',
      reason: 'operator test',
    });
  });

  it('dissolves a batch and requeues members as full-cycle', async () => {
    const manifest = path.join(home, 'm.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        entries: [
          { issue: 1, mode: 'slot', batch: 'bx' },
          { issue: 2, mode: 'slot', batch: 'bx' },
        ],
      })
    );
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    await runSched(['sched', 'abandon', '--batch', 'bx', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('Dissolved batch bx');
    const state = readState() as {
      entries: Array<Record<string, unknown>>;
      batches: Array<Record<string, unknown>>;
    };
    expect(state.batches[0].status).toBe('dissolved');
    expect(state.entries.every((e) => e.mode === 'full')).toBe(true);
  });

  it("#790: dissolving a batch with an anchor never refuses, even when the anchor check can't verify the repo — a courtesy warning, not a gate", async () => {
    // #829: `warnIfAbandonedAnchorOpen`'s GitHub read goes through
    // `@ai-dossier/sched`'s own `resolveProjectRepo`/`execFileSync`, which —
    // now that `@ai-dossier/sched` resolves to source under test (see
    // `cli/vitest.config.ts`) — IS reachable through this file's
    // `vi.mock('node:child_process')`. This test still exercises the
    // "unverified repo" fail-closed path, though: it never calls
    // `execHandles`, so `gh repo view` gets only the file-scoped default
    // (`execReturns('{"labels":[]}')`, `beforeEach`) — no `owner`/`name`
    // fields, so `resolveProjectRepo` cannot match it to the fake
    // `--project test-proj` and the anchor check gives up exactly as it did
    // when this call was genuinely unmocked. The #829 tests below cover the
    // path where the repo resolves and the anchor read actually completes.
    // `batchAnchorStillOpen` itself (the pure decision logic this glue
    // calls) is covered directly in
    // `packages/sched/src/__tests__/anchor-close.test.ts`.
    const manifest = path.join(home, 'm2.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({ entries: [{ issue: 1, mode: 'slot', batch: 'bx', anchor: 9001 }] })
    );
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    logs.length = 0;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await runSched(['sched', 'abandon', '--batch', 'bx', '--project', 'test-proj']);

    // Never a refusal: the dissolve completed even though the anchor check
    // could not run to completion.
    expect(logs.join('\n')).toContain('Dissolved batch bx');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0].status).toBe('dissolved');
    // The unverifiable-repo path is silent-but-reported, not a crash: a note
    // fires, correctly labeled `sched abandon` (not `sched status` — #790
    // review fix), and no "still open" warning is fabricated from a check
    // that never ran.
    const stderrLines = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(stderrLines).toContain('sched abandon: anchor check skipped');
    expect(stderrLines).not.toContain('still open');
    expect(journalEvents()).not.toContainEqual(
      expect.objectContaining({ event: 'batch-anchor-open-on-abandon' })
    );
    stderrSpy.mockRestore();
  });

  it('#790: abandon --batch --json carries an additive anchor_open field (null when the check could not run)', async () => {
    const manifest = path.join(home, 'm2b.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({ entries: [{ issue: 1, mode: 'slot', batch: 'by', anchor: 9002 }] })
    );
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    logs.length = 0;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await runSched(['sched', 'abandon', '--batch', 'by', '--project', 'test-proj', '--json']);

    const parsed = JSON.parse(logs.join(''));
    expect(parsed).toMatchObject({ abandoned: 'batch:by', anchor_open: null });
    expect(parsed.requeued).toBeDefined();
    stderrSpy.mockRestore();
  });

  /**
   * A minimal `gh` dispatcher for the two calls `warnIfAbandonedAnchorOpen`'s
   * chain makes once `@ai-dossier/sched` is inlined (#829): `resolveProjectRepo`'s
   * `gh repo view --json owner,name` (must resolve to a repo whose sanitized
   * `owner-name` equals the `--project` slug, or `anchorReaderFor` bails out
   * as unresolvable) and `issueCloseTruth`'s `gh api graphql ... -F n=<issue>
   * ...` (the anchor's close-state read). `owner=test name=proj` is chosen
   * so `sanitizeSlug('test-proj')` matches the `test-proj` project slug used
   * throughout this file. Returns the fixture JSON for the graphql call when
   * `issue` matches `openIssue`, else an arbitrary CLOSED payload — a stray
   * call for a different issue number must not accidentally read as "open".
   */
  function anchorGhStub(openIssue: number): ExecStub {
    return (file, args) => {
      if (file !== 'gh') return '';
      if (args[0] === 'repo' && args[1] === 'view') {
        return JSON.stringify({ owner: { login: 'test' }, name: 'proj' });
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const fIdx = args.indexOf('-F');
        const nArg = fIdx >= 0 ? args[fIdx + 1] : undefined;
        const issue = nArg?.startsWith('n=') ? Number(nArg.slice(2)) : undefined;
        const state = issue === openIssue ? 'OPEN' : 'CLOSED';
        return JSON.stringify(
          graphqlIssueResponse({
            state,
            stateReason: state === 'CLOSED' ? 'COMPLETED' : undefined,
          })
        );
      }
      // `gh issue view --json labels` (enqueue's hard-block label check) and
      // anything else default to "no labels" — same as this file's default
      // `execReturns('{"labels":[]}')`.
      return '{"labels":[]}';
    };
  }

  it("#829: sched abandon --batch warns and journals when the anchor is genuinely open — proving @ai-dossier/sched now resolves through vitest's module graph so vi.mock('node:child_process') reaches its own gh calls (the end-to-end test #790 could not write)", async () => {
    const manifest = path.join(home, 'm2c.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({ entries: [{ issue: 1, mode: 'slot', batch: 'bz', anchor: 9003 }] })
    );
    execHandles(anchorGhStub(9003));
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    logs.length = 0;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await runSched(['sched', 'abandon', '--batch', 'bz', '--project', 'test-proj']);

    expect(logs.join('\n')).toContain('Dissolved batch bz');
    const stderrLines = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(stderrLines).toContain('batch bz abandoned with its anchor #9003 still open on GitHub');
    expect(journalEvents()).toContainEqual(
      expect.objectContaining({
        event: 'batch-anchor-open-on-abandon',
        unit: 'batch:bz',
      })
    );
    stderrSpy.mockRestore();
  });

  it("#829: abandon --batch --json's anchor_open field is non-null when the anchor is genuinely open", async () => {
    const manifest = path.join(home, 'm2d.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({ entries: [{ issue: 1, mode: 'slot', batch: 'bw', anchor: 9004 }] })
    );
    execHandles(anchorGhStub(9004));
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    logs.length = 0;
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await runSched(['sched', 'abandon', '--batch', 'bw', '--project', 'test-proj', '--json']);

    const parsed = JSON.parse(logs.join(''));
    expect(parsed).toMatchObject({ abandoned: 'batch:bw', anchor_open: 9004 });
    stderrSpy.mockRestore();
  });

  it('rejects abandoning with both --issue and --batch', async () => {
    await expect(
      runSched(['sched', 'abandon', '--issue', '1', '--batch', 'b', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
  });

  it('rejects abandoning an unknown issue', async () => {
    await expect(
      runSched(['sched', 'abandon', '--issue', '404', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
  });
});

describe('#810: parked batch members (sched status + sched requeue)', () => {
  async function parkedFixture(): Promise<void> {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '1,2',
      '--mode',
      'slot',
      '--batch',
      'bp',
      '--project',
      'test-proj',
    ]);
    const state = readState() as {
      entries: Array<Record<string, unknown>>;
      batches: Array<Record<string, unknown>>;
    };
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        batches: state.batches.map((b) => ({
          ...b,
          dispatch_profile: null,
          evictions: [
            {
              issue: 1,
              reason: 'scope-mismatch',
              attribution: 'none',
              reverted_commits: [],
              group: [],
              kind: 'handed-back',
              branch: 'batch/bp-m1-1',
              at: new Date().toISOString(),
            },
          ],
        })),
        entries: state.entries.map((e) =>
          e.issue === 1
            ? {
                ...e,
                status: 'handed-back',
                reason: 'scope-mismatch',
                failure_evidence: {
                  batch: 'bp',
                  reason: 'scope-mismatch',
                  failing_tests: [],
                  attribution: 'none',
                  reverted_commits: [],
                  branch: 'batch/bp-m1-1',
                  at: new Date().toISOString(),
                },
              }
            : e
        ),
      })
    );
  }

  it('sched status lists the parked member with reason, branch and the exact remedies', async () => {
    await parkedFixture();
    await runSched(['sched', 'status', '--project', 'test-proj']);
    const text = logs.join('\n');
    expect(text).toContain('== Parked members');
    expect(text).toContain('#1 [handed-back] batch bp — scope-mismatch; branch batch/bp-m1-1');
    expect(text).toContain('→ ai-dossier sched requeue --issue 1');
    expect(text).toContain('→ ai-dossier sched abandon --issue 1 --reason <why>');
    expect(text).toContain('#1(handed-back:scope-mismatch)');
  });

  it('sched requeue puts a parked member back as full-cycle, continuing from its branch', async () => {
    await parkedFixture();
    await runSched(['sched', 'requeue', '--issue', '1', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain('Requeued #1 as full-cycle');
    expect(logs.join('\n')).toContain('continuing from batch/bp-m1-1');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries.find((e) => e.issue === 1)).toMatchObject({
      status: 'requeued',
      mode: 'full',
      batch: null,
      failure_evidence: expect.objectContaining({ branch: 'batch/bp-m1-1' }),
    });
    expect(journalEvents().some((e) => e.event === 'member-requeued')).toBe(true);
  });

  /** #822: batch `bp` blocked over landed work — member 2 validated, member 1 handed back. */
  function blockOverLanded(reason: string, memberStatus = 'validated'): void {
    const state = readState() as {
      entries: Array<Record<string, unknown>>;
      batches: Array<Record<string, unknown>>;
    };
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        batches: state.batches.map((b) => ({
          ...b,
          status: 'blocked',
          blocked_reason: reason,
          worktree: home,
          branch: 'batch/bp-20260925',
          anchor: 900,
          executing_member: 1,
        })),
        entries: state.entries.map((e) => (e.issue === 2 ? { ...e, status: memberStatus } : e)),
      })
    );
  }

  it('#822: sched resume --batch re-runs gate + tail over the landed members of a dissolve-refused batch', async () => {
    await parkedFixture();
    blockOverLanded('dissolve-refused:unattributable-suite-failure');
    await runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain(
      "Batch bp resumed from 'dissolve-refused:unattributable-suite-failure'"
    );
    expect(logs.join('\n')).toContain('landed member(s) #2');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({
      status: 'validating',
      blocked_reason: null,
      executing_member: 2,
    });
    expect(journalEvents().some((e) => e.event === 'batch-resumed')).toBe(true);
  });

  it('#822: sched resume --batch refuses when the integration worktree is gone', async () => {
    await parkedFixture();
    blockOverLanded('dissolve-refused:unattributable-suite-failure');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...(state as object),
        batches: state.batches.map((b) => ({ ...b, worktree: path.join(home, 'gone') })),
      })
    );
    await expect(
      runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj'])
    ).rejects.toThrow();
    expect((readState() as { batches: Array<Record<string, unknown>> }).batches[0]).toMatchObject({
      status: 'blocked',
    });
  });

  it('#822: sched resume --batch refuses a landed-work block with nothing landed', async () => {
    await parkedFixture();
    blockOverLanded('tail-blocked:members-mismatch', 'batched');
    await expect(
      runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj'])
    ).rejects.toThrow();
    const after = readState() as { batches: Array<Record<string, unknown>> };
    expect(after.batches[0]).toMatchObject({ status: 'blocked' });
  });

  /** #1308: answer the worktree sync's git calls; `counts` is git's "ahead behind", `head` the result. */
  function gitAnswers(o: { head: string; counts?: string; status?: string }): string[] {
    const calls: string[] = [];
    execHandles((file, args) => {
      const call = [file, ...(args as string[])].join(' ');
      calls.push(call);
      if (call.includes('--abbrev-ref')) return 'batch/bp-20260925';
      if (call.includes('status --porcelain')) return o.status ?? '';
      if (call.includes('rev-list')) return o.counts ?? '0\t0';
      if (call.includes('rev-parse')) return o.head;
      return '';
    });
    return calls;
  }

  it('#1308: sched resume --batch re-runs an unreadable gate on the branch head', async () => {
    await parkedFixture();
    blockOverLanded('suite-unreadable');
    const head = 'b'.repeat(40);
    const calls = gitAnswers({ head, counts: '0\t1', status: '?? new.mjs' });
    logs.length = 0;
    await runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj', '--json']);
    expect(calls).toContain(`git merge --ff-only ${head}`);
    expect(JSON.parse(logs.join(''))).toMatchObject({
      outcome: 'resumed',
      from: 'suite-unreadable',
      landed: [2],
      head,
      sync: 'fast-forwarded',
      untracked: ['new.mjs'],
    });
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ status: 'validating', blocked_reason: null });
    expect(journalEvents().find((e) => e.event === 'batch-resumed')?.detail).toContain(
      'gate on bbbbbbbbbbbb (fast-forwarded); untracked in the worktree, so NOT in the PR: new.mjs'
    );

    // A second resume says the gate is already on its way, not "illegal transition".
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(errors.mock.calls.flat().join(' ')).toContain(
      'Batch bp is validating, not blocked (its batch gate is already queued or running)'
    );
    errors.mockRestore();
  });

  it('#1308: a resume names the members that have not run yet', async () => {
    await parkedFixture();
    blockOverLanded('suite-unreadable');
    const state = readState() as { batches: Array<{ members: number[] }> };
    const ran = state.batches[0].members;
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        ...state,
        batches: [{ ...state.batches[0], members: [...ran, 3], executing_member: ran.length }],
      })
    );
    gitAnswers({ head: 'a'.repeat(40) });
    logs.length = 0;
    await runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj', '--json']);
    expect(JSON.parse(logs.join(''))).toMatchObject({ landed: [2], pending: [3] });
    expect(journalEvents().find((e) => e.event === 'batch-resumed')?.detail).toContain(
      'member(s) #3 have not run yet'
    );
  });

  it('#1308: an uncommitted fix refuses the resume and leaves the batch blocked', async () => {
    await parkedFixture();
    blockOverLanded('suite-unreadable');
    const calls = gitAnswers({ head: 'a'.repeat(40), status: 'M scripts/x.sh' });
    await expect(
      runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(calls.some((c) => c.includes('merge'))).toBe(false);
    expect((readState() as { batches: Array<Record<string, unknown>> }).batches[0]).toMatchObject({
      status: 'blocked',
      blocked_reason: 'suite-unreadable',
    });
  });

  it('#1308: a suite-unreadable batch with nothing landed is refused before git runs', async () => {
    await parkedFixture();
    blockOverLanded('suite-unreadable', 'batched');
    const calls = gitAnswers({ head: 'a'.repeat(40) });
    await expect(
      runSched(['sched', 'resume', '--batch', 'bp', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(calls).toEqual([]);
  });

  it('sched requeue refuses a member that is not parked', async () => {
    await parkedFixture();
    await expect(
      runSched(['sched', 'requeue', '--issue', '2', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
  });
});

describe('ai-dossier sched reprioritize (#565)', () => {
  it('adjusts a queued issue in place, without abandon/re-enqueue', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    await runSched([
      'sched',
      'reprioritize',
      '--issue',
      '101',
      '--priority',
      '42',
      '--project',
      'test-proj',
    ]);
    expect(logs.join('\n')).toContain('Issue #101 priority set to 42');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 101, priority: 42, status: 'queued' });
  });

  it('adjusts a batch in place', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '201',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--project',
      'test-proj',
    ]);
    await runSched([
      'sched',
      'reprioritize',
      '--batch',
      'b1',
      '--priority',
      '99',
      '--project',
      'test-proj',
    ]);
    expect(logs.join('\n')).toContain('Batch b1 priority set to 99');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b1', priority: 99 });
  });

  it('reprioritize --json reports the outcome', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    logs.length = 0;
    await runSched([
      'sched',
      'reprioritize',
      '--issue',
      '101',
      '--priority',
      '5',
      '--project',
      'test-proj',
      '--json',
    ]);
    expect(JSON.parse(logs.join(''))).toEqual({ reprioritized: 'issue:101', priority: 5 });
  });

  it('rejects reprioritizing with both --issue and --batch', async () => {
    await expect(
      runSched([
        'sched',
        'reprioritize',
        '--issue',
        '1',
        '--batch',
        'b',
        '--priority',
        '1',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
  });

  it('rejects reprioritizing an unknown issue', async () => {
    await expect(
      runSched([
        'sched',
        'reprioritize',
        '--issue',
        '404',
        '--priority',
        '1',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
  });

  it('rejects a non-integer --priority', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    await expect(
      runSched([
        'sched',
        'reprioritize',
        '--issue',
        '101',
        '--priority',
        'high',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
  });

  it('requires --priority', async () => {
    await runSched(['sched', 'enqueue', '--issues', '101', '--project', 'test-proj']);
    await expect(
      runSched(['sched', 'reprioritize', '--issue', '101', '--project', 'test-proj'])
    ).rejects.toThrow();
  });

  it('#565 review: rejects a multi-issue --issue selection rather than silently reprioritizing only the first', async () => {
    await runSched(['sched', 'enqueue', '--issues', '4,5', '--project', 'test-proj']);
    await expect(
      runSched([
        'sched',
        'reprioritize',
        '--issue',
        '4,5',
        '--priority',
        '10',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries.every((e) => e.priority === 0)).toBe(true);
  });

  it('#565 review: journals a reprioritized event with the new and previous priority', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '101',
      '--priority',
      '3',
      '--project',
      'test-proj',
    ]);
    await runSched([
      'sched',
      'reprioritize',
      '--issue',
      '101',
      '--priority',
      '42',
      '--project',
      'test-proj',
    ]);
    const events = fs
      .readFileSync(journalPath(), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const event = events.find((e) => e.event === 'reprioritized' && e.unit === 'issue:101');
    expect(event).toMatchObject({ priority: 42, detail: 'was 3' });
  });
});

describe('ai-dossier sched stats (#524: per-issue token/cost from runs.jsonl)', () => {
  function mockRunLog(entries: Array<Partial<RunLogEntry>>): void {
    vi.mocked(readRunLog).mockReturnValue(entries as RunLogEntry[]);
  }

  it('aggregates tokens/cost per issue, ignoring entries without a unit', () => {
    mockRunLog([
      {
        timestamp: '2026-09-01T12:00:00Z',
        unit: 'issue:524',
        input_tokens: 1000,
        output_tokens: 200,
        total_cost_usd: 0.01,
        duration_ms: 5000,
      },
      {
        timestamp: '2026-09-01T12:10:00Z',
        unit: 'issue:524',
        input_tokens: 500,
        output_tokens: 100,
        total_cost_usd: 0.005,
        duration_ms: 3000,
      },
      // An ordinary `ai-dossier run` entry — no unit — must be excluded.
      {
        timestamp: '2026-09-01T12:20:00Z',
        dossier: 'imboard-ai/git/gate-issue',
        input_tokens: 999,
      },
      {
        timestamp: '2026-09-01T12:30:00Z',
        unit: 'issue:9',
        input_tokens: 10,
        output_tokens: 2,
      },
    ]);

    return runSched(['sched', 'stats', '--json']).then(() => {
      const report = JSON.parse(logs.join(''));
      expect(report.issues).toMatchObject([
        {
          issue: 9,
          runs: 1,
          input_tokens: 10,
          output_tokens: 2,
          cache_creation_tokens: null,
          cache_read_tokens: null,
          total_cost_usd: null,
          duration_ms: null,
          model: null,
          tier: null,
          usage: 'ok',
        },
        {
          issue: 524,
          runs: 2,
          input_tokens: 1500,
          output_tokens: 300,
          cache_creation_tokens: null,
          cache_read_tokens: null,
          total_cost_usd: 0.015,
          duration_ms: 8000,
          model: null,
          tier: null,
          usage: 'ok',
        },
      ]);
      expect(report.totals).toMatchObject({ runs: 3, input_tokens: 1510, output_tokens: 302 });
    });
  });

  it('restricts to --issues when given, including a zero-run row for an unrecorded issue', async () => {
    mockRunLog([{ timestamp: '2026-09-01T12:00:00Z', unit: 'issue:524', input_tokens: 100 }]);

    await runSched(['sched', 'stats', '--issues', '524,9', '--json']);

    const report = JSON.parse(logs.join(''));
    // --issues is parsed via parseIssueSelection, which returns issues in
    // ascending order regardless of the flag's input order.
    expect(report.issues.map((r: { issue: number }) => r.issue)).toEqual([9, 524]);
    expect(report.issues[0]).toMatchObject({ issue: 9, runs: 0, input_tokens: null });
  });

  it('prints a table by default and a message when there are no sched entries', async () => {
    mockRunLog([]);
    await runSched(['sched', 'stats']);
    const out = logs.join('\n');
    expect(out).toContain('No sched-dispatched runs.jsonl entries found');
    expect(out).toContain('runs.jsonl'); // the resolved log path, so an operator knows where to look
  });

  it('renders a table with a TOTAL row when not --json', async () => {
    mockRunLog([
      {
        timestamp: '2026-09-01T12:00:00Z',
        unit: 'issue:524',
        input_tokens: 1000,
        output_tokens: 200,
        total_cost_usd: 0.01,
      },
    ]);

    await runSched(['sched', 'stats']);

    const out = logs.join('\n');
    expect(out).toContain('#524');
    expect(out).toContain('TOTAL');
    expect(out).toContain('$0.0100');
  });

  it('renders provider, reasoning, steps, and unpriced OpenCode usage', async () => {
    mockRunLog([
      {
        timestamp: '2026-09-01T12:00:00Z',
        unit: 'issue:715',
        model: 'glm-5.3',
        provider: 'opencode',
        input_tokens: 168_908,
        output_tokens: 8_685,
        reasoning_tokens: 4_000,
        steps: 31,
        cost_available: false,
      },
    ]);

    await runSched(['sched', 'stats']);

    const out = logs.join('\n');
    expect(out).toContain('Provider');
    expect(out).toContain('opencode');
    expect(out).toContain('4000');
    expect(out).toContain('31');
    expect(out).toContain('unpriced');
  });

  it('retains measured spend when a cohort also includes an unpriced run', async () => {
    mockRunLog([
      {
        timestamp: '2026-09-01T12:00:00Z',
        unit: 'issue:715',
        input_tokens: 100,
        total_cost_usd: 0.5,
        cost_available: true,
      },
      {
        timestamp: '2026-09-01T12:01:00Z',
        unit: 'issue:715',
        cache_read_tokens: 20,
        cost_available: false,
      },
    ]);

    await runSched(['sched', 'stats']);

    expect(logs.join('\n')).toContain('$0.5000 + unpriced');
  });
});

describe('ai-dossier sched stats --batch (#564: reconstructed directly from raw dispatch logs)', () => {
  function batchRunsDir(project = 'test-proj'): string {
    const dir = path.join(home, '.dossier', 'sched', project, 'runs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function fakeResultJson(costUsd: number, inputTokens: number, outputTokens: number): string {
    return JSON.stringify({
      type: 'result',
      total_cost_usd: costUsd,
      modelUsage: {
        'claude-sonnet-5': { inputTokens, outputTokens, costUSD: costUsd },
      },
    });
  }

  it('reports per-member costs reconstructed from raw logs, plus a batch-overhead line for tail/report', async () => {
    const dir = batchRunsDir();
    fs.writeFileSync(
      path.join(dir, 'batch-b1-m1-540.log'),
      fakeResultJson(2.518, 6_214_824, 47_071)
    );
    fs.writeFileSync(
      path.join(dir, 'batch-b1-m2-542.log'),
      fakeResultJson(2.606, 6_573_453, 49_888)
    );
    fs.writeFileSync(path.join(dir, 'batch-b1-tail.log'), fakeResultJson(0.5, 100_000, 5_000));

    await runSched(['sched', 'stats', '--batch', 'b1', '--project', 'test-proj', '--json']);

    const report = JSON.parse(logs.join(''));
    expect(report.batch).toBe('b1');
    expect(report.project).toBe('test-proj');
    expect(report.issues.map((r: { issue: number }) => r.issue)).toEqual([540, 542]);
    expect(report.issues.find((r: { issue: number }) => r.issue === 540)).toMatchObject({
      total_cost_usd: 2.518,
      input_tokens: 6_214_824,
    });
    expect(report.overhead_runs).toBe(1); // the tail log
    // #564 review: the overhead totals must reflect the tail log's ACTUAL
    // cost, not an all-null row from round-tripping `batch:<id>`-unit
    // entries through `buildSchedCostReport` (which only aggregates
    // `issue:<n>` units and silently zeroes anything else).
    expect(report.overhead).toMatchObject({ runs: 1, total_cost_usd: 0.5, input_tokens: 100_000 });
  });

  it('the table also shows the batch-overhead row with real, non-zero totals (not an all-null round-trip bug)', async () => {
    const dir = batchRunsDir();
    fs.writeFileSync(
      path.join(dir, 'batch-b1-m1-540.log'),
      fakeResultJson(2.518, 6_214_824, 47_071)
    );
    fs.writeFileSync(path.join(dir, 'batch-b1-tail.log'), fakeResultJson(0.5, 100_000, 5_000));

    await runSched(['sched', 'stats', '--batch', 'b1', '--project', 'test-proj']);

    const out = logs.join('\n');
    expect(out).toContain('batch-overhead');
    expect(out).toContain('$0.5000');
    expect(out).toContain('100000');
  });

  it('renders a table with a batch-overhead row and usage=missing for an unparseable log', async () => {
    const dir = batchRunsDir();
    fs.writeFileSync(path.join(dir, 'batch-b1-m1-540.log'), 'plain text, no modelUsage JSON here');

    await runSched(['sched', 'stats', '--batch', 'b1', '--project', 'test-proj']);

    const out = logs.join('\n');
    expect(out).toContain('#540');
    expect(out).toContain('missing');
    expect(out).toContain('TOTAL (members)');
  });

  it('prints a message and no table when no logs exist for the batch', async () => {
    batchRunsDir();
    await runSched(['sched', 'stats', '--batch', 'nonexistent', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain("No dispatch logs found for batch 'nonexistent'");
  });

  it('rejects combining --batch with --issues', async () => {
    await expect(
      runSched(['sched', 'stats', '--batch', 'b1', '--issues', '5', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
  });
});

describe('#680: the configured dispatch agent is visible (status line + startup banner)', () => {
  it('sched status renders a Dispatch line with the resolved per-tier agent/models', async () => {
    await runSched(['sched', 'status', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain(
      'Dispatch (default): mechanical=claude/haiku · mid=claude/sonnet · strong=claude/opus'
    );
  });

  it('sched start --once logs the dispatch banner exactly once, before the tick result', async () => {
    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);
    const banners = logs.filter((l) => l.includes('sched dispatch (default):'));
    expect(banners).toHaveLength(1);
    expect(banners[0]).toContain('mechanical=claude/haiku');
    expect(banners[0]).toContain('strong=claude/opus');
  });

  it('suppresses the banner on the machine-consumed --once --json path', async () => {
    await runSched(['sched', 'start', '--once', '--json', '--project', 'test-proj']);
    expect(logs.filter((l) => l.includes('sched dispatch:'))).toHaveLength(0);
    expect(() => JSON.parse(logs.join('\n'))).not.toThrow();
  });

  it('#709: renders effort and variant in both status and startup output', async () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        schema_version: '1.9.0',
        max_slots: 3,
        dispatch: {
          tiers: {
            mechanical: {
              command: ['claude', '-p', '--model', '{model}', '--effort', 'low'],
            },
            mid: {
              command: ['opencode', 'run', '--model', '{model}', '--variant=max'],
            },
          },
        },
      })
    );

    await runSched(['sched', 'status', '--project', 'test-proj']);
    expect(logs.join('\n')).toContain(
      'Dispatch (default): mechanical=claude/haiku (effort=low) · mid=opencode/sonnet (variant=max) · strong=claude/opus'
    );

    logs.length = 0;
    await runSched(['sched', 'start', '--once', '--project', 'test-proj']);
    const banners = logs.filter((l) => l.includes('sched dispatch (default):'));
    expect(banners).toHaveLength(1);
    expect(banners[0]).toContain('mechanical=claude/haiku (effort=low)');
    expect(banners[0]).toContain('mid=opencode/sonnet (variant=max)');
  });
});

describe('#707: sched enqueue --dispatch (named dispatch profiles)', () => {
  const GLM_CONFIG = {
    schema_version: '1.9.0',
    max_slots: 2,
    dispatch: {
      dispatch_profiles: {
        claude: { command: ['claude', '-p', '--model', '{model}'] },
        glm: {
          command: ['opencode', 'run', '-m', '{model}', '--format', 'json', '--'],
          tier_models: {
            mechanical: 'zai-coding-plan/glm-5.3-flash',
            mid: 'zai-coding-plan/glm-5.3',
            strong: 'zai-coding-plan/glm-5.2',
          },
        },
      },
    },
  };

  function writeConfig(config: unknown): void {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(config));
  }

  it('records the explicit --dispatch profile on the batch (AC3: overrides detection)', async () => {
    writeConfig(GLM_CONFIG);
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '301,302',
      '--mode',
      'slot',
      '--batch',
      'b-glm',
      '--dispatch',
      'glm',
      '--project',
      'test-proj',
    ]);
    expect(logs.join('\n')).toContain('Dispatch profile: glm (explicit)');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b-glm', dispatch_profile: 'glm' });
  });

  it('rejects --dispatch when no profiles are configured — never a silent no-op (AC1 boundary)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      runSched([
        'sched',
        'enqueue',
        '--issues',
        '303',
        '--mode',
        'slot',
        '--batch',
        'b-x',
        '--dispatch',
        'glm',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
    expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'no dispatch_profiles are configured'
    );
    err.mockRestore();
    expect(fs.existsSync(statePath())).toBe(false); // nothing was enqueued
  });

  it('rejects an unknown profile, naming the available ones', async () => {
    writeConfig(GLM_CONFIG);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      runSched([
        'sched',
        'enqueue',
        '--issues',
        '304',
        '--mode',
        'slot',
        '--batch',
        'b-y',
        '--dispatch',
        'mistral',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
    expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain('available: claude, glm');
    err.mockRestore();
  });

  it('#713: records --dispatch on a full-cycle enqueue', async () => {
    writeConfig(GLM_CONFIG);
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '305',
      '--dispatch',
      'glm',
      '--project',
      'test-proj',
    ]);
    const state = readState() as { entries: Array<Record<string, unknown>> };
    expect(state.entries[0]).toMatchObject({ issue: 305, dispatch_profile: 'glm' });
  });

  it('no profiles configured + no flag → legacy behavior, no detection, no failure (AC1)', async () => {
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '306',
      '--mode',
      'slot',
      '--batch',
      'b-legacy',
      '--project',
      'test-proj',
    ]);
    expect(logs.join('\n')).not.toContain('Dispatch profile');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b-legacy', dispatch_profile: null });
  });

  it('detection via CLAUDECODE supplies the default and prints its method (AC4)', async () => {
    writeConfig(GLM_CONFIG);
    vi.stubEnv('CLAUDECODE', '1');
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '307',
      '--mode',
      'slot',
      '--batch',
      'b-claude',
      '--project',
      'test-proj',
    ]);
    expect(logs.join('\n')).toContain('Dispatch profile: claude (inherited via CLAUDECODE)');
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b-claude', dispatch_profile: 'claude' });
  });

  it('a manifest-supplied profile is validated and bypasses ambient detection', async () => {
    writeConfig(GLM_CONFIG);
    vi.stubEnv('CLAUDECODE', '');
    const manifest = path.join(home, 'profiled-manifest.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        entries: [{ issue: 311, mode: 'slot', batch: 'b-manifest', dispatch: 'claude' }],
      })
    );
    await runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj']);
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b-manifest', dispatch_profile: 'claude' });
  });

  it('rejects a manifest profile that is not configured', async () => {
    writeConfig(GLM_CONFIG);
    const manifest = path.join(home, 'unknown-profile-manifest.json');
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        entries: [{ issue: 312, mode: 'slot', batch: 'b-unknown', dispatch: 'mistral' }],
      })
    );
    await expect(
      runSched(['sched', 'enqueue', '--from-manifest', manifest, '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it('profiles configured + inconclusive detection + new batch → the enqueue FAILS naming them (AC5)', async () => {
    writeConfig({
      ...GLM_CONFIG,
      dispatch: {
        dispatch_profiles: {
          alpha: { command: ['profile-alpha', '--model', '{model}'] },
          beta: { command: ['profile-beta', '--model', '{model}'] },
        },
      },
    });
    vi.stubEnv('CLAUDECODE', '');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      runSched([
        'sched',
        'enqueue',
        '--issues',
        '308',
        '--mode',
        'slot',
        '--batch',
        'b-z',
        '--project',
        'test-proj',
      ])
    ).rejects.toThrow('process.exit(1)');
    const printed = err.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('Cannot determine which dispatch profile to inherit');
    expect(printed).toContain('Available profiles: alpha, beta');
    err.mockRestore();
    expect(fs.existsSync(statePath())).toBe(false); // refused, not silently defaulted
  });

  it('an incremental join to an EXISTING batch never fails on detection (the family is already decided)', async () => {
    writeConfig(GLM_CONFIG);
    vi.stubEnv('CLAUDECODE', '');
    // First call creates the batch under an explicit profile.
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '309',
      '--mode',
      'slot',
      '--batch',
      'b-inc',
      '--dispatch',
      'glm',
      '--more-members-expected',
      '--project',
      'test-proj',
    ]);
    // Second call joins with NO flag and NO detectable session — allowed.
    await runSched([
      'sched',
      'enqueue',
      '--issues',
      '310',
      '--mode',
      'slot',
      '--batch',
      'b-inc',
      '--project',
      'test-proj',
    ]);
    const state = readState() as { batches: Array<Record<string, unknown>> };
    expect(state.batches[0]).toMatchObject({ id: 'b-inc', dispatch_profile: 'glm' });
  });
});

describe('#824: sched attach-pr', () => {
  const BRANCH = 'batch/b824-20260925';

  /** Seed `test-proj` with one blocked batch (branch recorded, pr null, an ambiguity streak open). */
  function seedBlockedBatch(): void {
    const store = new SchedStore(path.join(home, '.dossier', 'sched', 'test-proj'));
    const at = new Date('2026-09-25T00:00:00.000Z');
    store.withLock((s0) => {
      const s = patchBatch(
        withBlockedBatch(s0, { batchId: 'b824', member: 11, anchor: 10, branch: BRANCH, at }),
        'b824',
        {
          pr_detect_ambiguous_reason: 'ambiguous-merged-pr',
          pr_detect_ambiguous_since: at.toISOString(),
          pr_detect_ambiguous_ticks: 2,
        },
        at,
        false
      );
      return { state: s, result: undefined };
    });
  }

  function batchPr(): unknown {
    const state = readState() as { batches: Array<{ id: string; pr: unknown }> };
    return state.batches.find((b) => b.id === 'b824')?.pr;
  }

  /**
   * gh: `repo view` answers `owner`/`name` (`test/proj` verifies `--project
   * test-proj`); `pr view` answers `prPayload`, or throws (a failed call) when
   * it is `null`. Every call is recorded.
   */
  function attachGhStub(
    calls: Array<{ file: string; args: string[] }>,
    repo: { owner: string; name: string } | null,
    prPayload: Record<string, unknown> | null
  ): ExecStub {
    return (file, args) => {
      calls.push({ file, args });
      if (file === 'gh' && args[0] === 'repo' && args[1] === 'view') {
        if (repo === null) throw new Error('gh: not a git repository');
        return JSON.stringify({ owner: { login: repo.owner }, name: repo.name });
      }
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        if (prPayload === null) throw new Error('gh: HTTP 502');
        return JSON.stringify(prPayload);
      }
      return '{"labels":[]}';
    };
  }

  const MERGED_PR = {
    number: 4270,
    state: 'MERGED',
    headRefName: BRANCH,
    baseRefName: 'main',
    isCrossRepository: false,
    mergedAt: '2026-09-25T03:00:00Z',
    createdAt: '2026-09-25T01:00:00Z',
  };

  it('verifies the repo, reads the PR pinned with -R, records batch.pr and journals pr-attached', async () => {
    seedBlockedBatch();
    const calls: Array<{ file: string; args: string[] }> = [];
    execHandles(attachGhStub(calls, { owner: 'test', name: 'proj' }, MERGED_PR));

    await runSched(['sched', 'attach-pr', '4270', '--batch', 'b824', '--project', 'test-proj']);

    expect(logs.join('\n')).toContain('Attached test/proj#4270');
    expect(batchPr()).toBe(4270);
    expect(journalEvents()).toContainEqual(
      expect.objectContaining({ event: 'pr-attached', unit: 'batch:b824', pr: 4270 })
    );
    // Every gh call but the repo verification itself is pinned to the verified repo.
    const ghCalls = calls.filter((c) => c.file === 'gh');
    expect(ghCalls.map((c) => c.args.slice(0, 2).join(' '))).toEqual(['repo view', 'pr view']);
    for (const c of ghCalls.filter((c) => c.args[0] !== 'repo')) {
      expect(c.args[c.args.indexOf('-R') + 1]).toBe('test/proj');
    }
  });

  it('--json carries the outcome and the verified repo', async () => {
    seedBlockedBatch();
    execHandles(attachGhStub([], { owner: 'test', name: 'proj' }, MERGED_PR));
    await runSched([
      'sched',
      'attach-pr',
      '#4270',
      '--batch',
      'b824',
      '--project',
      'test-proj',
      '--json',
    ]);
    expect(JSON.parse(logs.join(''))).toMatchObject({
      batch: 'b824',
      repo: 'test/proj',
      outcome: 'attached',
      pr: 4270,
      clearedAmbiguousTicks: 2,
    });
  });

  it('fails closed when the cwd is not the project repository — no PR is read at all', async () => {
    seedBlockedBatch();
    const calls: Array<{ file: string; args: string[] }> = [];
    execHandles(attachGhStub(calls, { owner: 'someone', name: 'else' }, MERGED_PR));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(
      runSched(['sched', 'attach-pr', '4270', '--batch', 'b824', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    stderrSpy.mockRestore();
    expect(calls.some((c) => c.args[0] === 'pr')).toBe(false);
    expect(batchPr()).toBeNull();
    expect(journalEvents().some((e) => e.event === 'pr-attached')).toBe(false);
  });

  it('fails closed when gh cannot verify the repo at all', async () => {
    seedBlockedBatch();
    const calls: Array<{ file: string; args: string[] }> = [];
    execHandles(attachGhStub(calls, null, MERGED_PR));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(
      runSched(['sched', 'attach-pr', '4270', '--batch', 'b824', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    stderrSpy.mockRestore();
    expect(calls.some((c) => c.args[0] === 'pr')).toBe(false);
    expect(batchPr()).toBeNull();
  });

  it('refuses when the PR read fails, recording nothing', async () => {
    seedBlockedBatch();
    execHandles(attachGhStub([], { owner: 'test', name: 'proj' }, null));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(
      runSched(['sched', 'attach-pr', '4270', '--batch', 'b824', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    stderrSpy.mockRestore();
    expect(batchPr()).toBeNull();
    expect(journalEvents().some((e) => e.event === 'pr-attached')).toBe(false);
  });

  it('refuses a fork PR, recording nothing', async () => {
    seedBlockedBatch();
    execHandles(
      attachGhStub([], { owner: 'test', name: 'proj' }, { ...MERGED_PR, isCrossRepository: true })
    );
    await expect(
      runSched(['sched', 'attach-pr', '4270', '--batch', 'b824', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(batchPr()).toBeNull();
  });

  it('rejects a non-numeric PR argument before touching gh', async () => {
    seedBlockedBatch();
    const calls: Array<{ file: string; args: string[] }> = [];
    execHandles(attachGhStub(calls, { owner: 'test', name: 'proj' }, MERGED_PR));
    await expect(
      runSched(['sched', 'attach-pr', '42x', '--batch', 'b824', '--project', 'test-proj'])
    ).rejects.toThrow('process.exit(1)');
    expect(calls).toHaveLength(0);
  });
});

describe('#603/#808: sched enqueue slot pre-screen reads only trusted authors', () => {
  const PLAN =
    '<!-- plan:v1 head=abc1234 -->\n\n## Problem\np\n\n## Acceptance Criteria\n- a\n\n## Predicted Files\n- `cli/src/a.ts` — a\n\n## Approach\nx\n\n## Test Scope\ny\n';
  const CLASSIFY =
    '<!-- runstate:v1 -->\nphase=classify status=done run=r-1-aaaa at=2026-09-29T10:00:00Z\nmode=slot\nnext=plan';
  const NON_SLOT =
    '<!-- runstate:v1 -->\nphase=gate status=done run=r-1-aaaa at=2026-09-29T11:00:00Z\nnext=setup';

  const serve = (comments: Array<{ body: string; authorAssociation?: string }>) =>
    execHandles((_file, args) =>
      args.includes('comments') ? JSON.stringify({ comments }) : '{"labels":[]}'
    );
  const enqueue = () =>
    runSched([
      'sched',
      'enqueue',
      '--issues',
      '1',
      '--mode',
      'slot',
      '--batch',
      'b1',
      '--project',
      'test-proj',
    ]);
  const captureErrors = (): string[] => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((msg) => {
      errors.push(String(msg));
    });
    return errors;
  };

  it('accepts a member whose plan and classify record come from trusted authors', async () => {
    serve([
      { body: PLAN, authorAssociation: 'MEMBER' },
      { body: CLASSIFY, authorAssociation: 'OWNER' },
    ]);
    await enqueue();
    expect(fs.existsSync(statePath())).toBe(true);
  });

  it('rejects a member whose only plan:v1 was posted by a stranger', async () => {
    serve([
      { body: PLAN, authorAssociation: 'NONE' },
      { body: CLASSIFY, authorAssociation: 'OWNER' },
    ]);
    const errors = captureErrors();
    await expect(enqueue()).rejects.toThrow('process.exit(1)');
    expect(errors.join('\n')).toContain('no-plan-artifact');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it("a stranger's newer non-slot milestone does not un-classify a member", async () => {
    serve([
      { body: PLAN, authorAssociation: 'MEMBER' },
      { body: CLASSIFY, authorAssociation: 'OWNER' },
      { body: NON_SLOT, authorAssociation: 'NONE' },
    ]);
    await enqueue();
    expect(fs.existsSync(statePath())).toBe(true);
  });

  it("a stranger's mode=slot milestone does not satisfy the classify precondition", async () => {
    serve([
      { body: PLAN, authorAssociation: 'MEMBER' },
      { body: CLASSIFY, authorAssociation: 'NONE' },
    ]);
    const errors = captureErrors();
    await expect(enqueue()).rejects.toThrow('process.exit(1)');
    expect(errors.join('\n')).toContain('no-classify-record');
  });

  it('fails closed when gh reports no association (plan not trusted)', async () => {
    serve([{ body: PLAN }, { body: CLASSIFY, authorAssociation: 'OWNER' }]);
    const errors = captureErrors();
    await expect(enqueue()).rejects.toThrow('process.exit(1)');
    expect(errors.join('\n')).toContain('no-plan-artifact');
  });
});
