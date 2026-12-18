import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncIntegrationWorktree } from '../integration-sync';
import { createExecFn } from '../project';

const BRANCH = 'batch/b1-20261218';

describe('#1308 syncIntegrationWorktree (real git)', () => {
  let root: string;
  let worktree: string;
  let other: string;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const commit = (cwd: string, file: string): string => {
    fs.writeFileSync(path.join(cwd, file), `${file}\n`);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', `add ${file}`);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const identify = (cwd: string): void => {
    git(cwd, 'config', 'user.email', 'sched@test');
    git(cwd, 'config', 'user.name', 'sched test');
  };
  const sync = () =>
    syncIntegrationWorktree(createExecFn(30_000), { id: 'b1', worktree, branch: BRANCH });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-sync-'));
    const bare = path.join(root, 'origin.git');
    worktree = path.join(root, 'integration');
    other = path.join(root, 'other');
    git(root, 'init', '--bare', `--initial-branch=${BRANCH}`, bare);
    git(root, 'clone', bare, worktree);
    identify(worktree);
    git(worktree, 'checkout', '-B', BRANCH);
    commit(worktree, 'member');
    git(worktree, 'push', '-u', 'origin', BRANCH);
    git(root, 'clone', bare, other);
    identify(other);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('fast-forwards to a fix pushed from another checkout', () => {
    const fix = commit(other, 'fix');
    git(other, 'push');
    expect(sync()).toEqual({ head: fix, fastForwarded: true, originChecked: true });
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(fix);
    expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
  });

  it('leaves an up-to-date worktree, and one with an unpushed fix, where they are', () => {
    const head = git(worktree, 'rev-parse', 'HEAD');
    expect(sync()).toEqual({ head, fastForwarded: false, originChecked: true });
    const fix = commit(worktree, 'local-fix');
    expect(sync()).toEqual({ head: fix, fastForwarded: false, originChecked: true });
  });

  it('refuses uncommitted tracked changes without touching them; untracked files are fine', () => {
    fs.writeFileSync(path.join(worktree, 'gate.log'), 'noise\n');
    expect(sync().fastForwarded).toBe(false);
    fs.writeFileSync(path.join(worktree, 'member'), 'uncommitted fix\n');
    expect(() => sync()).toThrow(/uncommitted changes/);
    expect(fs.readFileSync(path.join(worktree, 'member'), 'utf8')).toBe('uncommitted fix\n');
  });

  it('refuses a diverged branch and leaves the worktree head alone', () => {
    commit(other, 'remote-fix');
    git(other, 'push');
    const local = commit(worktree, 'local-fix');
    expect(() => sync()).toThrow(/have diverged/);
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(local);
  });

  it('refuses another branch or a detached HEAD', () => {
    git(worktree, 'checkout', '-b', 'scratch');
    expect(() => sync()).toThrow(/is on 'scratch', not batch\/b1-20261218/);
    git(worktree, 'checkout', '--detach');
    expect(() => sync()).toThrow(/a detached HEAD/);
  });

  it('falls back to the local head, and says so, when origin cannot be fetched', () => {
    git(worktree, 'remote', 'set-url', 'origin', path.join(root, 'gone.git'));
    expect(sync()).toEqual({
      head: git(worktree, 'rev-parse', 'HEAD'),
      fastForwarded: false,
      originChecked: false,
    });
  });
});
