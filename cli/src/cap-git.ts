/**
 * Git state of a capability run's working directory (#941).
 *
 * `caps.jsonl` rows record what was verified: the HEAD commit, its tree, and
 * whether the working tree was dirty. A dirty run's verdict describes code
 * that was never committed, so `cap last-ok` refuses to reuse it.
 *
 * The probe is deliberately paranoid: it must not be fooled by repo/user git
 * config (`status.showUntrackedFiles=no`, submodule ignore), by index flags
 * that hide edits (`--assume-unchanged`, `--skip-worktree`), by either of those
 * inside a submodule (#1312), or by an inherited
 * `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` pointing elsewhere. When the probe
 * itself fails it says so (`git_probe`) and reports dirty — an unknown tree is
 * never a reusable one.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface CapGitState {
  git_head: string;
  git_tree: string;
  /** `git rev-parse --show-prefix`: where in the repo the run happened ('' = root, else `sub/dir/`). */
  git_prefix: string;
  dirty: boolean;
  /** Set when the probe timed out or errored mid-way; `dirty` is then forced true. */
  git_probe?: 'timeout' | 'error';
}

/** Total wall-clock budget for one probe (all git calls together). */
export const GIT_PROBE_BUDGET_MS = 10_000;

/** GIT_* vars redirect git at another repo/index; the probe must see `cwd`'s own. */
function probeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_')) env[k] = v;
  }
  return env;
}

/** Overrides of repo/user settings that would hide a change from the probe, or add noise to it. */
const GIT_CONFIG = [
  'core.fsmonitor=false',
  'core.fileMode=true',
  'core.trustctime=true',
  'core.checkStat=default',
  'status.showStash=false',
];

type GitResult =
  | { ok: true; stdout: string }
  | { ok: false; kind: 'timeout' | 'error' | 'exit'; detail: string };

/** One hardened read-only git call in `cwd`; also used by `gate-identity.ts` (#1303). */
export function git(cwd: string, args: string[], deadline: number): GitResult {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { ok: false, kind: 'timeout', detail: 'probe budget exhausted' };
  const res = spawnSync(
    'git',
    ['--no-optional-locks', ...GIT_CONFIG.flatMap((setting) => ['-c', setting]), ...args],
    {
      cwd,
      env: probeEnv(),
      encoding: 'utf8',
      timeout: remaining,
      maxBuffer: 256 * 1024 * 1024,
    }
  );
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      kind: code === 'ETIMEDOUT' ? 'timeout' : 'error',
      detail: res.error.message,
    };
  }
  if (res.status !== 0) {
    const how = res.signal ? `killed by ${res.signal}` : `exit ${res.status}`;
    return { ok: false, kind: 'exit', detail: (res.stderr ?? '').trim() || how };
  }
  return { ok: true, stdout: res.stdout ?? '' };
}

/** A clean repository prints nothing for these, whatever its own settings hide. */
const STATUS_ARGS = [
  'status',
  '--porcelain',
  '--untracked-files=normal',
  '--ignore-submodules=none',
];

/** Control characters: a path in a probe message comes from the repository. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is this regex's job
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** `ls-files -v` tags: lowercase = assume-unchanged, `S`/`s` = skip-worktree. */
export function hasHiddenIndexFlags(lsFilesV: string): boolean {
  return lsFilesV.split('\0').some((entry) => /^[a-zS]/.test(entry));
}

/** A worktree is not known to be clean; the message is a short cause slug. */
export class TreeUnknown extends Error {
  constructor(
    slug: string,
    /** Set when git could not answer; unset when the tree is simply not known to be clean. */
    readonly probe?: 'timeout' | 'error',
    readonly detail: string = slug
  ) {
    super(slug);
  }
}

/** `git` for callers that cannot go on without the answer. */
export function probe(cwd: string, args: string[], deadline: number): string {
  const r = git(cwd, args, deadline);
  if (r.ok) return r.stdout;
  const detail = `${cwd}: git ${args.find((arg) => !arg.startsWith('-'))}: ${r.detail}`;
  if (r.kind === 'timeout') throw new TreeUnknown('git-timeout', 'timeout', detail);
  throw new TreeUnknown('git-failed', 'error', detail);
}

export function topLevel(cwd: string, deadline: number): string {
  return probe(cwd, ['rev-parse', '--show-toplevel'], deadline).replace(/\n$/, '');
}

export interface Submodule {
  path: string;
  /** The commit the enclosing repository's index records for it. */
  commit: string;
}

/** The submodules in the output of `ls-files -v -s -z`. */
export function listSubmodules(index: string): Submodule[] {
  return index.split('\0').flatMap((entry) => {
    const match = /^\S 160000 (\S+) [^\t]*\t(.+)$/s.exec(entry);
    return match ? [{ commit: match[1], path: match[2] }] : [];
  });
}

/**
 * Throws unless every checked-out submodule in `submodules` is clean, to any
 * depth. Each is probed on its own: the flags given to the outer `git status`
 * do not reach the one git runs inside a submodule, so its settings could hide
 * a change. Returns the submodules at any depth that are not checked out —
 * `git status` does not say.
 */
export function requireCleanSubmodules(
  root: string,
  submodules: Submodule[],
  deadline: number
): string[] {
  const absent: string[] = [];
  for (const { path: name, commit } of submodules) {
    const dir = path.join(root, name);
    // Decoded lossily, the name would be looked up as another directory.
    if (name.includes('\uFFFD')) {
      throw new TreeUnknown('undecodable-path', 'error', `${dir}: path is not valid UTF-8`);
    }
    if (!fs.existsSync(path.join(dir, '.git'))) {
      // Git leaves an empty directory for a submodule that is not checked out.
      if (!fs.existsSync(dir) || fs.readdirSync(dir).length > 0) {
        const detail = `${dir}: not a checked-out submodule, nor the empty directory git leaves`;
        throw new TreeUnknown('dirty-submodule', undefined, detail);
      }
      absent.push(name);
      continue;
    }
    const ids = probe(dir, ['rev-parse', '--show-toplevel', 'HEAD'], deadline).trimEnd();
    const split = ids.lastIndexOf('\n');
    // A broken `.git` makes git answer for the enclosing repository instead.
    if (fs.realpathSync.native(ids.slice(0, split)) !== fs.realpathSync.native(dir)) {
      throw new TreeUnknown('git-failed', 'error', `${dir}: git answers for another directory`);
    }
    // The outer `git status` says nothing when a submodule's HEAD has no commit.
    if (ids.slice(split + 1) !== commit) {
      const detail = `${dir}: not at the recorded commit ${commit}`;
      throw new TreeUnknown('dirty-submodule', undefined, detail);
    }
    const index = probe(dir, ['ls-files', '-v', '-s', '-z'], deadline);
    if (hasHiddenIndexFlags(index)) {
      const detail = `${dir}: files marked assume-unchanged or skip-worktree`;
      throw new TreeUnknown('hidden-index-flags', undefined, detail);
    }
    const nested = requireCleanSubmodules(dir, listSubmodules(index), deadline);
    absent.push(...nested.map((inner) => `${name}/${inner}`));
    // A replace ref would let other content pass for the recorded commit's.
    if (probe(dir, ['--no-replace-objects', ...STATUS_ARGS], deadline) !== '') {
      throw new TreeUnknown('dirty-submodule', undefined, `${dir}: uncommitted changes`);
    }
  }
  return absent;
}

/**
 * Null when `cwd` is not inside a git work tree, has no commit yet, or git is
 * not installed. A probe that fails after the repo was recognised returns the
 * head/tree it has with `dirty: true` and `git_probe` set (plus a stderr note).
 */
export function captureGitState(cwd: string): CapGitState | null {
  const deadline = Date.now() + GIT_PROBE_BUDGET_MS;
  const ids = git(
    cwd,
    ['rev-parse', '--is-inside-work-tree', 'HEAD', 'HEAD^{tree}', '--show-prefix'],
    deadline
  );
  if (!ids.ok) {
    if (ids.kind === 'exit') return null;
    if (ids.kind === 'error') return null; // git missing / not spawnable
    process.stderr.write(`cap: git probe ${ids.kind}: ${ids.detail}\n`);
    return null;
  }
  const [inside, git_head, git_tree, git_prefix = ''] = ids.stdout.replace(/\n$/, '').split('\n');
  if (inside !== 'true' || !git_head || !git_tree) return null;

  const warn = (message: string) => {
    const shown = message.replace(CONTROL_CHARS_RE, '?');
    process.stderr.write(`cap: ${shown} — treating the tree as dirty\n`);
  };
  const fail = (r: { kind: string; detail: string }): CapGitState => {
    const git_probe = r.kind === 'timeout' ? 'timeout' : 'error';
    warn(`git dirty check ${git_probe}: ${r.detail}`);
    return { git_head, git_tree, git_prefix, dirty: true, git_probe };
  };

  const status = git(cwd, STATUS_ARGS, deadline);
  if (!status.ok) return fail(status);
  if (status.stdout.length > 0) return { git_head, git_tree, git_prefix, dirty: true };

  const index = git(cwd, ['ls-files', '-v', '-s', '-z', '--full-name', '--', ':/'], deadline);
  if (!index.ok) return fail(index);
  if (hasHiddenIndexFlags(index.stdout)) return { git_head, git_tree, git_prefix, dirty: true };

  const submodules = listSubmodules(index.stdout);
  if (submodules.length > 0) {
    try {
      requireCleanSubmodules(topLevel(cwd, deadline), submodules, deadline);
    } catch (err) {
      if (!(err instanceof TreeUnknown)) return fail({ kind: 'error', detail: String(err) });
      if (err.probe) return fail({ kind: err.probe, detail: err.detail });
      warn(`submodule change that git status does not show: ${err.detail}`);
      return { git_head, git_tree, git_prefix, dirty: true };
    }
  }
  return { git_head, git_tree, git_prefix, dirty: false };
}

/**
 * Combine the probes taken before and after a run: the row describes the tree
 * the run STARTED on, and is dirty if either probe was, or if the run moved
 * HEAD or changed the tree under test.
 */
export function mergeGitStates(
  before: CapGitState | null,
  after: CapGitState | null
): CapGitState | null {
  if (!before) return null;
  if (!after) return { ...before, dirty: true, git_probe: before.git_probe ?? 'error' };
  const moved = before.git_head !== after.git_head || before.git_tree !== after.git_tree;
  const probe = before.git_probe ?? after.git_probe;
  return {
    git_head: before.git_head,
    git_tree: before.git_tree,
    git_prefix: before.git_prefix,
    dirty: before.dirty || after.dirty || moved,
    ...(probe ? { git_probe: probe } : {}),
  };
}
