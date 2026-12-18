import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLEAN_TREE, readGateIdentity } from '../gate-identity';

const CAP = 'typecheck.run';

describe('gate identity (#1303)', () => {
  let dir: string;

  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const manifest = (command: string) =>
    write(
      '.dossier/automation/manifest.yaml',
      `version: 1\ncapabilities:\n  ${CAP}:\n    command: ${command}\n    lifecycle: active\n`
    );
  const read = () => readGateIdentity(CAP, dir);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-identity-'));
    git('init', '-q');
    write('a.txt', 'one\n');
    write('.gitignore', 'ignored/\n');
    manifest('make typecheck');
    git('add', '-A');
    git('commit', '-qm', 'x');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('a clean worktree is stable, and ignored files do not disturb it', () => {
    const first = read();
    expect(first).toMatchObject({ head: git('rev-parse', 'HEAD').trim(), tree: CLEAN_TREE });
    expect(first.capability_hash).toMatch(/^[0-9a-f]{64}$/);
    write('ignored/out.js', 'x');
    expect(read()).toEqual(first);
  });

  it('every kind of uncommitted change gives a different fingerprint', () => {
    const seen = new Set([read().tree]);
    const expectNew = (label: string) => {
      const { tree } = read();
      expect(tree, label).toMatch(/^[0-9a-f]{64}$/);
      expect(seen.has(tree), label).toBe(false);
      seen.add(tree);
      expect(read().tree, `${label} is stable`).toBe(tree);
    };
    write('a.txt', 'two\n');
    expectNew('tracked edit');
    write('a.txt', 'six\n');
    expectNew('second edit of the same size');
    write('new file.txt', 'one');
    expectNew('untracked file');
    write('new file.txt', 'two');
    expectNew('untracked content, same size');
    fs.symlinkSync('a.txt', path.join(dir, 'link'));
    expectNew('untracked symlink');
    git('add', 'new file.txt');
    expectNew('staged');
    fs.rmSync(path.join(dir, 'a.txt'));
    expectNew('deletion');
  });

  it('a change seen from a subdirectory covers the whole worktree', () => {
    fs.mkdirSync(path.join(dir, 'ignored'));
    write('a.txt', 'two\n');
    expect(readGateIdentity(CAP, path.join(dir, 'ignored')).tree).toBe(read().tree);
  });

  it('is unknown when git cannot be asked to tell the truth', () => {
    git('update-index', '--assume-unchanged', 'a.txt');
    write('a.txt', 'hidden edit\n');
    expect(read().tree).toBeNull();
    git('update-index', '--no-assume-unchanged', 'a.txt');
    expect(read().tree).not.toBeNull();
    git('update-index', '--skip-worktree', 'a.txt');
    expect(read().tree).toBeNull();
  });

  it('is unknown for an untracked nested repository', () => {
    fs.mkdirSync(path.join(dir, 'nested'));
    execFileSync('git', ['init', '-q'], { cwd: path.join(dir, 'nested') });
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x'],
      { cwd: path.join(dir, 'nested') }
    );
    expect(read().tree).toBeNull();
  });

  it('the command hash follows the manifest entry; no entry or a broken manifest is unknown', () => {
    const before = read().capability_hash;
    manifest('make typecheck-fast');
    expect(read().capability_hash).not.toBe(before);
    expect(readGateIdentity('test.focused', dir).capability_hash).toBeNull();
    write('.dossier/automation/manifest.yaml', 'capabilities: [');
    expect(read().capability_hash).toBeNull();
  });

  it('outside a git repository everything about the code is unknown', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-identity-none-'));
    try {
      expect(readGateIdentity(CAP, bare)).toEqual({
        head: null,
        tree: null,
        capability_hash: null,
        treeUnknown: 'git-failed',
      });
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  it('covers the index flags of a submodule, and a dirty submodule is unknown', () => {
    const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-identity-sub-'));
    try {
      const sub = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: lib });
      sub('init', '-q');
      fs.writeFileSync(path.join(lib, 's.txt'), 'one\n');
      sub('add', '-A');
      sub('commit', '-qm', 'x');
      git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'sub');
      git('commit', '-qm', 'sub');
      expect(read().tree).toBe(CLEAN_TREE);
      write('sub/s.txt', 'two\n');
      expect(read()).toMatchObject({ tree: null, treeUnknown: 'dirty-submodule' });
      execFileSync('git', ['update-index', '--assume-unchanged', 's.txt'], {
        cwd: path.join(dir, 'sub'),
      });
      expect(read()).toMatchObject({ tree: null, treeUnknown: 'hidden-index-flags' });
    } finally {
      fs.rmSync(lib, { recursive: true, force: true });
    }
  });

  describe('submodules whose settings hide a change', () => {
    let lib: string;
    const GIT = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always'];
    const at = (cwd: string, ...args: string[]) => execFileSync('git', [...GIT, ...args], { cwd });
    const makeRepo = (name: string) => {
      const repo = path.join(lib, name);
      fs.mkdirSync(repo);
      at(repo, 'init', '-q');
      fs.writeFileSync(path.join(repo, 's.txt'), 'one\n');
      at(repo, 'add', '-A');
      at(repo, 'commit', '-qm', 'x');
      return repo;
    };
    beforeEach(() => {
      lib = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-identity-subs-'));
    });
    afterEach(() => fs.rmSync(lib, { recursive: true, force: true }));

    it('an untracked file under status.showUntrackedFiles=no', () => {
      at(dir, 'submodule', '--quiet', 'add', makeRepo('a'), 'sub');
      at(dir, 'commit', '-qm', 'sub');
      at(path.join(dir, 'sub'), 'config', 'status.showUntrackedFiles', 'no');
      expect(read().tree).toBe(CLEAN_TREE);
      write('sub/new.txt', 'x');
      expect(read()).toMatchObject({ tree: null, treeUnknown: 'dirty-submodule' });
    });

    it('a nested submodule declared ignore=all', () => {
      const inner = makeRepo('inner');
      const outer = makeRepo('outer');
      at(outer, 'submodule', '--quiet', 'add', inner, 'nested');
      at(outer, 'config', '-f', '.gitmodules', 'submodule.nested.ignore', 'all');
      at(outer, 'add', '-A');
      at(outer, 'commit', '-qm', 'nested');
      at(dir, 'submodule', '--quiet', 'add', outer, 'sub');
      at(dir, 'submodule', '--quiet', 'update', '--init', '--recursive');
      at(dir, 'commit', '-qm', 'sub');
      expect(read().tree).toBe(CLEAN_TREE);
      write('sub/nested/s.txt', 'two\n');
      expect(read()).toMatchObject({ tree: null, treeUnknown: 'dirty-submodule' });
    });

    it('an assume-unchanged file in an inactive submodule', () => {
      at(dir, 'submodule', '--quiet', 'add', makeRepo('a'), 'sub');
      at(dir, 'commit', '-qm', 'sub');
      at(dir, 'config', 'submodule.sub.active', 'false');
      expect(read().tree).toBe(CLEAN_TREE);
      at(path.join(dir, 'sub'), 'update-index', '--assume-unchanged', 's.txt');
      write('sub/s.txt', 'two\n');
      expect(read()).toMatchObject({ tree: null, treeUnknown: 'hidden-index-flags' });
    });

    it('a submodule whose name is not valid UTF-8 is never taken for clean', () => {
      const name = Buffer.from([0x73, 0xe9]);
      const target = Buffer.concat([Buffer.from(`${dir}/`), name]);
      at(dir, 'clone', '-q', makeRepo('a'), 'plain');
      fs.renameSync(path.join(dir, 'plain'), target);
      at(dir, 'add', '-A');
      at(dir, 'commit', '-qm', 'embedded');
      expect(read()).toMatchObject({ tree: null, treeUnknown: 'undecodable-path' });
    });

    it('a nested submodule that is not checked out is a known state', () => {
      const outer = makeRepo('outer');
      at(outer, 'submodule', '--quiet', 'add', makeRepo('inner'), 'nested');
      at(outer, 'commit', '-qm', 'nested');
      at(dir, 'submodule', '--quiet', 'add', outer, 'sub');
      at(dir, 'commit', '-qm', 'sub');
      const without = read().tree;
      expect(without).toMatch(/^[0-9a-f]{64}$/);
      expect(read().tree).toBe(without);
      write('a.txt', 'two\n');
      expect(read().tree).not.toBe(without);
      write('a.txt', 'one\n');
      at(dir, 'submodule', '--quiet', 'update', '--init', '--recursive');
      expect(read().tree).toBe(CLEAN_TREE);
    });

    it('checking a submodule out, or removing its checkout, changes the state', () => {
      at(dir, 'submodule', '--quiet', 'add', makeRepo('a'), 'sub');
      at(dir, 'commit', '-qm', 'sub');
      expect(read().tree).toBe(CLEAN_TREE);
      at(dir, 'submodule', '--quiet', 'deinit', '-f', 'sub');
      const without = read().tree;
      expect(without).toMatch(/^[0-9a-f]{64}$/);
      expect(read().tree).toBe(without);
      at(dir, 'submodule', '--quiet', 'update', '--init');
      expect(read().tree).toBe(CLEAN_TREE);
    });
  });

  it('a stash shown by the user configuration does not make the state unknown', () => {
    git('update-ref', '--create-reflog', 'refs/stash', 'HEAD');
    git('config', 'status.showStash', 'true');
    expect(read().tree).toBe(CLEAN_TREE);
  });

  it('a mode change is seen even with core.fileMode=false', () => {
    git('config', 'core.fileMode', 'false');
    const before = read().tree;
    fs.chmodSync(path.join(dir, 'a.txt'), 0o755);
    expect(read().tree).not.toBe(before);
  });

  it('hashes the bytes on disk, not what git normalizes them to', () => {
    write('.gitattributes', '* text=auto\n');
    git('add', '-A');
    git('commit', '-qm', 'attrs');
    write('a.txt', 'two\nthree\n');
    const lf = read().tree;
    write('a.txt', 'two\r\nthree\r\n');
    expect(read().tree).not.toBe(lf);
  });

  it('a rename is tracked by its new path', () => {
    git('mv', 'a.txt', 'b c.txt');
    const renamed = read().tree;
    expect(renamed).toMatch(/^[0-9a-f]{64}$/);
    write('b c.txt', 'two\n');
    expect(read().tree).not.toBe(renamed);
  });

  it('ignores inherited GIT_* variables that point at another repository', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-identity-other-'));
    const before = read();
    try {
      execFileSync('git', ['init', '-q'], { cwd: other });
      process.env.GIT_DIR = path.join(other, '.git');
      process.env.GIT_WORK_TREE = other;
      expect(read()).toEqual(before);
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
