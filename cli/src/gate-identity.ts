/**
 * What a gate run judged (#1303): the commit, the uncommitted state of the
 * worktree, and the capability's declaration. A recorded result speaks only for
 * an identical identity. Every part that cannot be established is `null`, and
 * `null` never counts as a match.
 *
 * Not covered: git-ignored files (`node_modules`, build output, `.env`) and
 * anything outside the worktree. That is why recorded results also expire
 * (`GATE_RESULT_MAX_AGE_MS`).
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GateIdentity } from '@ai-dossier/sched';
import { loadCapabilityManifest } from './capability';

/** Budget for each git probe. */
const GIT_TIMEOUT_MS = 30_000;
/** Cap on one git probe's output; a larger change is treated as unknown. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** Caps on the untracked files that get hashed; past them the state is unknown. */
const MAX_UNTRACKED_FILES = 2_000;
const MAX_UNTRACKED_BYTES = 64 * 1024 * 1024;
/** {@link GateIdentity.tree} of a worktree with nothing uncommitted. */
export const CLEAN_TREE = 'clean';

/** stdout of a git command in `cwd`, or null on any failure, timeout or overflow. */
function git(cwd: string, args: string[]): Buffer | null {
  const r = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return r.status === 0 && !r.error && Buffer.isBuffer(r.stdout) ? r.stdout : null;
}

function gitHead(cwd: string): string | null {
  const sha = git(cwd, ['rev-parse', 'HEAD'])?.toString('utf8').trim() ?? '';
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

/** Hash the untracked files into `hash`; false when they cannot all be read within the caps. */
function hashUntracked(
  root: string,
  files: string[],
  hash: ReturnType<typeof createHash>
): boolean {
  if (files.length > MAX_UNTRACKED_FILES) return false;
  let bytes = 0;
  for (const file of files) {
    const full = path.join(root, file);
    const stat = fs.lstatSync(full);
    let content: Buffer;
    if (stat.isSymbolicLink()) content = fs.readlinkSync(full, { encoding: 'buffer' });
    else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > MAX_UNTRACKED_BYTES) return false;
      content = fs.readFileSync(full);
    } else return false; // a nested repository, socket, …
    hash.update(`${file}\0${stat.mode}\0${content.length}\0`).update(content);
  }
  return true;
}

/** Fingerprint of everything uncommitted in the worktree, or null when unknown. */
function treeFingerprint(cwd: string): string | null {
  const root = git(cwd, ['rev-parse', '--show-toplevel'])?.toString('utf8').replace(/\n$/, '');
  // Files flagged assume-unchanged (lowercase tag) or skip-worktree (`S`) hide their edits from git.
  const flags = git(cwd, ['ls-files', '-v', '--full-name', ':/'])?.toString('utf8');
  if (!root || flags === undefined || /^[a-zS] /m.test(flags)) return null;
  const status = git(root, [
    'status',
    '--porcelain=v2',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  if (status === null) return null;
  if (status.length === 0) return CLEAN_TREE;
  const entries = status.toString('utf8').split('\0');
  // `1 XY S<c><m><u> …`: a changed submodule's own content is not in the diff.
  if (entries.some((e) => /^[12u] \S\S S/.test(e))) return null;
  const diff = git(root, ['diff', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv']);
  if (diff === null) return null;
  const hash = createHash('sha256').update(status).update('\0').update(diff);
  const untracked = entries.filter((e) => e.startsWith('? ')).map((e) => e.slice(2));
  return hashUntracked(root, untracked, hash) ? hash.digest('hex') : null;
}

/** Hash of the manifest entry `cap run` would execute, or null when there is none. */
function commandHash(capabilityId: string, cwd: string): string | null {
  const entry = loadCapabilityManifest(cwd).capabilities[capabilityId];
  return entry === undefined
    ? null
    : createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

function orNull<T>(probe: () => T | null): T | null {
  try {
    return probe();
  } catch {
    return null;
  }
}

/** The identity of what `capabilityId` would judge in `cwd` right now. Never throws. */
export function readGateIdentity(capabilityId: string, cwd: string): GateIdentity {
  const head = orNull(() => gitHead(cwd));
  const tree = head === null ? null : orNull(() => treeFingerprint(cwd));
  return {
    head,
    // A commit that landed between the probes would pair one HEAD with another's tree.
    tree: tree !== null && orNull(() => gitHead(cwd)) === head ? tree : null,
    command_hash: orNull(() => commandHash(capabilityId, cwd)),
  };
}

/**
 * The first part on which two identities are KNOWN to differ, as a reason slug,
 * or null. HEAD itself must be known; another unknown part is not a difference here.
 */
export function knownIdentityChange(before: GateIdentity, after: GateIdentity): string | null {
  if (before.head === null || after.head === null) return 'head-unknown';
  if (before.head !== after.head) return 'head-changed';
  if (before.tree !== null && after.tree !== null && before.tree !== after.tree) {
    return 'tree-changed';
  }
  if (
    before.command_hash !== null &&
    after.command_hash !== null &&
    before.command_hash !== after.command_hash
  ) {
    return 'command-changed';
  }
  return null;
}
