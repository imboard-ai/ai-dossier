/**
 * Script-based teardown for merged units (#468 AC2) — the tail work that the
 * fleet pattern used to re-dispatch a whole full-cycle run for.
 *
 * Two scripts, chosen by the run's `setup` milestone:
 * - pool-claimed worktree → `worktree-pool return --path <wt> --json` — the
 *   pool's own self-check (#453: `verification.entry_status`) is the
 *   verification; a non-`warm` entry or a failed exit is a failed step.
 * - cold worktree → `git worktree remove --force <wt>` + a path-gone check
 *   (verify-first, so a re-run after a crash between subprocess and state
 *   write is idempotent).
 *
 * `--force` on the remove is deliberate: the WIP-sync rule pushes everything
 * durable to origin, so untracked leftovers (logs, warmup status) are trash.
 *
 * A failed teardown is DEGRADATION, never unit failure — the PR is already
 * merged. The outcome is recorded as `cleanup=failed-<step>` on the entry and
 * journaled, and the report agent is dispatched regardless so the failure is
 * surfaced in the report.
 *
 * Everything runs through an injectable `ExecFn` (the project.ts pattern) —
 * tests script the subprocesses, no real pool or git is touched.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPortablePath } from '@ai-dossier/core';
import type { SetupInfo } from './groundtruth';
import type { ExecFn } from './project';
import type { CleanupStatus } from './types';

/** Timeout for teardown subprocesses — pool return shells out through npx and recycles a worktree (git ops), which is slow. */
export const TEARDOWN_TIMEOUT_MS = 120_000;

/**
 * Pool CLI invocation. Requires ≥0.7.9 for guarded member returns. Since 0.7.0 — `return`/`gc` kill any process still
 * running out of a worktree before recycling/removing it, and a `reap`
 * command sweeps up what escapes that (#760); before that, `status --json`,
 * `return --json`, and the `verification.entry_status` self-check (#453) all
 * landed at 0.6.0, so `^0.5.1` (which resolves to ≤0.5.3) cannot ever satisfy
 * the JSON contract and every pool teardown would record `failed-pool-return`.
 * Versions ≤0.5.0 additionally carry the data-loss `gc` bug — never pin lower.
 * A caret below `^0.7.0` here is exactly the trap #760 fixed everywhere else:
 * this is the scheduler's own automated teardown path — the one that
 * produced the 13 orphaned processes #760 describes — so it is not enough to
 * bump `worktree-pool`'s version; every real invoker of it must track along.
 *
 * Exported so `batch-dispatch.ts`'s pool-claim attempt (#561) shares this
 * exact pin instead of duplicating it.
 */
export const POOL_BIN = 'npx';
export const POOL_ARGS_PREFIX = ['-y', '@ai-dossier/worktree-pool@^0.7.9'];

/** Guarded member return requires pool >=0.7.9. Older clients reject the command. */
interface MemberCheck {
  issue: number;
  branch: string;
  refusal: () => string | null;
}
/** The outcome recorded on the entry's `cleanup` and in the journal. */
export interface TeardownResult {
  /** No destructive work is authorized when the target is already gone. */
  alreadyCleared?: boolean;
  /** `done` or `failed-<step>` — the entry's `cleanup` value verbatim. */
  cleanup: CleanupStatus;
  /** Human-readable detail for the journal (empty when none). */
  detail: string;
}

/** Whether a path exists (injectable so tests need no filesystem). */
export type FsExists = (p: string) => boolean;

/** The real `FsExists` — `fs.existsSync`, never throwing. Shared default so it is defined once (#791 DRY review). */
export const defaultFsExists: FsExists = (p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
};

/**
 * Containment check for a worktree path recovered from an issue comment
 * (#468): the path must be absolute and fully resolved (no `..`/`.`/symlink
 * variance), and — for COLD worktrees — live under one of the two worktree
 * roots this project uses: `<repo>/worktrees/` (setup-issue-workflow's
 * inside-repo convention) or `<repo>/../worktrees/` (the AGENTS.md sibling
 * convention). A crafted milestone can otherwise make the scheduler
 * `git worktree remove --force` ANY registered worktree — including a
 * parallel agent's (CWE-22). Pool-claimed worktrees are validated by the
 * pool itself (return only accepts paths in pool state), so containment
 * applies to the cold path only.
 */
export function isSafeWorktree(repoRoot: string, worktree: string): boolean {
  if (worktree.includes('\0')) return false;
  if (!path.isAbsolute(worktree)) return false;
  if (path.resolve(worktree) !== worktree) return false;
  const roots = [path.resolve(repoRoot, 'worktrees'), path.resolve(repoRoot, '..', 'worktrees')];
  return roots.some((root) => worktree.startsWith(root + path.sep));
}

/** The repo's toplevel directory (containment root), or null when git cannot say. */
function repoToplevel(exec: ExecFn, repoDir: string): string | null {
  const out = exec('git', ['rev-parse', '--show-toplevel'], repoDir);
  return out !== null && path.isAbsolute(out) ? path.resolve(out) : null;
}

/** Path-listing of `git worktree list --porcelain` (null when the call fails). */
function worktreeList(exec: ExecFn, repoDir: string): string | null {
  return exec('git', ['worktree', 'list', '--porcelain'], repoDir);
}

/** Whether `worktree` still appears in git's worktree listing. */
export function listedAsWorktree(exec: ExecFn, repoDir: string, worktree: string): boolean {
  const list = worktreeList(exec, repoDir);
  if (list === null) return true; // unknown — assume still present (conservative)
  return list
    .split('\n')
    .some((line) => line.startsWith('worktree ') && line.slice('worktree '.length) === worktree);
}

/**
 * Run the teardown script for one merged unit. `info` comes from the unit's
 * setup milestone (groundtruth.setupInfo); a missing `info` is the caller's
 * `failed-missing-setup-info` case — this function always has one.
 */
export function runTeardown(
  exec: ExecFn,
  repoDir: string,
  info: SetupInfo,
  fsExists: FsExists = defaultFsExists,
  member?: MemberCheck
): TeardownResult {
  // The worktree path originates from an issue comment written by the spawned
  // agent — validate it before any destructive subprocess (CWE-22).
  if (info.worktree.includes('\0') || !path.isAbsolute(info.worktree)) {
    return {
      cleanup: 'failed-invalid-worktree',
      detail: isPortablePath(info.worktree)
        ? `worktree ${info.worktree} did not resolve to a worktree of this repository on this machine (#1085) — nothing removed`
        : `worktree path rejected (must be absolute): ${info.worktree}`,
    };
  }
  if (info.poolClaimed) {
    // Pool membership is validated by the pool's own `return` (it only
    // accepts paths in pool state) — no local containment root applies.
    return poolReturn(exec, repoDir, info.worktree, fsExists, member);
  }
  const root = repoToplevel(exec, repoDir) ?? path.resolve(repoDir);
  if (!isSafeWorktree(root, info.worktree)) {
    return {
      cleanup: 'failed-invalid-worktree',
      detail: `worktree path rejected (must be a resolved path under the repo's worktrees root ${path.join(root, 'worktrees')}): ${info.worktree}`,
    };
  }
  return worktreeRemove(exec, repoDir, info.worktree, fsExists, member?.refusal);
}

// A successful return renames the spare. Only a complete inventory from
// the original pool can corroborate an absent and unregistered old path.
export function poolConfirmsReleased(
  json: string | null,
  worktree: string,
  branch: string
): boolean {
  try {
    const inventory = JSON.parse(json ?? '');
    return (
      inventory.pool_dir === path.dirname(worktree) &&
      [inventory.foreign, inventory.broken].every(
        (entries) =>
          entries === undefined ||
          (Array.isArray(entries) && entries.every((row) => row.path !== worktree))
      ) &&
      Array.isArray(inventory.worktrees) &&
      inventory.total === inventory.worktrees.length &&
      inventory.worktrees.every(
        (row: {
          path: string;
          assigned_branch: string | null;
          assigned_to_issue: number | null;
          status: string;
        }) =>
          typeof row.path === 'string' &&
          (path.resolve(inventory.pool_dir, row.path) !== worktree || row.status === 'warm') &&
          row.assigned_branch !== branch &&
          ((row.status === 'warm' &&
            row.assigned_branch === null &&
            row.assigned_to_issue === null) ||
            (row.status === 'assigned' &&
              typeof row.assigned_branch === 'string' &&
              Number.isSafeInteger(row.assigned_to_issue)) ||
            (['creating', 'warming', 'broken', 'destroying', 'recycling'].includes(row.status) &&
              (row.assigned_branch === null || typeof row.assigned_branch === 'string')))
      )
    );
  } catch {
    return false;
  }
}

function poolReturn(
  exec: ExecFn,
  repoDir: string,
  worktree: string,
  fsExists: FsExists,
  member?: MemberCheck
): TeardownResult {
  // Verify-first idempotency: if the pool already lists this path as a warm
  // (unassigned) spare, a previous return landed and the state write was
  // lost — claim done rather than erroring a second return.
  const statusJson = exec(POOL_BIN, [...POOL_ARGS_PREFIX, 'status', '--json'], repoDir);
  if (
    statusJson !== null &&
    poolEntryFor(statusJson, worktree) === 'warm' &&
    (!member || poolConfirmsReleased(statusJson, worktree, member.branch))
  ) {
    return {
      ...(member ? { alreadyCleared: true } : {}),
      cleanup: 'done',
      detail: 'already returned to pool (idempotent re-run)',
    };
  }

  let action = ['return'];
  if (member) {
    if (
      !fsExists(worktree) &&
      poolConfirmsReleased(statusJson, worktree, member.branch) &&
      !listedAsWorktree(exec, repoDir, worktree)
    ) {
      return {
        cleanup: 'done',
        alreadyCleared: true,
        detail: 'former pool path gone, unregistered and no longer assigned',
      };
    }
    const assignment = poolAssignment(statusJson ?? '', worktree);
    if (
      assignment?.status !== 'assigned' ||
      typeof assignment.id !== 'string' ||
      !assignment.id ||
      assignment.assigned_to_issue !== member.issue ||
      assignment.assigned_branch !== member.branch
    )
      return { cleanup: 'failed-pool-return', detail: 'pool ownership mismatch or unavailable' };
    const refusal = member.refusal();
    if (refusal) return { cleanup: 'failed-invalid-worktree', detail: refusal };
    action = [
      'return-assigned',
      '--issue',
      String(member.issue),
      '--branch',
      member.branch,
      '--id',
      assignment.id,
    ];
  }
  const out = exec(
    POOL_BIN,
    [...POOL_ARGS_PREFIX, ...action, '--path', worktree, '--json'],
    repoDir
  );
  if (out === null) {
    return {
      cleanup: 'failed-pool-return',
      detail: member
        ? 'guarded pool return refused or failed (assignment changed, unsupported client or command failure) — check ownership and pool version >=0.7.9'
        : 'worktree-pool return failed (non-zero exit, timeout, or npx unavailable) — entry left unverified; inspect `worktree-pool status`',
    };
  }
  // Verified before claimed: the pool's own self-check must report the
  // recycled entry as `warm` — anything else is a failed step.
  const entryStatus = parseReturnVerification(out);
  if (entryStatus === null) {
    return {
      cleanup: 'failed-pool-return',
      detail: 'worktree-pool return produced unparseable output',
    };
  }
  if (entryStatus !== 'warm') {
    return {
      cleanup: 'failed-pool-return',
      detail: `pool self-check reports entry_status=${entryStatus}`,
    };
  }
  return { cleanup: 'done', detail: 'returned to pool as a warm spare' };
}

function worktreeRemove(
  exec: ExecFn,
  repoDir: string,
  worktree: string,
  fsExists: FsExists,
  refusal?: () => string | null
): TeardownResult {
  // Verify-first idempotency: already gone → a previous remove landed.
  if (!fsExists(worktree) && !listedAsWorktree(exec, repoDir, worktree)) {
    return {
      ...(refusal ? { alreadyCleared: true } : {}),
      cleanup: 'done',
      detail: 'worktree already removed (idempotent re-run)',
    };
  }

  const reason = refusal?.();
  if (reason) return { cleanup: 'failed-invalid-worktree', detail: reason };
  const out = exec('git', ['worktree', 'remove', '--force', '--', worktree], repoDir);
  if (out === null) {
    return {
      cleanup: 'failed-worktree-remove',
      detail: 'git worktree remove failed (non-zero exit or timeout)',
    };
  }
  // Verified before claimed: the path must be gone AND git must no longer
  // list it — a lingering entry means the removal did not fully land.
  if (fsExists(worktree) || listedAsWorktree(exec, repoDir, worktree)) {
    return {
      cleanup: 'failed-worktree-remove',
      detail: 'worktree still present after git worktree remove',
    };
  }
  return { cleanup: 'done', detail: 'worktree removed' };
}

/**
 * The pool entry status (`warm`/`assigned`/…) for `worktree`, or null when
 * absent/unparseable. Exported (#791) so a caller can tell "the pool already
 * shows this path returned" from ledger-observed state alone, without
 * duplicating the `worktree-pool status --json` parse.
 */
export function poolEntryFor(statusJson: string, worktree: string): string | null {
  return poolAssignment(statusJson, worktree)?.status ?? null;
}

function poolAssignment(statusJson: string, worktree: string) {
  try {
    const parsed: unknown = JSON.parse(statusJson);
    if (parsed === null || typeof parsed !== 'object') return null;
    const { worktrees, pool_dir } = parsed as { worktrees?: unknown; pool_dir?: unknown };
    if (!Array.isArray(worktrees)) return null;
    for (const raw of worktrees) {
      if (raw === null || typeof raw !== 'object') continue;
      const entry = raw as {
        path?: unknown;
        status?: unknown;
        id?: unknown;
        assigned_branch?: unknown;
        assigned_to_issue?: unknown;
      };
      if (typeof entry.path !== 'string' || typeof entry.status !== 'string') continue;
      const absolute =
        typeof pool_dir === 'string' && path.isAbsolute(pool_dir)
          ? path.resolve(pool_dir, entry.path)
          : entry.path;
      if (absolute === worktree) return { ...entry, status: entry.status };
    }
    return null;
  } catch {
    return null;
  }
}

/** `verification.entry_status` of a successful `return --json`, or null when unparseable. */
function parseReturnVerification(returnJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(returnJson);
    if (parsed === null || typeof parsed !== 'object') return null;
    const verification = (parsed as { verification?: unknown }).verification;
    if (verification === null || typeof verification !== 'object') return null;
    const status = (verification as { entry_status?: unknown }).entry_status;
    return typeof status === 'string' ? status : null;
  } catch {
    return null;
  }
}
