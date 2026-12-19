import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureGitState, mergeGitStates, requireCleanSubmodules } from '../cap-git';
import { type CapLogEntry, findLastOk, hashCapArgs } from '../cap-log';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

function initRepo(dir: string): void {
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'i');
}

describe('captureGitState (#941)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-git-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('omits git state outside a work tree', () => {
    expect(captureGitState(dir)).toBeNull();
  });

  it('omits git state in a repo with no commit yet', () => {
    git(dir, 'init', '-q');
    expect(captureGitState(dir)).toBeNull();
  });

  it('reports head, tree and dirty inside a work tree', () => {
    initRepo(dir);
    expect(captureGitState(dir)).toEqual({
      git_head: git(dir, 'rev-parse', 'HEAD'),
      git_tree: git(dir, 'rev-parse', 'HEAD^{tree}'),
      git_prefix: '',
      dirty: false,
    });
    fs.writeFileSync(path.join(dir, 'x'), 'y');
    expect(captureGitState(dir)?.dirty).toBe(true);
  });

  it('staged-only changes are dirty', () => {
    initRepo(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed');
    git(dir, 'add', 'a.txt');
    expect(captureGitState(dir)?.dirty).toBe(true);
  });

  it('detached HEAD is reported clean and dirty like any other', () => {
    initRepo(dir);
    git(dir, 'checkout', '-q', '--detach');
    expect(captureGitState(dir)).toMatchObject({ dirty: false });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed');
    expect(captureGitState(dir)?.dirty).toBe(true);
  });

  it('works in a linked worktree', () => {
    initRepo(dir);
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-git-wt-'));
    try {
      git(dir, 'worktree', 'add', '-q', '--detach', wt);
      expect(captureGitState(wt)).toMatchObject({ dirty: false });
      fs.writeFileSync(path.join(wt, 'new'), 'n');
      expect(captureGitState(wt)?.dirty).toBe(true);
      expect(captureGitState(dir)?.dirty).toBe(false);
    } finally {
      git(dir, 'worktree', 'remove', '--force', wt);
    }
  });

  it('a probe from a subdirectory reports its prefix and still sees hidden edits elsewhere in the repo', () => {
    initRepo(dir);
    fs.mkdirSync(path.join(dir, 'sub'));
    expect(captureGitState(path.join(dir, 'sub'))).toMatchObject({
      git_prefix: 'sub/',
      dirty: false,
    });
    git(dir, 'update-index', '--assume-unchanged', 'a.txt');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hidden root edit');
    expect(captureGitState(path.join(dir, 'sub'))?.dirty).toBe(true);
  });

  it('is not fooled by core.fileMode=false', () => {
    initRepo(dir);
    git(dir, 'config', 'core.fileMode', 'false');
    fs.chmodSync(path.join(dir, 'a.txt'), 0o755);
    expect(captureGitState(dir)?.dirty).toBe(true);
  });

  it('is not fooled by status.showUntrackedFiles=no', () => {
    initRepo(dir);
    git(dir, 'config', 'status.showUntrackedFiles', 'no');
    fs.writeFileSync(path.join(dir, 'untracked'), 'u');
    expect(captureGitState(dir)?.dirty).toBe(true);
  });

  it('is not fooled by --assume-unchanged or --skip-worktree', () => {
    initRepo(dir);
    git(dir, 'update-index', '--assume-unchanged', 'a.txt');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hidden edit');
    expect(captureGitState(dir)?.dirty).toBe(true);
    git(dir, 'update-index', '--no-assume-unchanged', 'a.txt');
    git(dir, 'checkout', '--', 'a.txt');
    expect(captureGitState(dir)?.dirty).toBe(false);
    git(dir, 'update-index', '--skip-worktree', 'a.txt');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hidden edit');
    expect(captureGitState(dir)?.dirty).toBe(true);
  });

  it('ignores inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE', () => {
    initRepo(dir);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-git-other-'));
    const saved = { ...process.env };
    try {
      git(other, 'init', '-q');
      fs.writeFileSync(path.join(other, 'z'), 'z');
      git(other, 'add', 'z');
      git(other, 'commit', '-q', '-m', 'o');
      process.env.GIT_DIR = path.join(other, '.git');
      process.env.GIT_WORK_TREE = other;
      process.env.GIT_INDEX_FILE = path.join(other, '.git', 'index');
      expect(captureGitState(dir)?.git_tree).toBe(
        execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
          cwd: dir,
          encoding: 'utf8',
          env: Object.fromEntries(Object.entries(saved).filter(([k]) => !k.startsWith('GIT_'))),
        }).trim()
      );
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
      delete process.env.GIT_INDEX_FILE;
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('captureGitState with submodules (#1312)', () => {
  let dir: string;
  let repo: string;
  const GIT = ['-c', 'protocol.file.allow=always'];
  const makeRepo = (name: string) => {
    const made = path.join(dir, name);
    fs.mkdirSync(made);
    initRepo(made);
    return made;
  };
  const addSubmodule = (parent: string, source: string, name: string) => {
    git(parent, ...GIT, 'submodule', '--quiet', 'add', source, name);
    git(parent, 'commit', '-q', '-m', name);
  };
  const state = (cwd = repo) => captureGitState(cwd);
  const seenDirty = () => {
    expect(state()).toMatchObject({ dirty: true });
    expect(state()).not.toHaveProperty('git_probe');
  };
  const edit = (...file: string[]) =>
    fs.writeFileSync(path.join(repo, ...file), 'edited and longer');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-git-sub-'));
    repo = makeRepo('repo');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a clean checked-out submodule is clean, from the root and from a subdirectory', () => {
    addSubmodule(repo, makeRepo('lib'), 'sub');
    fs.mkdirSync(path.join(repo, 'cli'));
    expect(state()).toMatchObject({ dirty: false });
    expect(state()).not.toHaveProperty('git_probe');
    expect(state(path.join(repo, 'cli'))).toMatchObject({ git_prefix: 'cli/', dirty: false });
  });

  it('an untracked file under status.showUntrackedFiles=no in the submodule', () => {
    addSubmodule(repo, makeRepo('lib'), 'sub');
    git(path.join(repo, 'sub'), 'config', 'status.showUntrackedFiles', 'no');
    expect(state()?.dirty).toBe(false);
    edit('sub', 'new.txt');
    seenDirty();
    fs.mkdirSync(path.join(repo, 'cli'));
    expect(state(path.join(repo, 'cli'))?.dirty).toBe(true);
  });

  it('an untracked file under status.showUntrackedFiles=no in the user configuration', () => {
    addSubmodule(repo, makeRepo('lib'), 'sub');
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, '.gitconfig'), '[status]\n\tshowUntrackedFiles = no\n');
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_CONFIG_HOME', home);
    try {
      expect(state()?.dirty).toBe(false);
      edit('sub', 'new.txt');
      seenDirty();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a tracked edit in a nested submodule declared ignore=all', () => {
    const outer = makeRepo('outer');
    git(outer, ...GIT, 'submodule', '--quiet', 'add', makeRepo('inner'), 'nested');
    git(outer, 'config', '-f', '.gitmodules', 'submodule.nested.ignore', 'all');
    git(outer, 'add', '-A');
    git(outer, 'commit', '-q', '-m', 'nested');
    addSubmodule(repo, outer, 'sub');
    expect(state()?.dirty).toBe(false); // the nested one is not checked out yet
    git(repo, ...GIT, 'submodule', '--quiet', 'update', '--init', '--recursive');
    expect(state()?.dirty).toBe(false);
    edit('sub', 'nested', 'a.txt');
    seenDirty();
  });

  it('an assume-unchanged edit in an inactive submodule', () => {
    addSubmodule(repo, makeRepo('lib'), 'sub');
    git(repo, 'config', 'submodule.sub.active', 'false');
    expect(state()?.dirty).toBe(false);
    git(path.join(repo, 'sub'), 'update-index', '--assume-unchanged', 'a.txt');
    edit('sub', 'a.txt');
    seenDirty();
  });

  it('an assume-unchanged edit in a repository embedded without .gitmodules', () => {
    git(repo, 'clone', '-q', makeRepo('lib'), 'embedded');
    git(repo, '-c', 'advice.addEmbeddedRepo=false', 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'embedded');
    expect(state()?.dirty).toBe(false);
    git(path.join(repo, 'embedded'), 'update-index', '--assume-unchanged', 'a.txt');
    edit('embedded', 'a.txt');
    seenDirty();
  });

  it('a submodule that is not checked out stays clean until files appear in its directory', () => {
    addSubmodule(repo, makeRepo('lib'), 'sub');
    git(repo, 'submodule', '--quiet', 'deinit', '-f', 'sub');
    expect(state()?.dirty).toBe(false);
    edit('sub', 'stray.txt');
    seenDirty();
  });

  it('a clean submodule holding a file name that is not valid UTF-8 is clean', () => {
    const lib = makeRepo('lib');
    fs.writeFileSync(Buffer.concat([Buffer.from(`${lib}/`), Buffer.from([0x73, 0xe9])]), 'x');
    git(lib, 'add', '-A');
    git(lib, 'commit', '-q', '-m', 'latin1');
    addSubmodule(repo, lib, 'sub');
    expect(state()?.dirty).toBe(false);
  });

  it('a repository without submodules costs three git calls', () => {
    const bin = path.join(dir, 'bin');
    const calls = path.join(dir, 'calls');
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\necho x >> '${calls}'\nexec '${real}' "$@"\n`,
      {
        mode: 0o755,
      }
    );
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    try {
      expect(state()?.dirty).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(fs.readFileSync(calls, 'utf8')).toBe('x\n'.repeat(3));
  });

  it('a submodule probe past the budget is reported as a timeout, never as clean', () => {
    addSubmodule(repo, makeRepo('lib'), 'sub');
    expect(() => requireCleanSubmodules(repo, ['sub'], Date.now() - 1)).toThrow(
      expect.objectContaining({ message: 'git-timeout', probe: 'timeout' })
    );
  });

  it('a submodule git cannot answer for is dirty and probe-flagged', () => {
    addSubmodule(repo, makeRepo('lib'), 'sub');
    git(repo, 'config', 'submodule.sub.active', 'false');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // Its work tree is configured to be elsewhere: git would describe another directory.
    git(path.join(repo, 'sub'), 'config', 'core.worktree', makeRepo('elsewhere'));
    expect(state()).toMatchObject({ dirty: true, git_probe: 'error' });
    expect(String(stderr.mock.calls[0]?.[0])).toContain(path.join(repo, 'sub'));
  });
});

describe('mergeGitStates (#941)', () => {
  const s = { git_head: 'h', git_tree: 't', dirty: false };
  it('is clean only when both probes are clean and nothing moved', () => {
    expect(mergeGitStates(s, s)?.dirty).toBe(false);
    expect(mergeGitStates(s, { ...s, dirty: true })?.dirty).toBe(true);
    expect(mergeGitStates(s, { ...s, git_head: 'h2' })?.dirty).toBe(true);
    expect(mergeGitStates(s, { ...s, git_tree: 't2' })?.dirty).toBe(true);
    expect(mergeGitStates({ ...s, dirty: true }, s)?.dirty).toBe(true);
  });
  it('a failed after-probe marks the row dirty and probe-flagged; no before means no state', () => {
    expect(mergeGitStates(s, null)).toMatchObject({ dirty: true, git_probe: 'error' });
    expect(mergeGitStates(null, s)).toBeNull();
  });
});

describe('findLastOk (#941)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-lastok-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const row = (o: Partial<CapLogEntry>): CapLogEntry => ({
    timestamp: 't',
    capability: 'gate.batch',
    outcome: 'ok',
    exit_code: 0,
    duration_ms: 1,
    reason: null,
    signal: null,
    cwd: '/x',
    git_tree: 'T1',
    dirty: false,
    args: [],
    args_hash: hashCapArgs([]),
    ...o,
  });
  const write = (file: string, rows: unknown[], tail = '') =>
    fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n${tail}`);

  it('returns the latest clean ok row for the tree, never a dirty one', () => {
    const file = path.join(dir, 'caps.jsonl');
    write(
      file,
      [
        row({ timestamp: 'a' }),
        row({ timestamp: 'b' }),
        row({ timestamp: 'c', dirty: true }),
        row({ timestamp: 'd', outcome: 'task-failed' }),
        row({ timestamp: 'e', git_tree: 'T2' }),
        row({ timestamp: 'f', git_probe: 'timeout' }),
      ],
      'garbage\n'
    );
    expect(findLastOk('gate.batch', 'T1', [], file)?.timestamp).toBe('b');
    expect(findLastOk('gate.batch', 'T3', [], file)).toBeNull();
    expect(findLastOk('other', 'T1', [], file)).toBeNull();
    write(file, [row({ dirty: true })]);
    expect(findLastOk('gate.batch', 'T1', [], file)).toBeNull();
    expect(findLastOk('gate.batch', 'T1', [], path.join(dir, 'missing'))).toBeNull();
  });

  it('a run with different args never satisfies a lookup (--only smoke != full gate)', () => {
    const file = path.join(dir, 'caps.jsonl');
    const smoke = ['--only', 'smoke'];
    write(file, [
      row({ timestamp: 'smoke', args: smoke, args_hash: hashCapArgs(smoke) }),
      row({ timestamp: 'legacy', args_hash: undefined, args: undefined }),
    ]);
    expect(findLastOk('gate.batch', 'T1', [], file)).toBeNull();
    expect(findLastOk('gate.batch', 'T1', smoke, file)?.timestamp).toBe('smoke');
    expect(findLastOk('gate.batch', 'T1', ['--only', 'other'], file)).toBeNull();
  });

  it('matches only the same directory prefix and the same command hash', () => {
    const file = path.join(dir, 'caps.jsonl');
    write(file, [row({ git_prefix: 'cli/', command_hash: 'C1' })]);
    expect(
      findLastOk('gate.batch', 'T1', [], file, { prefix: 'cli/', commandHash: 'C1' })
    ).not.toBeNull();
    expect(findLastOk('gate.batch', 'T1', [], file, { prefix: '', commandHash: 'C1' })).toBeNull();
    expect(
      findLastOk('gate.batch', 'T1', [], file, { prefix: 'cli/', commandHash: 'C2' })
    ).toBeNull();
    write(file, [row({})]); // legacy row: no prefix / hash
    expect(findLastOk('gate.batch', 'T1', [], file, { prefix: '' })).toBeNull();
  });

  it('a recovered torn row is still rejected when dirty or run with other args', () => {
    const file = path.join(dir, 'caps.jsonl');
    const dirtyRow = JSON.stringify(row({ dirty: true }));
    const smoke = JSON.stringify(row({ args: ['x'], args_hash: hashCapArgs(['x']) }));
    fs.writeFileSync(file, `{"timestamp":"tor${dirtyRow}\n{"timestamp":"tor${smoke}\n`);
    expect(findLastOk('gate.batch', 'T1', [], file)).toBeNull();
  });

  it('tolerates a torn line mid-file, even one glued to the next row', () => {
    const file = path.join(dir, 'caps.jsonl');
    const good = JSON.stringify(row({ timestamp: 'good' }));
    fs.writeFileSync(
      file,
      `${JSON.stringify(row({ timestamp: 'older' }))}\n{"timestamp":"tor${good}\n{"timestamp":"half\n`
    );
    expect(findLastOk('gate.batch', 'T1', [], file)?.timestamp).toBe('good');
  });

  it('a non-ENOENT read error throws instead of pretending "no match"', () => {
    expect(() => findLastOk('gate.batch', 'T1', [], dir)).toThrow();
  });
});

describe('cap CLI wiring (#941)', () => {
  const cliPath = path.resolve(__dirname, '../../src/cli.ts');
  const tsxBin = path.resolve(__dirname, '../../../node_modules/.bin/tsx');
  let repo: string;
  let home: string;
  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-cli-repo-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-cli-home-'));
    fs.mkdirSync(path.join(repo, '.dossier', 'automation'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.dossier', 'automation', 'manifest.yaml'),
      [
        'capabilities:',
        '  gate.test:',
        '    command: node -e "process.exit(0)" --',
        '    lifecycle: active',
        '',
      ].join('\n')
    );
    initRepo(repo);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'manifest');
  });
  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const cli = (args: string[], env: Record<string, string> = {}, cwd: string = repo) =>
    spawnSync(tsxBin, [cliPath, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 45_000,
      env: { ...process.env, HOME: home, ...env },
    });
  const tree = () => git(repo, 'rev-parse', 'HEAD^{tree}');

  it(
    'records git fields + args; last-ok matches only the same args; distinct exit codes',
    {
      timeout: 120_000,
    },
    () => {
      const runRes = cli(['cap', 'run', 'gate.test', '--', '--only', 'smoke']);
      expect(runRes.status).toBe(0);
      const lines = fs
        .readFileSync(path.join(home, '.dossier', 'caps.jsonl'), 'utf8')
        .trim()
        .split('\n');
      const logged = JSON.parse(lines[lines.length - 1]);
      expect(logged).toMatchObject({
        capability: 'gate.test',
        git_tree: tree(),
        git_head: git(repo, 'rev-parse', 'HEAD'),
        dirty: false,
        args: ['--only', 'smoke'],
        args_hash: hashCapArgs(['--only', 'smoke']),
      });

      const hit = cli(['cap', 'last-ok', 'gate.test', '--tree', tree(), '--', '--only', 'smoke']);
      expect(hit.status).toBe(0);
      expect(JSON.parse(hit.stdout).capability).toBe('gate.test');

      const full = cli(['cap', 'last-ok', 'gate.test', '--tree', tree()]);
      expect(full.status).toBe(1);
      expect(full.stdout).toBe('');

      expect(cli(['cap', 'last-ok', 'gate.test', '--tree', 'nothex']).status).toBe(2);

      const cfgDir = path.join(home, '.dossier');
      fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ auditLog: false }));
      expect(cli(['cap', 'last-ok', 'gate.test', '--tree', tree()]).status).toBe(3);
    }
  );

  it(
    'the run directory is part of the key: a pass from sub/ never satisfies last-ok from the root; --here works',
    {
      timeout: 120_000,
    },
    () => {
      const sub = path.join(repo, 'sub');
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, 'f.txt'), 'x');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'sub');
      expect(cli(['cap', 'run', 'gate.test'], {}, sub).status).toBe(0);
      expect(cli(['cap', 'last-ok', 'gate.test', '--tree', tree()]).status).toBe(1); // from root
      expect(cli(['cap', 'last-ok', 'gate.test', '--tree', tree()], {}, sub).status).toBe(0);
      expect(cli(['cap', 'last-ok', 'gate.test', '--here'], {}, sub).status).toBe(0);
      expect(cli(['cap', 'last-ok', 'gate.test', '--here']).status).toBe(1);
      fs.writeFileSync(path.join(sub, 'dirty.txt'), 'x');
      expect(cli(['cap', 'last-ok', 'gate.test', '--here'], {}, sub).status).toBe(1); // dirty tree
    }
  );

  it('accepts 64-hex trees syntactically and rejects other lengths', () => {
    expect(cli(['cap', 'last-ok', 'gate.test', '--tree', 'a'.repeat(64)]).status).toBe(1);
    expect(cli(['cap', 'last-ok', 'gate.test', '--tree', 'a'.repeat(50)]).status).toBe(2);
  });

  it('a run that dirties the tree is recorded dirty and never reused', { timeout: 60_000 }, () => {
    fs.writeFileSync(
      path.join(repo, '.dossier', 'automation', 'manifest.yaml'),
      [
        'capabilities:',
        '  gate.test:',
        "    command: node -e \"require('fs').writeFileSync('side-effect','x')\"",
        '    lifecycle: active',
        '',
      ].join('\n')
    );
    git(repo, 'commit', '-qam', 'mutating gate');
    expect(cli(['cap', 'run', 'gate.test']).status).toBe(0);
    const row = JSON.parse(
      fs
        .readFileSync(path.join(home, '.dossier', 'caps.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .pop() as string
    );
    expect(row.dirty).toBe(true);
    expect(cli(['cap', 'last-ok', 'gate.test', '--tree', tree()]).status).toBe(1);
  });
});
