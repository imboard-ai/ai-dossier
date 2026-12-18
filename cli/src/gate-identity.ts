/**
 * What a gate run judged (#1303): the commit, the uncommitted state of the
 * worktree, and the capability's declaration. A recorded result speaks only for
 * an identical identity. Every part that cannot be established is `null`.
 *
 * Not covered: git-ignored files (`node_modules`, build output, `.env`),
 * anything outside the worktree, a rewrite that git itself treats as no change
 * (line endings under `text=auto`, a lossy clean filter), and a change that was
 * made and undone while the gate ran. Recorded results also expire for that
 * reason.
 */

import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GateIdentity } from '@ai-dossier/sched';
import { git, hasHiddenIndexFlags } from './cap-git';
import { loadCapabilityManifest } from './capability';

/** Total budget for one identity (all its git calls together). */
const IDENTITY_BUDGET_MS = 30_000;
/** Caps on the changed and untracked files that get hashed; past them the state is unknown. */
const MAX_CHANGED_FILES = 2_000;
const MAX_CHANGED_BYTES = 64 * 1024 * 1024;
/** {@link GateIdentity.tree} of a worktree with nothing uncommitted. */
export const CLEAN_TREE = 'clean';

/** The identity without the caller's batch variables, plus why `tree` is null when it is. */
export interface WorktreeIdentity extends Omit<GateIdentity, 'context_hash'> {
  treeUnknown?: string;
}

/** The uncommitted state cannot be established; the message is a short cause slug. */
class TreeUnknown extends Error {}

function probe(cwd: string, args: string[], deadline: number): string {
  const r = git(cwd, args, deadline);
  if (!r.ok) throw new TreeUnknown(r.kind === 'timeout' ? 'git-timeout' : 'git-failed');
  // A name that is not valid UTF-8 was decoded lossily: it would be looked up as another file.
  if (r.stdout.includes('\uFFFD')) throw new TreeUnknown('undecodable-path');
  return r.stdout;
}

/** Paths of `git status --porcelain=v2 -z`, and whether each may be missing from disk. */
function changedPaths(status: string): Array<{ file: string; deletable: boolean }> {
  const out: Array<{ file: string; deletable: boolean }> = [];
  const entries = status.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === '') continue;
    if (entry.startsWith('? ')) {
      out.push({ file: entry.slice(2), deletable: false });
      continue;
    }
    // `1 XY sub mH mI mW hH hI path`; `2` adds a score field, and the old path as the next entry.
    const fields = entry.split(' ');
    const pathField = fields[0] === '1' ? 8 : fields[0] === '2' ? 9 : null;
    if (pathField === null) throw new TreeUnknown('unmerged');
    // A changed submodule's own content is not listed here.
    if (fields[2].startsWith('S')) throw new TreeUnknown('dirty-submodule');
    out.push({ file: fields.slice(pathField).join(' '), deletable: fields[1].includes('D') });
    if (pathField === 9) i++;
  }
  return out;
}

/** Hash the bytes on disk — what the gate reads — of every changed or untracked file. */
function hashFiles(root: string, files: ReturnType<typeof changedPaths>, hash: Hash): void {
  if (files.length > MAX_CHANGED_FILES) throw new TreeUnknown('too-many-changes');
  let bytes = 0;
  for (const { file, deletable } of files) {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (stat === undefined) {
      if (!deletable) throw new TreeUnknown('unreadable-file');
      hash.update(`${file}\0absent\0`);
      continue;
    }
    let content: Buffer;
    if (stat.isSymbolicLink()) content = fs.readlinkSync(full, { encoding: 'buffer' });
    else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > MAX_CHANGED_BYTES) throw new TreeUnknown('too-many-changes');
      content = fs.readFileSync(full);
    } else throw new TreeUnknown('nested-repository-or-special-file');
    hash.update(`${file}\0${stat.mode}\0${content.length}\0`).update(content);
  }
}

interface RepoState {
  /** `git status --porcelain=v2 -z`; empty when nothing is uncommitted. */
  status: string;
  /** Submodules at any depth that are not checked out — `git status` does not say. */
  absent: string[];
}

/**
 * The uncommitted state of the repository at `root`. Throws unless every
 * checked-out submodule is clean, to any depth. Each is probed on its own: the
 * flags given to the outer `git status` do not reach the one git runs inside a
 * submodule, so its settings could hide a change.
 */
function repoState(root: string, deadline: number): RepoState {
  const index = probe(root, ['ls-files', '-v', '-s', '-z'], deadline);
  if (hasHiddenIndexFlags(index)) throw new TreeUnknown('hidden-index-flags');
  const absent: string[] = [];
  for (const entry of index.split('\0')) {
    const name = /^\S 160000 [^\t]*\t(.+)$/s.exec(entry)?.[1];
    if (name === undefined) continue;
    const dir = path.join(root, name);
    if (!fs.existsSync(path.join(dir, '.git'))) {
      // Git leaves an empty directory for a submodule that is not checked out.
      if (!fs.existsSync(dir) || fs.readdirSync(dir).length > 0) {
        throw new TreeUnknown('dirty-submodule');
      }
      absent.push(name);
      continue;
    }
    // A broken `.git` makes git answer for the enclosing repository instead.
    if (topLevel(dir, deadline) !== fs.realpathSync(dir)) throw new TreeUnknown('git-failed');
    const inner = repoState(dir, deadline);
    if (inner.status !== '') throw new TreeUnknown('dirty-submodule');
    absent.push(...inner.absent.map((nested) => `${name}/${nested}`));
  }
  const status = probe(
    root,
    ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    deadline
  );
  return { status, absent };
}

function topLevel(cwd: string, deadline: number): string {
  return probe(cwd, ['rev-parse', '--show-toplevel'], deadline).replace(/\n$/, '');
}

/** Fingerprint of everything uncommitted in the worktree. */
function treeFingerprint(cwd: string, deadline: number): string {
  const root = topLevel(cwd, deadline);
  const { status, absent } = repoState(root, deadline);
  if (status === '' && absent.length === 0) return CLEAN_TREE;
  const hash = createHash('sha256').update(JSON.stringify([absent, status]));
  hashFiles(root, changedPaths(status), hash);
  return hash.digest('hex');
}

function readHead(cwd: string, deadline: number): string | null {
  const r = git(cwd, ['rev-parse', 'HEAD'], deadline);
  const sha = r.ok ? r.stdout.trim() : '';
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

/** Hash of the manifest entry `cap run` would execute, or null when there is none. */
function capabilityHash(capabilityId: string, cwd: string): string | null {
  try {
    const entry = loadCapabilityManifest(cwd).capabilities[capabilityId];
    if (entry === undefined) return null;
    return createHash('sha256').update(JSON.stringify(entry)).digest('hex');
  } catch {
    return null; // an invalid manifest: `cap run` will report it
  }
}

/** The identity of what `capabilityId` would judge in `cwd` right now. Never throws. */
export function readGateIdentity(capabilityId: string, cwd: string): WorktreeIdentity {
  const deadline = Date.now() + IDENTITY_BUDGET_MS;
  const head = readHead(cwd, deadline);
  const base = { head, capability_hash: capabilityHash(capabilityId, cwd) };
  try {
    const tree = treeFingerprint(cwd, deadline);
    // A commit that landed between the probes would pair one HEAD with another's tree.
    if (head === null || readHead(cwd, deadline) !== head) throw new TreeUnknown('head-moved');
    return { ...base, tree };
  } catch (err) {
    return {
      ...base,
      tree: null,
      treeUnknown: err instanceof TreeUnknown ? err.message : 'unreadable-file',
    };
  }
}
