import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLEAN_TREE, knownIdentityChange, readGateIdentity } from '../gate-identity';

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
    expect(first.command_hash).toMatch(/^[0-9a-f]{64}$/);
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
    const before = read().command_hash;
    manifest('make typecheck-fast');
    expect(read().command_hash).not.toBe(before);
    expect(readGateIdentity('test.focused', dir).command_hash).toBeNull();
    write('.dossier/automation/manifest.yaml', 'capabilities: [');
    expect(read().command_hash).toBeNull();
  });

  it('outside a git repository everything about the code is unknown', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-identity-none-'));
    try {
      expect(readGateIdentity(CAP, bare)).toEqual({ head: null, tree: null, command_hash: null });
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  it('knownIdentityChange: HEAD must be known; other unknown parts are not a difference', () => {
    const id = { head: 'h', tree: 't', command_hash: 'c' };
    expect(knownIdentityChange(id, id)).toBeNull();
    expect(knownIdentityChange(id, { ...id, head: 'x' })).toBe('head-changed');
    expect(knownIdentityChange({ ...id, head: null }, { ...id, head: null })).toBe('head-unknown');
    expect(knownIdentityChange(id, { ...id, tree: 'x' })).toBe('tree-changed');
    expect(knownIdentityChange(id, { ...id, command_hash: 'x' })).toBe('command-changed');
    expect(knownIdentityChange(id, { ...id, tree: null, command_hash: null })).toBeNull();
  });
});
