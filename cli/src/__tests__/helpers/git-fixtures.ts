/** Real git repositories for the tests of the worktree probes (#1303, #1312). */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CONFIG = ['user.name=t', 'user.email=t@t', 'protocol.file.allow=always'];

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', [...CONFIG.flatMap((setting) => ['-c', setting]), ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

/** A repository at `dir` (created when missing) with `a.txt` committed. */
export function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'i');
  return dir;
}

export function addSubmodule(parent: string, source: string, name: string): void {
  git(parent, 'submodule', '--quiet', 'add', source, name);
  git(parent, 'commit', '-q', '-m', name);
}

/** `<repo>/sub/nested`, checked out, with `sub` declaring `nested` as `ignore = all`. */
export function addNestedIgnoredSubmodule(repo: string, scratch: string): void {
  const outer = initRepo(path.join(scratch, 'outer'));
  git(outer, 'submodule', '--quiet', 'add', initRepo(path.join(scratch, 'inner')), 'nested');
  git(outer, 'config', '-f', '.gitmodules', 'submodule.nested.ignore', 'all');
  git(outer, 'add', '-A');
  git(outer, 'commit', '-q', '-m', 'nested');
  addSubmodule(repo, outer, 'sub');
  git(repo, 'submodule', '--quiet', 'update', '--init', '--recursive');
}

/** Commit, as a gitlink without `.gitmodules`, a repository whose name is not valid UTF-8. */
export function embedUndecodableRepo(repo: string, source: string): void {
  git(repo, 'clone', '-q', source, 'plain');
  const target = Buffer.concat([Buffer.from(`${repo}/`), Buffer.from([0x73, 0xe9])]);
  fs.renameSync(path.join(repo, 'plain'), target);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'embedded');
}

/** Leave the submodule at `dir` with a `.git` but no commit, index entries or files. */
export function emptyOnUnbornBranch(dir: string): void {
  git(dir, 'checkout', '-q', '--orphan', 'unborn');
  git(dir, 'rm', '-rfq', '.');
}
