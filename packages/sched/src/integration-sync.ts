/**
 * Make a blocked batch's integration worktree and its branch on origin the same
 * commit before `sched resume --batch` re-runs the gate (#1308).
 *
 * The gate runs on whatever the worktree holds, and the operator's fix may have
 * been pushed from another checkout, committed here but not pushed, or left
 * uncommitted. A gate on any other tree than origin's judges code the batch PR
 * does not contain, and a member that has not run yet may be cut from origin
 * and then fail to land. So: fast-forward or push (never force), and refuse the
 * states that have no safe automatic answer.
 */

import { SAFE_REF_RE } from './attribution';
import type { ExecFn } from './project';
import type { BatchEntry } from './types';
import { SchedNotFoundError } from './types';

export interface IntegrationSync {
  /** The commit the gate will run on — also origin's copy of the branch. */
  head: string;
  /** What it took to make the two equal. */
  action: 'none' | 'fast-forwarded' | 'pushed';
  /** Untracked, non-ignored paths: the gate sees them, the PR will not. */
  untracked: string[];
}

/**
 * Throws `SchedNotFoundError`, naming the fix, when the worktree is on another
 * branch, has uncommitted changes to tracked files, has diverged from origin,
 * or a git call fails (`exec` reports git's own error). Never commits,
 * discards, or rewrites anything.
 */
export function syncIntegrationWorktree(
  exec: ExecFn,
  batch: Pick<BatchEntry, 'id' | 'worktree' | 'branch' | 'base_branch'>
): IntegrationSync {
  const { id, worktree, branch } = batch;
  if (worktree === null || branch === null) {
    throw new SchedNotFoundError(`Batch ${id} has no integration worktree/branch recorded`);
  }
  // Persisted state reaches git argv below (same guard as `handlePrConflict`).
  if (!SAFE_REF_RE.test(branch) || !branch.startsWith(`batch/${id}-`)) {
    throw new SchedNotFoundError(`Batch ${id}: '${branch}' is not this batch's integration branch`);
  }
  const refuse = (why: string): never => {
    throw new SchedNotFoundError(`Batch ${id}: ${why}, then resume again`);
  };
  const git = (...args: string[]): string =>
    exec('git', args, worktree) ??
    refuse(`\`git ${args.join(' ')}\` failed in ${worktree} — fix it`);

  const checkedOut = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (checkedOut !== branch) {
    refuse(
      `its integration worktree ${worktree} is on '${checkedOut}', not ${branch} — check out ${branch} there`
    );
  }
  const status = git('status', '--porcelain').split('\n').filter(Boolean);
  const untracked = status.filter((l) => l.startsWith('?? ')).map((l) => l.slice(3));
  if (status.length > untracked.length) {
    refuse(
      `its integration worktree ${worktree} has uncommitted changes, which the gate would test but the PR would not contain — commit them to ${branch} or discard them`
    );
  }

  // The base too, best effort: a fix that merged a newer base would otherwise
  // put the base's own commits in `origin/<base>..<branch>`.
  if (SAFE_REF_RE.test(batch.base_branch)) {
    exec('git', ['fetch', 'origin', `refs/heads/${batch.base_branch}`], worktree);
  }
  const ref = `refs/heads/${branch}`;
  git('fetch', 'origin', ref);
  const remote = git('rev-parse', '--verify', 'FETCH_HEAD');
  const [ahead, behind] = git('rev-list', '--left-right', '--count', `HEAD...${remote}`)
    .split(/\s+/)
    .map(Number);
  if (ahead > 0 && behind > 0) {
    refuse(`${worktree} and origin/${branch} have diverged — reconcile them (rebase or merge)`);
  }
  let action: IntegrationSync['action'] = 'none';
  if (behind > 0) {
    git('merge', '--ff-only', remote);
    action = 'fast-forwarded';
  } else if (ahead > 0) {
    git('push', 'origin', `${ref}:${ref}`);
    action = 'pushed';
  }
  return { head: git('rev-parse', 'HEAD'), action, untracked };
}
