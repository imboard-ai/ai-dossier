import { type ExecSyncOptions, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import {
  addWorktree,
  claimWorktree as claimFromState,
  classifyPoolDirEntry,
  createEmptyState,
  findStaleWorktrees,
  getPoolStatus,
  getSparesNeeded,
  isPoolDirName,
  isPoolTempBranch,
  normalizePoolFileConfig,
  type PoolDirClassification,
  remoteForBaseRef,
  removeWorktree,
  updateWorktree,
  validateState,
} from './pool-state';
import {
  assertWorktreeKillRootSafe,
  DEFAULT_KILL_GRACE_MS,
  findWorktreeProcesses,
  firstSegmentUnder,
  type KilledProcess,
  killProcesses,
  killWorktreeProcesses,
  resolveRootedChild,
  selfOrAncestorMatches,
} from './process-scan';
import {
  detectProjectEnv,
  lockfileChangedInDiff,
  lockfilePathFor,
  resolveProjectDir,
  resolveWarmCommands,
} from './project-env';
import {
  generateId,
  type PoolFileConfig,
  type PoolState,
  type PoolWorktree,
  type ProjectEnv,
  type ReturnStep,
  type WorktreeStatus,
} from './types';

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 200;
/** Per-command budget for a warm-up install/build (#561: also the floor `packages/sched`'s batch-setup warm step should give its own exec). */
export const WARM_COMMAND_TIMEOUT_MS = 300_000;
const POOL_CONFIG_FILE = '.worktree-pool.json';

// --- Git helpers ---

function findGitRoot(): string {
  return (
    execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf-8',
    }) as string
  ).trim();
}

function git(args: string[], opts?: ExecSyncOptions): string {
  return (
    execFileSync('git', args, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...opts,
    }) as string
  ).trim();
}

// --- Pool directory discovery ---

function getConfigPath(gitRoot: string): string {
  return path.join(gitRoot, POOL_CONFIG_FILE);
}

/**
 * Read `.worktree-pool.json` from the repo root. Missing or corrupt files fall
 * back to defaults. `pool_dir`, when set, is resolved to an absolute path.
 */
export function readPoolFileConfig(gitRoot: string): PoolFileConfig {
  const configPath = getConfigPath(gitRoot);
  if (!fs.existsSync(configPath)) return normalizePoolFileConfig({});
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch {
    // corrupt config — treat as absent
    return normalizePoolFileConfig({});
  }
  const cfg = normalizePoolFileConfig(raw);
  if (cfg.pool_dir) {
    cfg.pool_dir = path.resolve(gitRoot, cfg.pool_dir);
  }
  return cfg;
}

function readPoolDirConfig(gitRoot: string): { pool_dir: string } | null {
  const cfg = readPoolFileConfig(gitRoot);
  return cfg.pool_dir ? { pool_dir: cfg.pool_dir } : null;
}

/** Persist `pool_dir` without clobbering other keys in the config file. */
function writePoolDirConfig(gitRoot: string, poolDir: string): void {
  const configPath = getConfigPath(gitRoot);
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      // corrupt config — overwrite it
    }
  }
  existing.pool_dir = path.relative(gitRoot, poolDir);
  fs.writeFileSync(configPath, `${JSON.stringify(existing, null, 2)}\n`);
}

function discoverPoolDirFromWorktrees(gitRoot: string): string | null {
  try {
    const output = git(['worktree', 'list', '--porcelain'], { cwd: gitRoot });
    const worktreePaths: string[] = [];
    for (const line of output.split('\n')) {
      if (line.startsWith('worktree ')) {
        const wtPath = line.slice('worktree '.length);
        if (path.resolve(wtPath) !== path.resolve(gitRoot)) {
          worktreePaths.push(path.resolve(wtPath));
        }
      }
    }
    if (worktreePaths.length === 0) return null;

    const parents = worktreePaths.map((p) => path.dirname(p));
    const commonParent = parents.reduce((a, b) => {
      const partsA = a.split(path.sep);
      const partsB = b.split(path.sep);
      const common: string[] = [];
      for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
        if (partsA[i] === partsB[i]) common.push(partsA[i]);
        else break;
      }
      return common.join(path.sep) || path.sep;
    });

    if (parents.every((p) => p === commonParent)) {
      return commonParent;
    }
    const freq = new Map<string, number>();
    for (const p of parents) {
      freq.set(p, (freq.get(p) || 0) + 1);
    }
    let best = '';
    let bestCount = 0;
    for (const [dir, count] of freq) {
      if (count > bestCount) {
        best = dir;
        bestCount = count;
      }
    }
    return best || null;
  } catch {
    return null;
  }
}

function suggestPoolDir(gitRoot: string): string {
  return path.join(gitRoot, '..', 'worktrees');
}

async function promptUser(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Outcome of {@link confirmOrAbort} — what the caller should do next. */
type ConfirmOutcome = 'proceed' | 'no-tty' | 'declined';

/**
 * Shared `--yes`/TTY confirmation gate for a destructive operation with a
 * printed plan (`gc`, `reap`): `--yes` (or an empty candidate list) proceeds
 * silently; otherwise a TTY prompts and a non-TTY refuses. Every caller
 * prints its own "Aborted"/"Refusing" message on `'declined'`/`'no-tty'` —
 * this only decides which one applies, since the wording differs per verb.
 */
async function confirmOrAbort(
  count: number,
  verb: string,
  opts: { yes?: boolean; interactive?: boolean }
): Promise<ConfirmOutcome> {
  if (count === 0 || opts.yes) return 'proceed';
  const interactive = opts.interactive ?? Boolean(process.stdin.isTTY);
  if (!interactive) return 'no-tty';
  const answer = await promptUser(`\n${verb} ${count} item(s)? [y/N]: `);
  return /^y(es)?$/i.test(answer) ? 'proceed' : 'declined';
}

export async function resolvePoolDir(
  gitRoot: string,
  opts?: { interactive?: boolean }
): Promise<string> {
  const config = readPoolDirConfig(gitRoot);
  if (config) return config.pool_dir;

  const discovered = discoverPoolDirFromWorktrees(gitRoot);
  const suggested = discovered || suggestPoolDir(gitRoot);

  if (opts?.interactive && process.stdin.isTTY) {
    console.error(`\nPool directory not configured for this project.`);
    console.error(`  Detected git root: ${gitRoot}`);
    if (discovered) {
      console.error(`  Found existing worktrees in: ${discovered}`);
    }
    const answer = await promptUser(`  Where should pool worktrees be stored? [${suggested}]: `);
    const poolDir = answer || suggested;
    const absPoolDir = path.resolve(gitRoot, poolDir);
    writePoolDirConfig(gitRoot, absPoolDir);
    console.error(`  Saved to ${getConfigPath(gitRoot)}`);
    return absPoolDir;
  }

  writePoolDirConfig(gitRoot, suggested);
  return suggested;
}

function resolvePoolDirSync(gitRoot: string): string {
  const config = readPoolDirConfig(gitRoot);
  if (config) return config.pool_dir;

  const discovered = discoverPoolDirFromWorktrees(gitRoot);
  const poolDir = discovered || suggestPoolDir(gitRoot);
  writePoolDirConfig(gitRoot, poolDir);
  return poolDir;
}

// --- Path helpers ---
// Paths stored in state are relative to poolDir (just the directory name).
// Use toAbs() to resolve to absolute for git/fs operations.

function toAbs(poolDir: string, relPath: string): string {
  return path.join(poolDir, relPath);
}

// --- State file paths ---

function getStatePath(poolDir: string): string {
  return path.join(poolDir, '.pool-state.json');
}

function getLockPath(poolDir: string): string {
  return path.join(poolDir, '.pool-lock');
}

// --- Lock ---

function acquireLock(poolDir: string): void {
  const lockPath = getLockPath(poolDir);
  fs.mkdirSync(poolDir, { recursive: true });

  const start = Date.now();
  while (true) {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(path.join(lockPath, 'pid'), String(process.pid));
      return;
    } catch {
      try {
        const pidFile = path.join(lockPath, 'pid');
        if (fs.existsSync(pidFile)) {
          const lockPid = Number.parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
          try {
            process.kill(lockPid, 0);
          } catch {
            fs.rmSync(lockPath, { recursive: true, force: true });
            continue;
          }
        }
      } catch {
        // retry
      }

      if (Date.now() - start > LOCK_TIMEOUT_MS) {
        throw new Error(
          `Timed out waiting for pool lock (${LOCK_TIMEOUT_MS}ms). ` +
            `If no other process is running, remove ${lockPath}`
        );
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  }
}

function releaseLock(poolDir: string): void {
  fs.rmSync(getLockPath(poolDir), { recursive: true, force: true });
}

// --- State I/O ---

function readState(poolDir: string): PoolState {
  const statePath = getStatePath(poolDir);
  if (!fs.existsSync(statePath)) {
    return createEmptyState();
  }
  const raw = fs.readFileSync(statePath, 'utf-8');
  return validateState(JSON.parse(raw));
}

function claimsPath(dir: string, entry: PoolWorktree, worktree: string): boolean {
  const candidate = toAbs(dir, entry.path);
  if (candidate === worktree) return true;
  if (!fs.lstatSync(candidate, { throwIfNoEntry: false })) return false;
  return fs.realpathSync(candidate) === fs.realpathSync(worktree);
}

/**
 * Pool entries are direct children of the pool directory. A cold-path
 * cleanup must reject a stale cold flag for a pool-owned member. Reading
 * beside the target avoids discovering or initializing a host pool.
 */
export function poolOwnsPath(worktree: string): boolean {
  const dir = path.dirname(worktree);
  const statePath = getStatePath(dir);
  if (!fs.statSync(statePath, { throwIfNoEntry: false })) return false;
  return readState(dir).worktrees.some((w) => claimsPath(dir, w, worktree));
}

function writeState(poolDir: string, state: PoolState): void {
  const statePath = getStatePath(poolDir);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function withLock<T>(
  poolDir: string,
  fn: (state: PoolState) => { state: PoolState; result: T }
): T {
  acquireLock(poolDir);
  try {
    const current = readState(poolDir);
    const { state: newState, result } = fn(current);
    writeState(poolDir, newState);
    return result;
  } finally {
    releaseLock(poolDir);
  }
}

// --- .env copy ---

function copyEnvFiles(gitRoot: string, targetDir: string): void {
  const maxDepth = 3;

  function walk(dir: string, depth: number, relBase: string): void {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.join(relBase, entry.name);

      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'worktrees')
          continue;
        walk(fullPath, depth + 1, relPath);
      } else if (
        entry.isFile() &&
        entry.name.startsWith('.env') &&
        entry.name !== '.env.example' &&
        entry.name !== '.env.test'
      ) {
        const dest = path.join(targetDir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(fullPath, dest);
      }
    }
  }

  walk(gitRoot, 0, '');
}

// Include ignored files and spares created by earlier pool versions. Git
// skips tracked files, symlinked directories and nested repositories.
function clearTestEnv(root: string): void {
  const paths = execFileSync(
    'git',
    [
      'ls-files',
      '--others',
      '-z',
      '--',
      ':(glob)**/.env.test',
      ':(exclude,glob)**/node_modules/**',
    ],
    { cwd: root, encoding: 'utf8' }
  );
  for (const file of paths.split('\0')) {
    if (!file) continue;
    const target = path.join(root, file);
    if (
      path.basename(file) !== '.env.test' ||
      fs.realpathSync(path.dirname(target)) !== path.join(fs.realpathSync(root), path.dirname(file))
    )
      throw new Error('Unsafe test env path');
    fs.unlinkSync(target);
  }
}

function prepareClaim(root: string, cfg: PoolFileConfig): void {
  clearTestEnv(root);
  if (!cfg.claim_commands) return;
  const dir = fs.realpathSync(resolveProjectDir(root, cfg.project_subdir));
  const relative = path.relative(fs.realpathSync(root), dir);
  if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative))
    throw new Error('Claim directory outside worktree');
  for (const [bin, ...args] of cfg.claim_commands) {
    try {
      execFileSync(bin, args, { cwd: dir, stdio: 'ignore', timeout: WARM_COMMAND_TIMEOUT_MS });
    } catch {
      clearTestEnv(root);
      throw new Error('Pool claim command failed');
    }
  }
}

// --- Warm-up commands ---

/**
 * Run the project's warm-up commands (install + build) inside a worktree.
 *
 * Commands come from `warm_commands` in `.worktree-pool.json` when set,
 * otherwise from package-manager detection. They run in
 * `<worktree>/<project_subdir>` so nested monorepo package roots work.
 */
function runWarmCommands(worktreeAbsPath: string, cfg: PoolFileConfig): void {
  const projectDir = resolveProjectDir(worktreeAbsPath, cfg.project_subdir);
  for (const cmd of resolveWarmCommands(projectDir, cfg)) {
    const [bin, ...args] = cmd;
    if (!bin) continue;
    execFileSync(bin, args, {
      cwd: projectDir,
      stdio: 'pipe',
      timeout: WARM_COMMAND_TIMEOUT_MS,
    });
  }
}

/**
 * Repo-root-relative lockfile path for a worktree, used to decide whether a
 * range of upstream commits invalidates the installed dependencies.
 */
function lockfilePathForWorktree(worktreeAbsPath: string, cfg: PoolFileConfig): string {
  const projectDir = resolveProjectDir(worktreeAbsPath, cfg.project_subdir);
  return lockfilePathFor(detectProjectEnv(projectDir), cfg.project_subdir);
}

/**
 * Did the project lockfile change between `baseCommit` and the configured base
 * ref? An unreadable diff counts as "changed" — re-warming is cheap, a stale
 * `node_modules` is not.
 */
function lockfileChangedSince(
  gitRoot: string,
  baseCommit: string,
  worktreeAbsPath: string,
  cfg: PoolFileConfig
): boolean {
  try {
    const diff = git(['diff', '--name-only', `${baseCommit}..${cfg.base_ref}`], { cwd: gitRoot });
    return lockfileChangedInDiff(diff, lockfilePathForWorktree(worktreeAbsPath, cfg));
  } catch {
    return true;
  }
}

/** Message of a thrown value, whatever it is. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Make git's error text safe to persist and re-print. `.pool-state.json` is a
 * plain file that `status` echoes back, and git quotes remote URLs verbatim in
 * its errors — including any `https://user:token@host` credentials — so an
 * unfiltered message would write a secret to disk and replay terminal escape
 * sequences from a remote on every later `status`.
 */
function sanitizeReason(text: string): string {
  return (
    text
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1<redacted>@')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes is the point
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .slice(0, 2000)
  );
}

/**
 * The value to record as an entry's `path`. State paths are contractually bare
 * directory names directly inside the pool directory (`classifyPath` matches on
 * `basename`), so anything that escapes — from a hand-edited or corrupted state
 * file — keeps the previously recorded name rather than being written back.
 */
function relativePoolPath(poolDir: string, onDiskPath: string, fallback: string): string {
  const rel = path.relative(poolDir, onDiskPath);
  const isBareSegment =
    rel.length > 0 &&
    !path.isAbsolute(rel) &&
    !rel.startsWith('..') &&
    !rel.includes(path.sep) &&
    rel !== '.';
  return isBareSegment ? rel : fallback;
}

// --- Ownership / provenance ---
//
// The pool directory is routinely shared with worktrees a developer made by
// hand (imboard-ai/ai-dossier#438). Every path that deletes a directory or a
// branch goes through this layer first; nothing is removed on the strength of
// its location alone.

/** Resolve symlinks so paths from git and from config compare equal. */
function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Absolute path of the git admin dir a linked worktree points at, or `null`
 * when the directory carries no readable `.git` link. A directory holding a
 * real `.git` directory (a whole repo, not a linked worktree) reports itself.
 */
function resolveWorktreeAdminDir(absPath: string): string | null {
  const dotGit = path.join(absPath, '.git');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return dotGit;
  let raw: string;
  try {
    raw = fs.readFileSync(dotGit, 'utf-8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(raw);
  if (!match) return null;
  const target = match[1].trim();
  if (target.length === 0) return null;
  return path.isAbsolute(target) ? target : path.resolve(absPath, target);
}

/**
 * True when a directory that is on disk has lost the git admin dir behind it.
 *
 * This is the #443 corruption: a rename repaired without its new path leaves a
 * dangling `gitdir` forward link, and the next `git worktree prune` deletes
 * `.git/worktrees/<id>`. The directory survives with a `.git` file pointing at
 * nothing, so every git command inside it fails with
 * `fatal: not a git repository`.
 */
function isWorktreeAdminDirMissing(absPath: string): boolean {
  if (!fs.existsSync(absPath)) return false;
  const adminDir = resolveWorktreeAdminDir(absPath);
  return adminDir === null || !fs.existsSync(adminDir);
}

/** A pool entry whose stale admin `gitdir` forward link was repaired (#1232). */
export interface HealedLink {
  /** Directory name inside the pool directory. */
  name: string;
  /** Absolute path of the repaired worktree. */
  path: string;
  /**
   * What `.git/worktrees/<id>/gitdir` recorded before the repair, with control
   * characters stripped; `null` when the file was empty.
   */
  staleGitdir: string | null;
}

export interface HealResult {
  healed: HealedLink[];
  /**
   * Stale links that were NOT repaired — deliberately left alone (a copy that
   * shares a live worktree's admin dir, an entry path outside the pool dir) or
   * whose repair failed — plus a note when the check itself could not run.
   * One human-readable line each.
   */
  errors: string[];
}

/** Absolute `<common-dir>/worktrees`, where this repo keeps linked worktrees' admin dirs. */
function worktreeAdminRoot(gitRoot: string): string {
  const common = git(['rev-parse', '--git-common-dir'], { cwd: gitRoot });
  return realpathOrSelf(path.join(path.resolve(gitRoot, common), 'worktrees'));
}

/**
 * The worktree path an admin dir's `gitdir` file records. `null` = the file is
 * empty or missing (a link worth repairing); throws on any other read error,
 * which the caller reports rather than guessing.
 */
function readAdminGitdir(adminDir: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf-8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (raw.length === 0) return null;
  return path.isAbsolute(raw) ? raw : path.resolve(adminDir, raw);
}

/**
 * Repair pool entries whose admin dir still exists but whose `gitdir` forward
 * link no longer points back at the entry's folder (#1232).
 *
 * That is the state a move or rename leaves when nobody repaired it by the new
 * path, and it is exactly what the next bare `git worktree prune` destroys:
 * prune sees a `gitdir` naming a folder that is gone and deletes the admin
 * dir, leaving the folder with a `.git` file pointing at nothing (#443). The
 * pool repairs after its own renames; this heals links that went stale some
 * other way, before `claim`, `status`, `replenish` or the pool's own prune act.
 *
 * Only `.pool-state.json` entries directly inside the pool directory are
 * touched. An entry whose admin dir is already gone is not healable here — it
 * stays with the "corrupted" reporting. If the recorded path is a live folder
 * that still links to the same admin dir (a copy of a worktree), the entry is
 * left alone: repairing it would take the admin dir away from the worktree
 * that owns it. Callers hold the pool lock, so a concurrent `claim` rename
 * cannot be healed from a stale snapshot.
 */
function healStaleWorktreeLinks(gitRoot: string, poolDir: string, state: PoolState): HealResult {
  const result: HealResult = { healed: [], errors: [] };
  let adminRoot: string;
  try {
    adminRoot = worktreeAdminRoot(gitRoot);
  } catch (err) {
    result.errors.push(
      `could not resolve the git common dir (${sanitizeReason(messageOf(err))}); ` +
        'stale worktree links were NOT checked'
    );
    return result;
  }

  for (const entry of state.worktrees) {
    const name = sanitizeReason(entry.path);
    const absPath = toAbs(poolDir, entry.path);
    // State paths are contractually bare names inside the pool dir; a
    // hand-edited `../elsewhere` must not make the pool repair a foreign folder.
    if (relativePoolPath(poolDir, absPath, '') === '') {
      result.errors.push(`${name}: path is outside the pool directory; not repaired`);
      continue;
    }
    const dotGit = path.join(absPath, '.git');
    const adminDir = resolveWorktreeAdminDir(absPath);
    // null: gone from disk or no `.git` link. `.git` itself: a whole repo, not
    // a linked worktree. Missing admin dir: corrupted, reported elsewhere.
    if (adminDir === null || adminDir === dotGit || !fs.existsSync(adminDir)) continue;
    const adminReal = realpathOrSelf(adminDir);
    if (path.dirname(adminReal) !== adminRoot) continue; // another repository's worktree

    let recorded: string | null;
    try {
      recorded = readAdminGitdir(adminDir);
    } catch (err) {
      result.errors.push(
        `${name}: cannot read ${path.join(adminDir, 'gitdir')} ` +
          `(${sanitizeReason(messageOf(err))}); not repaired`
      );
      continue;
    }
    if (recorded !== null && realpathOrSelf(recorded) === realpathOrSelf(dotGit)) continue;

    if (recorded !== null && fs.existsSync(recorded)) {
      const otherFolder = path.dirname(recorded);
      const otherAdmin = resolveWorktreeAdminDir(otherFolder);
      if (otherAdmin !== null && realpathOrSelf(otherAdmin) === adminReal) {
        result.errors.push(
          `${name}: shares its git admin dir (${adminReal}) with ${sanitizeReason(otherFolder)}; ` +
            'not repaired. One of the two folders is a copy: remove the copy, or run ' +
            `'git worktree repair ${absPath}' once you have confirmed it is the live checkout`
        );
        continue;
      }
    }

    try {
      git(['worktree', 'repair', absPath], { cwd: gitRoot });
      result.healed.push({
        name,
        path: absPath,
        staleGitdir: recorded === null ? null : sanitizeReason(recorded),
      });
    } catch (err) {
      result.errors.push(`${name}: git worktree repair failed: ${sanitizeReason(messageOf(err))}`);
    }
  }
  return result;
}

/**
 * `healStaleWorktreeLinks` under the pool lock, for commands that do not
 * otherwise take it. Never fatal: a busy lock or a pool with no state file
 * yet means nothing is healed this time, and the reason is reported.
 */
function healUnderLock(gitRoot: string, poolDir: string): HealResult {
  if (!fs.existsSync(getStatePath(poolDir))) return { healed: [], errors: [] };
  try {
    return withLock(poolDir, (state) => ({
      state,
      result: healStaleWorktreeLinks(gitRoot, poolDir, state),
    }));
  } catch (err) {
    return {
      healed: [],
      errors: [`stale-link check skipped: ${sanitizeReason(messageOf(err))}`],
    };
  }
}

/**
 * Drop the git metadata of pool worktrees whose folder is gone — the job a
 * repo-wide `git worktree prune` used to do here, scoped so it cannot repeat
 * #1232. It never runs `git worktree prune`: that also deletes the admin dir
 * of any worktree in the repo that was moved without a repair, the pool's or
 * not. Instead, per admin dir of this repo:
 *
 * - its recorded folder must be directly inside the pool directory (worktrees
 *   elsewhere are never touched) and gone from disk;
 * - if a folder in the pool directory still links to that admin dir, it was
 *   moved, not removed: repair it by its path instead;
 * - only then is the metadata cleared, with `git worktree remove --force` on
 *   the recorded path (which works on a missing folder).
 *
 * Callers heal pool entries first (`healStaleWorktreeLinks`); this catches the
 * rest. Returns one line per action or refusal, for the caller to report.
 */
function pruneGonePoolWorktrees(gitRoot: string, poolDir: string): string[] {
  const notes: string[] = [];
  let adminRoot: string;
  try {
    adminRoot = worktreeAdminRoot(gitRoot);
  } catch (err) {
    return [`metadata cleanup skipped: ${sanitizeReason(messageOf(err))}`];
  }
  if (!fs.existsSync(adminRoot)) return notes;
  const poolReal = realpathOrSelf(poolDir);

  // Which admin dir each folder in the pool dir links to.
  const linkedFrom = new Map<string, string>();
  if (fs.existsSync(poolDir)) {
    for (const d of fs.readdirSync(poolDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const folder = path.join(poolDir, d.name);
      const admin = resolveWorktreeAdminDir(folder);
      if (admin !== null && admin !== path.join(folder, '.git')) {
        linkedFrom.set(realpathOrSelf(admin), folder);
      }
    }
  }

  for (const d of fs.readdirSync(adminRoot, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const adminDir = path.join(adminRoot, d.name);
    let recorded: string | null;
    try {
      recorded = readAdminGitdir(adminDir);
    } catch {
      continue; // unreadable: leave it for a human
    }
    if (recorded === null) continue;
    const folder = path.dirname(recorded);
    if (realpathOrSelf(path.dirname(folder)) !== poolReal || fs.existsSync(folder)) continue;

    const movedTo = linkedFrom.get(realpathOrSelf(adminDir));
    try {
      if (movedTo !== undefined) {
        git(['worktree', 'repair', movedTo], { cwd: gitRoot });
        notes.push(`repaired moved worktree ${sanitizeReason(movedTo)} instead of pruning it`);
      } else {
        git(['worktree', 'remove', '--force', folder], { cwd: gitRoot });
      }
    } catch (err) {
      notes.push(
        `could not clean up metadata for ${sanitizeReason(folder)}: ${sanitizeReason(messageOf(err))}`
      );
    }
  }
  return notes;
}

/**
 * Absolute worktree path -> checked-out branch, from `git worktree list`.
 * A registered worktree with a detached HEAD maps to `null`.
 */
function listWorktreeBranches(gitRoot: string): Map<string, string | null> {
  const map = new Map<string, string | null>();
  let output: string;
  try {
    output = git(['worktree', 'list', '--porcelain'], { cwd: gitRoot });
  } catch {
    return map;
  }
  let current: string | null = null;
  for (const raw of output.split('\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('worktree ')) {
      current = realpathOrSelf(line.slice('worktree '.length));
      map.set(current, null);
    } else if (current !== null && line.startsWith('branch ')) {
      map.set(current, line.slice('branch '.length).replace(/^refs\/heads\//, ''));
    } else if (line === '') {
      current = null;
    }
  }
  return map;
}

/** Everything the provenance check needs, gathered once per command. */
interface OwnershipContext {
  gitRoot: string;
  poolDir: string;
  state: PoolState;
  branches: Map<string, string | null>;
}

function buildOwnershipContext(
  gitRoot: string,
  poolDir: string,
  state?: PoolState
): OwnershipContext {
  return {
    gitRoot,
    poolDir,
    state: state ?? readState(poolDir),
    branches: listWorktreeBranches(gitRoot),
  };
}

export interface PoolDirEntryReport extends PoolDirClassification {
  /** Directory name inside the pool directory. */
  name: string;
  /** Absolute path on disk. */
  path: string;
  /** Branch checked out there, or `null`. */
  branch: string | null;
}

/** Classify one absolute path against the pool's provenance rules. */
function classifyPath(ctx: OwnershipContext, absPath: string): PoolDirEntryReport {
  const resolved = realpathOrSelf(absPath);
  const name = path.basename(resolved);
  const poolDirReal = realpathOrSelf(ctx.poolDir);

  if (path.dirname(resolved) !== poolDirReal) {
    return {
      name,
      path: resolved,
      branch: ctx.branches.get(resolved) ?? null,
      provenance: 'foreign',
      owned: false,
      broken: false,
      reason: `outside the pool directory (${poolDirReal})`,
    };
  }

  const registered = ctx.branches.has(resolved);
  const classification = classifyPoolDirEntry({
    name,
    branch: ctx.branches.get(resolved) ?? null,
    registered,
    existsOnDisk: fs.existsSync(resolved),
    stateEntry: ctx.state.worktrees.find((w) => w.path === name) ?? null,
    adminDirMissing: registered ? false : isWorktreeAdminDirMissing(resolved),
  });

  return {
    name,
    path: resolved,
    branch: ctx.branches.get(resolved) ?? null,
    ...classification,
  };
}

/** Every directory inside the pool directory, classified. */
function scanPoolDir(ctx: OwnershipContext): PoolDirEntryReport[] {
  if (!fs.existsSync(ctx.poolDir)) return [];
  const reports: PoolDirEntryReport[] = [];
  for (const entry of fs.readdirSync(ctx.poolDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
      continue;
    }
    reports.push(classifyPath(ctx, path.join(ctx.poolDir, entry.name)));
  }
  return reports;
}

/**
 * Split the pool directory into the two things worth reporting: worktrees the
 * pool did not create, and entries corrupted on disk (#443).
 *
 * A corrupted entry is listed only under `broken` — reporting it as foreign as
 * well would read as two separate problems with one directory.
 */
function reportPoolDirEntries(
  gitRoot: string,
  poolDir: string,
  state?: PoolState
): { foreign: PoolDirEntryReport[]; broken: PoolDirEntryReport[] } {
  const entries = scanPoolDir(buildOwnershipContext(gitRoot, poolDir, state));
  const broken = entries.filter((e) => e.broken);
  const brokenPaths = new Set(broken.map((e) => e.path));
  return {
    foreign: entries.filter((e) => !e.owned && !brokenPaths.has(e.path)),
    broken,
  };
}

/**
 * Corrupted pool directories: still on disk, but git has no admin dir for them
 * (#443). Reported so a broken pool is visible rather than surfacing as a raw
 * `fatal: not a git repository` from whichever command touched it first.
 */
export function findBrokenEntries(): PoolDirEntryReport[] {
  const gitRoot = findGitRoot();
  const poolDir = resolvePoolDirSync(gitRoot);
  return reportPoolDirEntries(gitRoot, poolDir).broken;
}

// --- Destroy helper ---

/**
 * Remove a worktree the pool created. Refuses anything it cannot prove is the
 * pool's own — the caller is expected to report the refusal, not swallow it.
 */
function destroyWorktree(ctx: OwnershipContext, tempBranch: string | null, absPath: string): void {
  const classification = classifyPath(ctx, absPath);
  if (!classification.owned) {
    throw new Error(
      `Refusing to remove ${absPath}: ${classification.reason}. ` +
        'The worktree pool only removes worktrees it created.'
    );
  }

  try {
    git(['worktree', 'remove', absPath, '--force'], { cwd: ctx.gitRoot });
  } catch {
    fs.rmSync(absPath, { recursive: true, force: true });
    // Clear just this worktree's metadata — `remove` accepts a missing folder.
    // Never a repo-wide `git worktree prune`: it would also delete the admin
    // dir of every other worktree moved without a repair (#1232).
    try {
      git(['worktree', 'remove', absPath, '--force'], { cwd: ctx.gitRoot });
    } catch {
      // not a registered worktree after all; nothing left to clear
    }
  }
  deletePoolTempBranch(ctx.gitRoot, tempBranch);
}

/**
 * Delete a `pool/spare-*` branch. Any other ref is left alone — a corrupt or
 * hand-edited `.pool-state.json` must not be able to delete a real branch.
 */
function deletePoolTempBranch(gitRoot: string, branch: string | null | undefined): void {
  if (!isPoolTempBranch(branch)) return;
  try {
    git(['branch', '-D', branch as string], { cwd: gitRoot });
  } catch {
    // branch may not exist
  }
}

// --- Public operations ---

export interface ReplenishResult {
  created: number;
  /** Spare-creation failures. */
  errors: string[];
  /** Pool entries whose stale admin `gitdir` link was repaired first (#1232). */
  healed: HealedLink[];
  /** Stale links found but not repaired, or a check that could not run. */
  healErrors: string[];
}

/**
 * Pre-warm spares up to the target (or `count`). Repairs pool entries with a
 * stale admin `gitdir` link before creating anything (#1232) — see
 * `healStaleWorktreeLinks`; what it did is in `healed` / `healErrors`.
 */
export async function replenish(count?: number, _parallel = false): Promise<ReplenishResult> {
  const gitRoot = findGitRoot();
  const cfg = readPoolFileConfig(gitRoot);
  const poolDir = await resolvePoolDir(gitRoot, { interactive: true });
  fs.mkdirSync(poolDir, { recursive: true });

  const heal = healUnderLock(gitRoot, poolDir);
  const healed = heal.healed;
  const healErrors = heal.errors;

  git(['fetch', remoteForBaseRef(cfg.base_ref)], { cwd: gitRoot });

  let toCreate: number;
  if (count !== undefined) {
    toCreate = count;
  } else {
    const state = readState(poolDir);
    toCreate = getSparesNeeded(state);
  }

  if (toCreate <= 0) {
    return { created: 0, errors: [], healed, healErrors };
  }

  const errors: string[] = [];
  let created = 0;

  const createOne = (): void => {
    const id = generateId();
    const absWorktreePath = toAbs(poolDir, id);
    const tempBranch = `pool/spare-${id}`;

    const baseCommit = withLock(poolDir, (state) => {
      const sha = git(['rev-parse', cfg.base_ref], { cwd: gitRoot });
      const wt: PoolWorktree = {
        id,
        path: id,
        status: 'creating',
        temp_branch: tempBranch,
        base_commit: sha,
        warmed_at: new Date().toISOString(),
        assigned_to_issue: null,
        assigned_branch: null,
      };
      return { state: addWorktree(state, wt), result: sha };
    });

    try {
      git(['branch', tempBranch, cfg.base_ref], { cwd: gitRoot });
      git(['worktree', 'add', absWorktreePath, tempBranch], {
        cwd: gitRoot,
      });

      withLock(poolDir, (state) => ({
        state: updateWorktree(state, id, { status: 'warming' }),
        result: undefined,
      }));

      copyEnvFiles(gitRoot, absWorktreePath);

      runWarmCommands(absWorktreePath, cfg);

      withLock(poolDir, (state) => ({
        state: updateWorktree(state, id, {
          status: 'warm',
          warmed_at: new Date().toISOString(),
          base_commit: baseCommit,
        }),
        result: undefined,
      }));

      created++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Failed to create ${id}: ${msg}`);
      try {
        destroyWorktree(buildOwnershipContext(gitRoot, poolDir), tempBranch, absWorktreePath);
      } catch (cleanupErr) {
        // A refusal here means the path is not provably ours — say so rather
        // than deleting it anyway.
        errors.push(
          `Could not clean up ${id}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`
        );
      }
      withLock(poolDir, (state) => ({
        state: removeWorktree(state, id),
        result: undefined,
      }));
    }
  };

  // Note: createOne uses execFileSync so parallelism is not possible in a single
  // process. The --parallel flag is reserved for future async implementation.
  for (let i = 0; i < toCreate; i++) {
    createOne();
  }

  return { created, errors, healed, healErrors };
}

export interface ClaimResult {
  /** Absolute path of the claimed worktree. */
  path: string;
  /**
   * Warm entries passed over because they are corrupted on disk (#443). The
   * claim still succeeds; these are reported so the pool can be repaired.
   */
  broken: PoolDirEntryReport[];
  /**
   * Warm entries passed over because their directory no longer exists on disk
   * (removed outside the pool). Handing one out used to run git with a
   * nonexistent `cwd`, which Node reports as `spawnSync git ENOENT`.
   */
  missing: string[];
  /** Pool entries whose stale admin `gitdir` link was repaired first (#1232). */
  healed: HealedLink[];
  /** Stale links found but deliberately not repaired, or whose repair failed. */
  healErrors: string[];
}

/** Thrown by `claim` when the folder it would rename the worktree to already exists. */
export class ClaimTargetExistsError extends Error {
  constructor(
    public readonly worktreePath: string,
    public readonly targetPath: string
  ) {
    super(
      `Claim target already exists: ${targetPath}. The warm worktree ${worktreePath} ` +
        'was NOT renamed and has been released back to the pool. Move or remove the ' +
        'existing directory, or claim with a different branch name.'
    );
    this.name = 'ClaimTargetExistsError';
  }
}

/** Warm state entries whose directory is gone from disk — what claim skips. */
export function findMissingWarmEntries(): string[] {
  const gitRoot = findGitRoot();
  const poolDir = resolvePoolDirSync(gitRoot);
  return readState(poolDir)
    .worktrees.filter((w) => w.status === 'warm' && !fs.existsSync(toAbs(poolDir, w.path)))
    .map((w) => w.path);
}

/**
 * Hand out a warm worktree on a new `branch`, renamed to the branch's
 * directory name. Repairs stale worktree links of pool entries first (#1232).
 * Returns `null` when no usable warm entry exists.
 *
 * @throws ClaimTargetExistsError when a folder with the target name already
 *   exists; the entry goes back to `warm`, unrenamed, on its temp branch.
 */
export function claim(issue: number, branch: string): ClaimResult | null {
  const gitRoot = findGitRoot();
  const cfg = readPoolFileConfig(gitRoot);
  const poolDir = resolvePoolDirSync(gitRoot);

  // A warm entry whose directory lost its git admin dir would fail every git
  // command with a raw `fatal: not a git repository`. Skip it and take the
  // next warm spare instead, reporting what was passed over.
  // A warm entry whose directory is gone from disk entirely is skipped too:
  // every git call below runs with it as `cwd`, and a missing `cwd` surfaces
  // as a misleading `spawnSync git ENOENT`.
  const brokenSkipped: PoolDirEntryReport[] = [];
  const missingSkipped: string[] = [];
  let heal: HealResult = { healed: [], errors: [] };
  const result = withLock(poolDir, (state) => {
    // Heal before the ownership context reads `git worktree list`: a repaired
    // entry is then listed under its real path (#1232).
    heal = healStaleWorktreeLinks(gitRoot, poolDir, state);
    const ctx = buildOwnershipContext(gitRoot, poolDir, state);
    const claimed = claimFromState(state, issue, branch, (candidate) => {
      if (!fs.existsSync(toAbs(poolDir, candidate.path))) {
        missingSkipped.push(candidate.path);
        return false;
      }
      const report = classifyPath(ctx, toAbs(poolDir, candidate.path));
      if (!report.broken) return report.owned;
      brokenSkipped.push(report);
      return false;
    });
    if (!claimed) return { state, result: null };
    return { state: claimed.state, result: claimed.worktree };
  });

  if (!result) return null;

  const worktree = result;
  const absPath = toAbs(poolDir, worktree.path);
  const branchDir = branch.replace(/\//g, '-');
  const newAbsPath = toAbs(poolDir, branchDir);
  let preparing = false;
  let createdBranch = false;
  let renamed = false;

  try {
    // Never hand out a folder that is not the claimed worktree (#1232). Checked
    // before anything mutates the worktree, so a refusal leaves it untouched.
    if (absPath !== newAbsPath && fs.existsSync(newAbsPath)) {
      throw new ClaimTargetExistsError(absPath, newAbsPath);
    }

    // Check freshness
    const currentBase = git(['rev-parse', cfg.base_ref], { cwd: gitRoot });
    if (worktree.base_commit !== currentBase) {
      const lockChanged = lockfileChangedSince(gitRoot, worktree.base_commit, absPath, cfg);

      git(['fetch', remoteForBaseRef(cfg.base_ref)], { cwd: absPath });
      git(['reset', '--hard', cfg.base_ref], { cwd: absPath });

      if (lockChanged) {
        preparing = true;
        clearTestEnv(absPath);
        runWarmCommands(absPath, cfg);
        preparing = false;
      }
    }

    // Create issue branch
    git(['checkout', '-b', branch], { cwd: absPath });
    createdBranch = true;

    // Rename directory.
    // `git worktree repair` must be given the *new* path: a pathless repair
    // only fixes the worktree->repo back-link, leaving the repo-side
    // `.git/worktrees/<id>/gitdir` forward link pointing at the old location.
    // The next `git worktree prune` then sees a dangling gitdir, deletes the
    // admin dir, and the renamed worktree is corrupted (#443).
    if (absPath !== newAbsPath) {
      // Re-checked: the target may have appeared during the freshness reset.
      if (fs.existsSync(newAbsPath)) {
        throw new ClaimTargetExistsError(absPath, newAbsPath);
      }
      // Under the pool lock, so another command's stale-link heal never sees
      // the window between the rename and the repair.
      withLock(poolDir, (state) => {
        fs.renameSync(absPath, newAbsPath);
        renamed = true;
        git(['worktree', 'repair', newAbsPath], { cwd: gitRoot });
        // GC must see the assigned worktree while a claim hook runs.
        return {
          state: updateWorktree(state, worktree.id, { path: branchDir }),
          result: undefined,
        };
      });
    }

    preparing = true;
    prepareClaim(newAbsPath, cfg);
    preparing = false;

    // Delete temp branch
    try {
      git(['branch', '-d', worktree.temp_branch], { cwd: gitRoot });
    } catch {
      // may already be deleted
    }

    return {
      path: newAbsPath,
      broken: brokenSkipped,
      missing: missingSkipped,
      healed: heal.healed,
      healErrors: heal.errors,
    };
  } catch (err) {
    // Revert the claim: move the folder back if it was renamed, put it back on
    // its temp branch and drop the issue branch this claim created — or the
    // next claim of the same branch collides on it. If any of that fails the
    // entry is in an unknown state: mark it broken rather than warm.
    let revertError: string | null = null;
    try {
      if (renamed) {
        withLock(poolDir, (state) => {
          fs.renameSync(newAbsPath, absPath);
          git(['worktree', 'repair', absPath], { cwd: gitRoot });
          return {
            state: updateWorktree(state, worktree.id, { path: worktree.path }),
            result: undefined,
          };
        });
      }
      if (createdBranch) {
        if (
          cfg.claim_commands &&
          git(['status', '--porcelain', '--untracked-files=no'], { cwd: absPath })
        )
          throw new Error('Tracked changes after claim failure');
        git(['checkout', worktree.temp_branch], { cwd: absPath });
        git(['branch', '-D', branch], { cwd: absPath });
      }
    } catch (revertErr) {
      revertError = sanitizeReason(messageOf(revertErr));
    }
    withLock(poolDir, (state) => ({
      state: updateWorktree(
        state,
        worktree.id,
        revertError === null && !preparing
          ? { status: 'warm', assigned_to_issue: null, assigned_branch: null }
          : {
              status: 'broken',
              path: relativePoolPath(
                poolDir,
                fs.existsSync(absPath) ? absPath : newAbsPath,
                worktree.path
              ),
              broken_step: 'claim-revert',
              broken_reason:
                revertError === null
                  ? 'Claim preparation failed; possible lingering hook processes'
                  : `claim failed (${sanitizeReason(messageOf(err))}); revert failed: ${revertError}`,
            }
      ),
      result: undefined,
    }));
    if (revertError !== null) {
      throw new Error(
        `${messageOf(err)} — reverting the claim also failed (${revertError}); ` +
          `pool entry ${worktree.id} is marked broken`
      );
    }
    throw err;
  }
}

/**
 * What a successful `return` verified before exiting (#453 AC2). Every field
 * is checked against reality after the state write, not assumed from the fact
 * that no step threw.
 */
export interface ReturnVerification {
  /** Entry status re-read from `.pool-state.json` — must be `warm`. */
  entry_status: WorktreeStatus | 'missing';
  /**
   * No *tracked* file in the recycled directory is modified. Untracked files
   * are deliberately not counted: `git clean -fd` runs before the warm
   * commands, so anything untracked at this point is warm-command output, and
   * `replenish` marks exactly that state `warm` without complaint. Failing
   * here on it would make `return` stricter than the path that created the
   * spare in the first place.
   */
  directory_clean: boolean;
  /** Offending `git status --porcelain` entries when `directory_clean` is false. */
  dirty_entries: string[];
  /** Branch actually checked out — must be the new `pool/spare-*` temp branch. */
  checked_out_branch: string | null;
  /** The temp branch the recycle intended to leave behind. */
  expected_branch: string;
}

/** Outcome of a successful `returnWorktree`. */
export interface ReturnResult {
  /** New pool entry id after recycling. */
  id: string;
  /** Absolute path the recycled worktree now lives at. */
  path: string;
  /** The self-check that ran before this result was returned. */
  verification: ReturnVerification;
  /**
   * Processes killed before the recycle (imboard-ai/ai-dossier#760) — a dev
   * server, jest run, or vite server started inside the worktree by a
   * verification step, which would otherwise outlive it. Empty when nothing
   * was found running.
   */
  killedProcesses: KilledProcess[];
  /**
   * Non-fatal kill failures (e.g. EPERM sending a signal) — a process that
   * could not be confirmed dead. Empty on a clean kill or when nothing was
   * found running; never throws the return over this, but an operator
   * reading only `killedProcesses` would otherwise see `[]` and read a
   * refused kill as "nothing was running."
   */
  killErrors: string[];
  /**
   * Pids that matched but were excluded because they are this process or an
   * ancestor of it (imboard-ai/ai-dossier#763) — reported so an operator can
   * see the exclusion happened rather than reading a shorter-than-expected
   * `killedProcesses` list as a scan failure. Routinely non-empty: the CLI's
   * own invocation (`return --path <wt>`) has `<wt>` in its own command line.
   */
  skippedSelfOrAncestor: number[];
}

/**
 * A `return` that failed, tagged with the step that failed (#453 AC1). The
 * lookup step leaves assignments unchanged (entryId is null). After lookup,
 * the pool entry has been left in `status: 'broken'`
 * — and the worktree directory is deliberately NOT destroyed, so the failure
 * is inspectable and `gc` can clear it deliberately.
 *
 * `markError` is the one case where that promise could not be kept: the
 * broken-marking write itself failed. Callers must report it rather than
 * assume the entry is marked, or they reproduce the very bug #453 is about.
 */
export class ReturnFailure extends Error {
  readonly step: ReturnStep;
  readonly entryId: string | null;
  readonly worktreePath: string;
  /** Why the entry could NOT be marked broken, or `null` when marked or refused at lookup. */
  readonly markError: string | null;
  /** Processes killed before the failure (imboard-ai/ai-dossier#760), if any. */
  readonly killedProcesses: KilledProcess[];
  /** Non-fatal kill failures before the failure, if any — see `ReturnResult.killErrors`. */
  readonly killErrors: string[];
  /** See `ReturnResult.skippedSelfOrAncestor` (imboard-ai/ai-dossier#763). */
  readonly skippedSelfOrAncestor: number[];

  constructor(
    step: ReturnStep,
    worktreePath: string,
    entryId: string | null,
    cause: unknown,
    markError: string | null = null,
    killedProcesses: KilledProcess[] = [],
    killErrors: string[] = [],
    skippedSelfOrAncestor: number[] = []
  ) {
    super(`return failed at step '${step}': ${messageOf(cause)}`, { cause });
    this.name = 'ReturnFailure';
    this.step = step;
    this.entryId = entryId;
    this.worktreePath = worktreePath;
    this.markError = markError;
    this.killedProcesses = killedProcesses;
    this.killErrors = killErrors;
    this.skippedSelfOrAncestor = skippedSelfOrAncestor;
  }
}

/** Run `fn`, tagging any throw with the step it happened in. */
function step<T>(name: ReturnStep, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    // Kept so that if a step is ever nested inside another, the innermost
    // attribution wins rather than being overwritten by its caller.
    if (err instanceof StepError) throw err;
    throw new StepError(name, err);
  }
}

/**
 * Async counterpart of {@link step}. `step` only catches a SYNCHRONOUS
 * throw from `fn` — an async `fn` that rejects returns a rejected promise
 * `step` never observes, so its `try/catch` cannot attribute the failure to
 * `name`. Used for `kill-processes` (imboard-ai/ai-dossier#763), the one
 * async action in `returnWorktree`.
 */
async function asyncStep<T>(name: ReturnStep, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof StepError) throw err;
    throw new StepError(name, err);
  }
}

/** Internal carrier so `step` can attribute a failure without unwinding twice. */
class StepError extends Error {
  readonly step: ReturnStep;
  constructor(stepName: ReturnStep, cause: unknown) {
    super(messageOf(cause), { cause });
    this.name = 'StepError';
    this.step = stepName;
  }
}

/** Branch checked out at `absPath`, or `null` when it cannot be determined. */
function currentBranchOf(absPath: string): string | null {
  try {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: absPath });
    return branch === 'HEAD' ? null : branch;
  } catch {
    return null;
  }
}

/**
 * Tracked-file cleanliness of `absPath`. A git failure is reported as an error
 * rather than as "dirty" — telling an operator to look for uncommitted changes
 * that do not exist is the wrong place to send them.
 */
function inspectWorktreeCleanliness(absPath: string): { clean: boolean; entries: string[] } {
  let output: string;
  try {
    output = git(['status', '--porcelain', '--untracked-files=no'], { cwd: absPath });
  } catch (err) {
    return { clean: false, entries: [`git status failed: ${messageOf(err)}`] };
  }
  const entries = output.length === 0 ? [] : output.split('\n');
  return { clean: entries.length === 0, entries };
}

/**
 * Verify a finished recycle against reality (#453 AC2). Separate from
 * `returnWorktree` so the rules are readable and testable on their own.
 */
function verifyRecycled(
  poolDir: string,
  newId: string,
  newAbsPath: string,
  newTempBranch: string
): ReturnVerification {
  const committed = readState(poolDir).worktrees.find((w) => w.id === newId);
  const cleanliness = inspectWorktreeCleanliness(newAbsPath);
  const result: ReturnVerification = {
    entry_status: committed?.status ?? 'missing',
    directory_clean: cleanliness.clean,
    dirty_entries: cleanliness.entries,
    checked_out_branch: currentBranchOf(newAbsPath),
    expected_branch: newTempBranch,
  };

  const problems: string[] = [];
  if (result.entry_status !== 'warm') {
    problems.push(`entry status is '${result.entry_status}', expected 'warm'`);
  }
  if (!result.directory_clean) {
    problems.push(
      `directory ${newAbsPath} is not clean: ${result.dirty_entries.slice(0, 5).join(', ')}`
    );
  }
  if (result.checked_out_branch !== newTempBranch) {
    problems.push(
      `checked-out branch is '${result.checked_out_branch ?? 'detached HEAD'}', ` +
        `expected '${newTempBranch}'`
    );
  }
  if (problems.length > 0) {
    throw new Error(`post-return self-check failed: ${problems.join('; ')}`);
  }
  return result;
}

/**
 * Mark a pool entry `broken` after a failed recycle. Returns `null` on
 * success, or the reason the mark itself failed — never throws, because the
 * caller is already reporting a failure and must not lose it, but never
 * silently either: an unmarked entry is the #453 bug.
 */
function markEntryBroken(
  poolDir: string,
  entryId: string,
  updates: Partial<PoolWorktree>
): string | null {
  try {
    withLock(poolDir, (state) => ({
      state: updateWorktree(state, entryId, updates),
      result: undefined,
    }));
    return null;
  } catch (err) {
    return messageOf(err);
  }
}

/**
 * Recycle an assigned worktree back to `warm`. The optional expectation is checked
 * under the recycling lock. A lookup refusal preserves the original assignment.
 *
 * Once lookup succeeds (#453), it either finishes and returns a verified
 * `warm` entry, or it leaves the entry `broken` and throws a `ReturnFailure`
 * naming the step. It never leaves the entry `assigned`, never reports success
 * over an unverified pool, and — unlike the pre-#453 behaviour — never
 * destroys the worktree on failure. A broken entry keeps its provenance
 * (recorded id, actual on-disk path, a pool-owned temp branch) so `status`
 * shows it and `gc` can remove it.
 */
export async function returnWorktree(
  worktreePath: string,
  expected?: { issue: number; branch: string; id: string }
): Promise<ReturnResult> {
  const gitRoot = findGitRoot();
  const cfg = readPoolFileConfig(gitRoot);
  const poolDir = resolvePoolDirSync(gitRoot);
  const absPath = path.resolve(worktreePath);

  const newId = generateId();
  const newTempBranch = `pool/spare-${newId}`;
  const newAbsPath = toAbs(poolDir, newId);

  // Look up the entry and mark it `recycling`, atomically. This is the one
  // failure with no entry to mark broken — there is no entry — but it still
  // speaks the ReturnFailure contract so the CLI and library callers get the
  // step name rather than a bare internal error.
  let entry: PoolWorktree;
  try {
    entry = withLock(poolDir, (state) => {
      const found = state.worktrees.find((w) => toAbs(poolDir, w.path) === absPath);
      if (!found) {
        throw new Error(
          `Worktree not found in pool state: ${worktreePath} (resolved to ${absPath}); ` +
            `pool dir ${poolDir} tracks ${state.worktrees.length} entries`
        );
      }
      if (
        expected &&
        (state.worktrees.filter((w) => w.id === found.id || claimsPath(poolDir, w, absPath))
          .length !== 1 ||
          found.id !== expected.id ||
          found.status !== 'assigned' ||
          found.assigned_to_issue !== expected.issue ||
          found.assigned_branch !== expected.branch ||
          git(['symbolic-ref', 'HEAD'], { cwd: absPath }).trim() !==
            `refs/heads/${expected.branch}`)
      ) {
        throw new Error('Pool assignment or checked-out branch changed before return');
      }
      if (found.status === 'broken') throw new Error('Cannot return a quarantined worktree');
      return {
        state: updateWorktree(state, found.id, { status: 'recycling' }),
        result: { ...found },
      };
    });
  } catch (err) {
    throw new ReturnFailure('lookup', absPath, null, err);
  }

  // Where the directory, its branch and its state row actually are right now.
  // Updated as the steps progress so a failure after a partial rename — or
  // after `commit-state` has already renamed the entry id — records the truth
  // rather than the values we started from.
  let livePath = absPath;
  let liveTempBranch = entry.temp_branch;
  let liveId = entry.id;
  let killedProcesses: KilledProcess[] = [];
  let killErrors: string[] = [];
  let skippedSelfOrAncestor: number[] = [];

  try {
    // First step, before anything else touches the worktree (#760): a
    // verification step's dev server, jest run, or vite server must not
    // outlive the recycle. Scoped to exactly this worktree's absolute path —
    // never the whole pool directory — so a sibling worktree is untouched.
    // Guarded (#763): refuses an empty/root/git-root/outside-pool-dir target
    // before ever touching `/proc` — every current caller already derives a
    // safe path, so this is defense in depth, not a path expected to fire.
    const killResult = await asyncStep('kill-processes', async () => {
      assertWorktreeKillRootSafe(livePath, gitRoot, poolDir);
      return killWorktreeProcesses(livePath);
    });
    killedProcesses = killResult.killed;
    killErrors = killResult.errors;
    skippedSelfOrAncestor = killResult.skippedSelfOrAncestor;

    step('fetch', () => git(['fetch', remoteForBaseRef(cfg.base_ref)], { cwd: livePath }));

    step('checkout-temp-branch', () =>
      git(['checkout', '-b', newTempBranch, cfg.base_ref], { cwd: livePath })
    );
    liveTempBranch = newTempBranch;

    step('clean', () => {
      git(['clean', '-fd'], { cwd: livePath });
      clearTestEnv(livePath);
    });

    const assignedBranch = entry.assigned_branch;
    if (assignedBranch) {
      // Best-effort: the branch may already be gone. Anything else is worth
      // saying out loud — a surviving branch collides on the next claim.
      try {
        git(['branch', '-D', assignedBranch], { cwd: livePath });
      } catch (err) {
        const msg = messageOf(err);
        if (!/not found|no branch named/i.test(msg)) {
          console.error(`Warning: could not delete assigned branch '${assignedBranch}': ${msg}`);
        }
      }
    }

    if (livePath !== newAbsPath) {
      step('rename', () => {
        if (fs.existsSync(newAbsPath)) {
          throw new Error(`Recycle target already exists: ${newAbsPath}`);
        }
        fs.renameSync(livePath, newAbsPath);
      });
      livePath = newAbsPath;
      // Repair the moved worktree by its new path — see the note in `claim`;
      // a pathless repair leaves a dangling gitdir for `prune` to delete (#443).
      step('repair', () => git(['worktree', 'repair', newAbsPath], { cwd: gitRoot }));
    }

    const currentBase = step('read-base-commit', () =>
      git(['rev-parse', cfg.base_ref], { cwd: gitRoot })
    );

    step('warm-commands', () => {
      if (lockfileChangedSince(gitRoot, entry.base_commit, newAbsPath, cfg)) {
        runWarmCommands(newAbsPath, cfg);
        clearTestEnv(newAbsPath);
      }
    });

    step('commit-state', () =>
      withLock(poolDir, (state) => ({
        state: updateWorktree(state, liveId, {
          id: newId,
          path: newId,
          status: 'warm',
          temp_branch: newTempBranch,
          base_commit: currentBase,
          warmed_at: new Date().toISOString(),
          assigned_to_issue: null,
          assigned_branch: null,
          broken_step: undefined,
          broken_reason: undefined,
          broken_branch: undefined,
        }),
        result: undefined,
      }))
    );
    // `commit-state` renamed the row. Anything that fails from here on must
    // mark THIS id, or the entry silently stays `warm` and claimable (#453).
    liveId = newId;

    // AC2: verify against reality before claiming success. A pool that only
    // *says* it is warm is what #453 is about.
    return {
      id: newId,
      path: newAbsPath,
      verification: step('verify', () => verifyRecycled(poolDir, newId, newAbsPath, newTempBranch)),
      killedProcesses,
      killErrors,
      skippedSelfOrAncestor,
    };
  } catch (err) {
    const failedStep: ReturnStep = err instanceof StepError ? err.step : 'unknown';
    const cause = err instanceof StepError ? (err.cause ?? err) : err;
    const reason = sanitizeReason(messageOf(cause));

    // Mark broken instead of destroying (#453). The directory stays on disk so
    // the failure can be inspected; the entry points at where the directory
    // actually is so `classifyPoolDirEntry` still calls it ours and `gc` can
    // clear it.
    const onDiskPath = fs.existsSync(livePath) ? livePath : absPath;
    const observedBranch = currentBranchOf(onDiskPath);
    const markError = markEntryBroken(poolDir, liveId, {
      status: 'broken',
      path: relativePoolPath(poolDir, onDiskPath, entry.path),
      // NEVER widen provenance from what happens to be checked out: recording
      // a developer's branch here would make `classifyPoolDirEntry`'s ownership
      // test tautological and hand `gc` a directory it must refuse (#438).
      temp_branch: isPoolTempBranch(observedBranch) ? (observedBranch as string) : liveTempBranch,
      broken_step: failedStep,
      broken_reason: reason,
      broken_branch: observedBranch,
    });

    throw new ReturnFailure(
      failedStep,
      onDiskPath,
      liveId,
      cause,
      markError,
      killedProcesses,
      killErrors,
      skippedSelfOrAncestor
    );
  }
}

export interface RefreshResult {
  refreshed: number;
  /** Worktrees left untouched because provenance could not be confirmed. */
  skipped: PoolDirEntryReport[];
  errors: string[];
}

export function refresh(): RefreshResult {
  const gitRoot = findGitRoot();
  const cfg = readPoolFileConfig(gitRoot);
  const poolDir = resolvePoolDirSync(gitRoot);
  git(['fetch', remoteForBaseRef(cfg.base_ref)], { cwd: gitRoot });

  const state = readState(poolDir);
  const ctx = buildOwnershipContext(gitRoot, poolDir, state);
  const warmWorktrees = state.worktrees.filter((w) => w.status === 'warm');
  let refreshed = 0;
  const skipped: PoolDirEntryReport[] = [];
  const errors: string[] = [];

  for (const wt of warmWorktrees) {
    const absPath = toAbs(poolDir, wt.path);
    // `git reset --hard` destroys uncommitted work, so it is only ever pointed
    // at a directory that still looks like the pool worktree state describes.
    const classification = classifyPath(ctx, absPath);
    if (!classification.owned) {
      skipped.push(classification);
      continue;
    }
    try {
      git(['fetch', remoteForBaseRef(cfg.base_ref)], { cwd: absPath });
      git(['reset', '--hard', cfg.base_ref], { cwd: absPath });
      runWarmCommands(absPath, cfg);

      const newSha = git(['rev-parse', 'HEAD'], { cwd: absPath });
      withLock(poolDir, (state) => ({
        state: updateWorktree(state, wt.id, {
          base_commit: newSha,
          warmed_at: new Date().toISOString(),
        }),
        result: undefined,
      }));
      refreshed++;
    } catch (err) {
      errors.push(
        `Failed to refresh ${wt.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return { refreshed, skipped, errors };
}

export interface GcOptions {
  /** Report what would be removed and exit without touching anything. */
  dryRun?: boolean;
  /** Approve the removal list without prompting. */
  yes?: boolean;
  /** Override TTY detection for the confirmation prompt. */
  interactive?: boolean;
}

export type GcCandidateKind =
  /** Pool worktree past `stale_after_hours` — removed from disk and state. */
  | 'stale'
  /** State row with nothing (of ours) on disk — the row is dropped, disk untouched. */
  | 'orphan-state'
  /** Pool-created directory missing from state — removed from disk. */
  | 'orphan-disk'
  /** Entry a `return` left broken (#453) — removed from disk and state. */
  | 'broken';

export interface GcCandidate {
  kind: GcCandidateKind;
  /** Pool worktree id, or the directory name for a disk-only orphan. */
  id: string;
  /** Absolute path, or `null` when only a state row is dropped. */
  path: string | null;
  /** Branch to delete along with it, when it is one of ours. */
  tempBranch: string | null;
  reason: string;
}

export interface GcResult {
  removed: number;
  staleIds: string[];
  orphanIds: string[];
  /** Entries removed because a `return` had left them broken (#453). */
  brokenIds: string[];
  /** Everything in the pool directory the pool refuses to touch. */
  foreign: PoolDirEntryReport[];
  /** The exact removal list, whether or not it was executed. */
  candidates: GcCandidate[];
  dryRun: boolean;
  /** `true` when confirmation was missing and nothing was removed. */
  aborted: boolean;
  errors: string[];
  /**
   * Processes killed before their worktree was destroyed (#760), across all
   * removed candidates. Empty on a dry run — nothing is killed until the
   * removal actually happens.
   */
  killedProcesses: KilledProcess[];
  /** See `ReturnResult.skippedSelfOrAncestor` (#763), aggregated across all candidates. */
  skippedSelfOrAncestor: number[];
}

function describeGcPlan(candidates: GcCandidate[], foreign: PoolDirEntryReport[]): void {
  if (candidates.length === 0) {
    console.error('Nothing to remove.');
  } else {
    console.error(`Will remove ${candidates.length} item(s):`);
    for (const c of candidates) {
      const target = c.path ?? '(state entry only)';
      console.error(`  [${c.kind}] ${target}`);
      console.error(`      ${c.reason}`);
    }
  }
  if (foreign.length > 0) {
    console.error(`\nForeign, skipped (${foreign.length}) — not created by the pool:`);
    for (const f of foreign) {
      console.error(`  ${f.path}`);
      console.error(`      ${f.reason}`);
    }
  }
}

export async function gc(opts: GcOptions = {}): Promise<GcResult> {
  const gitRoot = findGitRoot();
  const poolDir = resolvePoolDirSync(gitRoot);
  const errors: string[] = [];
  const staleIds: string[] = [];
  const orphanIds: string[] = [];
  const brokenIds: string[] = [];
  let removed = 0;

  const state = readState(poolDir);
  const ctx = buildOwnershipContext(gitRoot, poolDir, state);
  const onDisk = scanPoolDir(ctx);
  const foreign = onDisk.filter((e) => !e.owned);
  const ownedNames = new Set(onDisk.filter((e) => e.owned).map((e) => e.name));

  const candidates: GcCandidate[] = [];
  const claimed = new Set<string>();

  // Entries a `return` left broken (#453). Collected immediately rather than
  // after `stale_after_hours`: they are unusable from the moment they are
  // marked, they occupy `max_pool_size` capacity until removed, and the CLI
  // tells the operator to clear them with `gc`. Still routed through
  // `classifyPath`, the removal plan, and the --yes/TTY confirmation.
  for (const wt of state.worktrees) {
    if (wt.status !== 'broken') continue;
    claimed.add(wt.id);
    const classification = classifyPath(ctx, toAbs(poolDir, wt.path));
    const why =
      `return failed at '${wt.broken_step ?? 'unknown'}': ` +
      `${(wt.broken_reason ?? 'unknown').split('\n')[0]}`;
    candidates.push({
      kind: classification.owned ? 'broken' : 'orphan-state',
      id: wt.id,
      path: classification.owned ? toAbs(poolDir, wt.path) : null,
      tempBranch: wt.temp_branch,
      reason: classification.owned
        ? `${why}; ${classification.reason}`
        : `${why}; directory is ${classification.reason} — directory left on disk`,
    });
  }

  // Stale pool worktrees.
  for (const wt of findStaleWorktrees(state)) {
    if (claimed.has(wt.id)) continue;
    claimed.add(wt.id);
    const classification = classifyPath(ctx, toAbs(poolDir, wt.path));
    if (classification.owned) {
      candidates.push({
        kind: 'stale',
        id: wt.id,
        path: toAbs(poolDir, wt.path),
        tempBranch: wt.temp_branch,
        reason: `stale past ${state.config.stale_after_hours}h (warmed ${wt.warmed_at}); ${classification.reason}`,
      });
    } else {
      // The directory this row points at is no longer ours. Drop the row so the
      // pool is not wedged, but leave the directory alone.
      candidates.push({
        kind: 'orphan-state',
        id: wt.id,
        path: null,
        tempBranch: wt.temp_branch,
        reason: `stale state entry for ${wt.path}, which is ${classification.reason} — directory left on disk`,
      });
    }
  }

  // State rows whose directory is gone (or was never ours).
  for (const wt of state.worktrees) {
    if (claimed.has(wt.id)) continue;
    if (ownedNames.has(wt.path)) continue;
    claimed.add(wt.id);
    const classification = classifyPath(ctx, toAbs(poolDir, wt.path));
    candidates.push({
      kind: 'orphan-state',
      id: wt.id,
      path: null,
      tempBranch: wt.temp_branch,
      reason: `state entry for ${wt.path}: ${classification.reason}`,
    });
  }

  // Pool-created directories with no state row.
  const stateNames = new Set(state.worktrees.map((w) => w.path));
  for (const entry of onDisk) {
    if (!entry.owned || stateNames.has(entry.name)) continue;
    candidates.push({
      kind: 'orphan-disk',
      id: entry.name,
      path: entry.path,
      tempBranch: entry.branch,
      reason: entry.reason,
    });
  }

  describeGcPlan(candidates, foreign);

  const killedProcesses: KilledProcess[] = [];
  const skippedSelfOrAncestor: number[] = [];
  const base = {
    staleIds,
    orphanIds,
    brokenIds,
    foreign,
    candidates,
    errors,
    killedProcesses,
    skippedSelfOrAncestor,
  };

  if (opts.dryRun) {
    console.error('\nDry run — nothing was removed.');
    return { ...base, removed: 0, dryRun: true, aborted: false };
  }

  const confirmation = await confirmOrAbort(candidates.length, 'Remove', opts);
  if (confirmation === 'no-tty') {
    console.error('\nRefusing to remove without confirmation. Re-run with --yes (or --dry-run).');
    return { ...base, removed: 0, dryRun: false, aborted: true };
  }
  if (confirmation === 'declined') {
    console.error('Aborted — nothing was removed.');
    return { ...base, removed: 0, dryRun: false, aborted: true };
  }

  for (const c of candidates) {
    try {
      if (c.kind === 'stale') {
        // A claim may have won while GC waited for confirmation. Reserve
        // the spare before releasing the lock for asynchronous destruction.
        const reserved = withLock(poolDir, (s) => {
          const current = findStaleWorktrees(s).find((w) => w.id === c.id);
          if (
            !current ||
            current.status !== 'warm' ||
            toAbs(poolDir, current.path) !== c.path ||
            !classifyPath(buildOwnershipContext(gitRoot, poolDir, s), c.path).owned
          )
            return { state: s, result: false };
          return {
            state: updateWorktree(s, c.id, {
              status: 'broken',
              broken_reason: 'Stale spare pending GC',
            }),
            result: true,
          };
        });
        if (!reserved) continue;
      }
      if (c.kind === 'orphan-state') {
        // A claim can rename its spare between the state read and directory
        // scan. Never remove an assignment based on the old directory name.
        const observed = state.worktrees.find((w) => w.id === c.id);
        const removedRow = withLock(poolDir, (s) => {
          const current = s.worktrees.find((w) => w.id === c.id);
          if (
            !current ||
            current.path !== observed?.path ||
            current.status !== observed.status ||
            (classifyPath(buildOwnershipContext(gitRoot, poolDir, s), toAbs(poolDir, current.path))
              .owned &&
              fs.existsSync(toAbs(poolDir, current.path)))
          )
            return { state: s, result: false };
          deletePoolTempBranch(gitRoot, c.tempBranch);
          return { state: removeWorktree(s, c.id), result: true };
        });
        if (!removedRow) continue;
        orphanIds.push(c.id);
        removed++;
        continue;
      }
      if (c.path !== null) {
        // Kill before destroy (#760) — a candidate here is about to be
        // `git worktree remove --force`d or `rmSync`'d; anything still
        // running out of it must not survive that as an orphan. Guarded
        // (#763) the same way `returnWorktree` is — see its comment.
        assertWorktreeKillRootSafe(c.path, gitRoot, poolDir);
        const killResult = await killWorktreeProcesses(c.path);
        killedProcesses.push(...killResult.killed);
        errors.push(...killResult.errors);
        skippedSelfOrAncestor.push(...killResult.skippedSelfOrAncestor);
        destroyWorktree(ctx, c.tempBranch, c.path);
      } else {
        deletePoolTempBranch(gitRoot, c.tempBranch);
      }
      if (c.kind !== 'orphan-disk') {
        withLock(poolDir, (s) => ({
          state: removeWorktree(s, c.id),
          result: undefined,
        }));
      }
      if (c.kind === 'stale') staleIds.push(c.id);
      else if (c.kind === 'broken') brokenIds.push(c.id);
      else orphanIds.push(c.id);
      removed++;
    } catch (err) {
      errors.push(
        `Failed to remove ${c.path ?? c.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // Scoped to the pool directory, never a repo-wide prune (#1232).
  errors.push(...pruneGonePoolWorktrees(gitRoot, poolDir));

  return { ...base, removed, dryRun: false, aborted: false };
}

const DEFAULT_REAP_OLDER_THAN_HOURS = 24;

/** Pool entry statuses that represent active, in-progress work — never reap's concern. */
const REAP_ACTIVE_STATUSES: ReadonlySet<WorktreeStatus> = new Set([
  'assigned',
  'recycling',
  'creating',
  'warming',
]);

export interface ReapOptions {
  /** Only kill processes at least this many hours old. Default 24. */
  olderThanHours?: number;
  /** Report what would be killed and exit without touching anything. */
  dryRun?: boolean;
  /** Approve the kill list without prompting. */
  yes?: boolean;
  /** Override TTY detection for the confirmation prompt. */
  interactive?: boolean;
}

export interface ReapCandidate {
  pid: number;
  /** Directory name directly inside the pool directory this process is rooted in. */
  worktree: string;
  /** Best-effort command line. */
  command: string;
  /** Milliseconds since process start, or `null` when it could not be determined. */
  ageMs: number | null;
}

export interface ReapResult {
  /** Orphaned processes meeting the `--older-than` age threshold — what a real run would kill. */
  candidates: ReapCandidate[];
  /** The subset actually killed (empty on a dry run or an aborted run). */
  killed: ReapCandidate[];
  dryRun: boolean;
  /** `true` when confirmation was missing and nothing was killed. */
  aborted: boolean;
  errors: string[];
  /** See `ReturnResult.skippedSelfOrAncestor` (#763) — computed over the whole pool directory. */
  skippedSelfOrAncestor: number[];
}

function describeReapPlan(candidates: ReapCandidate[]): void {
  if (candidates.length === 0) {
    console.error('Nothing to reap.');
    return;
  }
  console.error(`Found ${candidates.length} orphaned process(es):`);
  for (const c of candidates) {
    console.error(`  pid ${c.pid}  age ${formatAge(c.ageMs)}  worktree ${c.worktree}`);
    console.error(`      ${c.command.slice(0, 80)}`);
  }
}

/** Human-readable age for CLI/plan output — hours to one decimal, or 'unknown'. */
export function formatAge(ageMs: number | null): string {
  if (ageMs === null) return 'unknown';
  const hours = ageMs / (60 * 60 * 1000);
  if (hours < 1) return `${Math.max(0, Math.round(ageMs / 60_000))}m`;
  return `${hours.toFixed(1)}h`;
}

/**
 * Collect processes rooted in worktrees the pool owns that are no longer
 * legitimately running — a removed worktree (no longer a registered git
 * worktree), or a pool entry that is not `assigned` (imboard-ai/ai-dossier#760).
 * A currently-assigned, still-registered worktree is active work and is
 * always out of scope here — `return`'s kill-on-recycle covers it once it is
 * actually returned. A worktree the pool does not own (a developer's own
 * checkout sharing the pool directory) is never touched, matching every
 * other command's ownership rule (#438).
 *
 * This is what a host timer calls (`reap --older-than 24`, cron-driven) to
 * collect processes that outlived the worktree, branch, and issue that
 * spawned them.
 */
export async function reap(opts: ReapOptions = {}): Promise<ReapResult> {
  const gitRoot = findGitRoot();
  const poolDir = resolvePoolDirSync(gitRoot);
  const olderThanHours = opts.olderThanHours ?? DEFAULT_REAP_OLDER_THAN_HOURS;
  const cutoffMs = olderThanHours * 60 * 60 * 1000;
  const errors: string[] = [];

  const state = readState(poolDir);
  const ctx = buildOwnershipContext(gitRoot, poolDir, state);

  // Every directory name the pool can vouch for — deliberately BROADER than
  // gc's own `ownedNames` (which only counts current on-disk, provenance-owned
  // entries): reap's whole point is catching processes whose directory is
  // already gone, so this also counts a state row even when its directory is
  // gone (the removed-worktree case), and the pool's own naming pattern
  // outright (covers a state row an earlier `gc` already dropped, leaving
  // only the name pattern as evidence). Named distinctly from gc's set so an
  // edit to one is never mistaken for governing the other.
  const reapEligibleNames = new Set<string>();
  if (fs.existsSync(poolDir)) {
    for (const entry of scanPoolDir(ctx)) {
      if (entry.owned) reapEligibleNames.add(entry.name);
    }
  }
  for (const wt of state.worktrees) {
    reapEligibleNames.add(wt.path);
  }
  const isReapEligibleName = (name: string): boolean =>
    reapEligibleNames.has(name) || isPoolDirName(name);

  const stateByPath = new Map(state.worktrees.map((w) => [w.path, w]));
  const registeredBranches = listWorktreeBranches(gitRoot);

  const allProcesses = fs.existsSync(poolDir) ? findWorktreeProcesses(poolDir) : [];
  const skippedSelfOrAncestor = fs.existsSync(poolDir) ? selfOrAncestorMatches(poolDir) : [];
  const candidates: ReapCandidate[] = [];

  for (const proc of allProcesses) {
    const rootedChild = resolveRootedChild(proc, poolDir);
    if (rootedChild === null) continue;
    const name = firstSegmentUnder(poolDir, rootedChild);
    if (name === null || !isReapEligibleName(name)) continue;

    const absName = toAbs(poolDir, name);
    const isRegistered = registeredBranches.has(realpathOrSelf(absName));
    const status = stateByPath.get(name)?.status;
    // Active, legitimate work — never reap's concern, whether it's actually
    // assigned to an issue or still being created/recycled/warmed by the
    // pool itself (a `return` in progress flips to `recycling` before its
    // own kill step runs, and warm-commands can spawn a fresh install/build
    // partway through — reap must not race that).
    if (isRegistered && status !== undefined && REAP_ACTIVE_STATUSES.has(status)) continue;

    candidates.push({ pid: proc.pid, worktree: name, command: proc.command, ageMs: proc.ageMs });
  }

  const toKill = candidates.filter((c) => c.ageMs === null || c.ageMs >= cutoffMs);

  describeReapPlan(toKill);

  if (opts.dryRun) {
    return {
      candidates: toKill,
      killed: [],
      dryRun: true,
      aborted: false,
      errors,
      skippedSelfOrAncestor,
    };
  }

  const confirmation = await confirmOrAbort(toKill.length, 'Kill', opts);
  if (confirmation === 'no-tty') {
    console.error('\nRefusing to kill without confirmation. Re-run with --yes (or --dry-run).');
    return {
      candidates: toKill,
      killed: [],
      dryRun: false,
      aborted: true,
      errors,
      skippedSelfOrAncestor,
    };
  }
  if (confirmation === 'declined') {
    console.error('Aborted — nothing was killed.');
    return {
      candidates: toKill,
      killed: [],
      dryRun: false,
      aborted: true,
      errors,
      skippedSelfOrAncestor,
    };
  }

  const killResult = await killProcesses(
    toKill.map((c) => ({ pid: c.pid, cwd: null, command: c.command, ageMs: c.ageMs })),
    DEFAULT_KILL_GRACE_MS
  );
  errors.push(...killResult.errors);
  const killedPids = new Set(killResult.killed.map((k) => k.pid));
  const killed = toKill.filter((c) => killedPids.has(c.pid));

  return {
    candidates: toKill,
    killed,
    dryRun: false,
    aborted: false,
    errors,
    skippedSelfOrAncestor,
  };
}

export function status(): ReturnType<typeof getPoolStatus> & {
  pool_dir: string;
  /** Worktrees sharing the pool directory that the pool did not create. */
  foreign: PoolDirEntryReport[];
  /** Directories on disk that git no longer has an admin dir for (#443). */
  broken: PoolDirEntryReport[];
  /** Entries whose stale admin `gitdir` link this call repaired (#1232). */
  healed: HealedLink[];
  /** Stale links found but deliberately not repaired, or whose repair failed. */
  heal_errors: string[];
} {
  const gitRoot = findGitRoot();
  const poolDir = resolvePoolDirSync(gitRoot);
  // Not read-only since #1232: repairs stale worktree links of pool entries
  // (git metadata only, under the pool lock) before classifying, so the
  // report below sees the repaired worktrees. `heal_errors` is snake_case
  // because it is part of the `status --json` contract.
  const heal = healUnderLock(gitRoot, poolDir);
  const state = readState(poolDir);
  const { foreign, broken } = reportPoolDirEntries(gitRoot, poolDir, state);
  return {
    ...getPoolStatus(state),
    pool_dir: poolDir,
    foreign,
    broken,
    healed: heal.healed,
    heal_errors: heal.errors,
  };
}

/**
 * Detect the project environment for `dir`, or — when omitted — for this
 * repo's package root (git root plus `project_subdir` from the pool config).
 */
export function detect(dir?: string): ProjectEnv {
  if (dir) {
    return detectProjectEnv(path.resolve(dir));
  }
  let gitRoot: string;
  try {
    gitRoot = findGitRoot();
  } catch {
    return detectProjectEnv(process.cwd());
  }
  const cfg = readPoolFileConfig(gitRoot);
  return detectProjectEnv(resolveProjectDir(gitRoot, cfg.project_subdir));
}

export async function init(): Promise<{ pool_dir: string }> {
  const gitRoot = findGitRoot();
  const poolDir = await resolvePoolDir(gitRoot, { interactive: true });
  fs.mkdirSync(poolDir, { recursive: true });
  return { pool_dir: poolDir };
}
