/**
 * Bring a blocked batch's integration worktree to its branch's current head
 * before `sched resume --batch` re-runs the gate (#1308).
 *
 * The gate runs on whatever the worktree holds, and the operator's fix may have
 * been pushed from another checkout, or left uncommitted here. Either way the
 * gate would judge a tree the batch PR does not contain. So: fast-forward when
 * origin is ahead, and refuse the states that have no safe automatic answer.
 */

import type { ExecFn } from './project';
import type { BatchEntry } from './types';
import { SchedNotFoundError } from './types';

export interface IntegrationSync {
  /** The commit the gate will run on. */
  head: string;
  /** True when origin was ahead and the worktree was fast-forwarded to it. */
  fastForwarded: boolean;
  /** False when origin's copy of the branch could not be fetched (local head used as-is). */
  originChecked: boolean;
}

/**
 * Throws `SchedNotFoundError`, naming the fix, when the worktree is on another
 * branch, has uncommitted changes to tracked files, or has diverged from
 * origin. Never commits, discards, or rewrites anything.
 */
export function syncIntegrationWorktree(
  exec: ExecFn,
  batch: Pick<BatchEntry, 'id' | 'worktree' | 'branch'>
): IntegrationSync {
  const { id, worktree, branch } = batch;
  if (worktree === null || branch === null) {
    throw new SchedNotFoundError(`Batch ${id} has no integration worktree/branch recorded`);
  }
  const git = (...args: string[]): string | null => exec('git', args, worktree);
  const refuse = (why: string): never => {
    throw new SchedNotFoundError(`Batch ${id}: ${why}, then resume again`);
  };

  const checkedOut = git('symbolic-ref', '--quiet', '--short', 'HEAD');
  if (checkedOut !== branch) {
    refuse(
      `its integration worktree ${worktree} is on '${checkedOut ?? 'a detached HEAD'}', not ${branch} — check out ${branch} there`
    );
  }
  const dirty = git('status', '--porcelain', '--untracked-files=no');
  if (dirty === null) refuse(`\`git status\` failed in ${worktree} — repair the worktree`);
  if (dirty !== '') {
    refuse(
      `its integration worktree ${worktree} has uncommitted changes, which the gate would test but the PR would not contain — commit them to ${branch} or discard them`
    );
  }

  const local = git('rev-parse', 'HEAD');
  if (local === null) return refuse(`cannot read HEAD in ${worktree} — repair the worktree`);
  const remote =
    git('fetch', 'origin', `refs/heads/${branch}`) === null
      ? null
      : git('rev-parse', '--verify', '--quiet', 'FETCH_HEAD');
  if (remote === null) return { head: local, fastForwarded: false, originChecked: false };

  // Equal, or local commits origin does not have yet (the tail pushes them).
  if (remote === local || git('merge-base', '--is-ancestor', remote, local) !== null) {
    return { head: local, fastForwarded: false, originChecked: true };
  }
  if (git('merge-base', '--is-ancestor', local, remote) === null) {
    refuse(`${worktree} and origin/${branch} have diverged — reconcile them (rebase or merge)`);
  }
  if (git('merge', '--ff-only', remote) === null) {
    refuse(`could not fast-forward ${worktree} to origin/${branch} — update it by hand`);
  }
  return { head: remote, fastForwarded: true, originChecked: true };
}
