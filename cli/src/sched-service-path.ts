/**
 * The PATH a supervisor pins at install time (#1302): the directories the
 * operator asked for (`--path-prepend`, remembered per project), then the
 * installing shell's PATH without what only that shell session has.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeAtomic } from '@ai-dossier/sched';

/**
 * Install-time choices that must survive a re-install from any shell. Not
 * `config.json`: that is the engine's, and `SchedStore.saveConfig` rewrites it
 * field by field, so a key it does not know would be lost.
 */
export const SERVICE_CONFIG_FILE = 'service.json';

/** Under the temp directory or a linked worktree: will not outlive the work that created it. */
export function isEphemeralPath(p: string, tmp: string = os.tmpdir()): boolean {
  return p === tmp || p.startsWith(`${tmp}${path.sep}`) || p.split(path.sep).includes('worktrees');
}

/**
 * A PATH entry that belongs to one login or agent session. Claude Code puts
 * its own per-session directories (`~/.claude/rm-guard/<hash>`, plugin bins)
 * on PATH; `~/.claude/local` is its durable install location and stays.
 */
function isSessionPathEntry(entry: string, tmp: string): boolean {
  return (
    isEphemeralPath(entry, tmp) ||
    isEphemeralPath(entry, '/tmp') ||
    entry.startsWith('/run/user/') ||
    /\/\.claude\/(?!local(\/|$))/.test(entry) ||
    // A directory named by a bare hash or UUID.
    entry
      .split('/')
      .some((part) => /^(?:[0-9a-f]{16,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(part))
  );
}

export interface ServicePath {
  envPath: string;
  /** Absolute entries left out because they would not outlive the installing session. */
  dropped: string[];
}

/**
 * PATH for a long-lived service: `prepend` first, then the captured entries.
 * Absolute entries only (a relative one such as `./node_modules/.bin` would
 * resolve against the service's cwd — the project checkout — letting a repo's
 * files shadow `git`/`gh`), de-duplicated in order.
 */
export function serviceEnvPath(
  raw: string | undefined,
  opts: { prepend?: readonly string[]; nodeDir?: string; tmp?: string } = {}
): ServicePath {
  const tmp = opts.tmp ?? os.tmpdir();
  const kept = new Set<string>(opts.prepend);
  const dropped = new Set<string>();
  for (const entry of (raw ?? '').split(':')) {
    if (!entry.startsWith('/') || kept.has(entry)) continue;
    (isSessionPathEntry(entry, tmp) ? dropped : kept).add(entry);
  }
  // Nothing usable captured: the operator's directories still need the system ones behind them.
  if (kept.size === (opts.prepend?.length ?? 0)) {
    for (const dir of ['/usr/local/bin', '/usr/bin', '/bin']) kept.add(dir);
  }
  // A version manager may reach node through a per-session directory that was just dropped.
  if (opts.nodeDir && dropped.size > 0) kept.add(opts.nodeDir);
  return { envPath: [...kept].join(':'), dropped: [...dropped] };
}

/** Validate and normalize `--path-prepend` values. Throws naming the first unusable one. */
export function normalizePathPrepend(dirs: readonly string[], tmp: string = os.tmpdir()): string[] {
  const out = new Set<string>();
  for (const raw of dirs) {
    const bad = (why: string) => new Error(`--path-prepend ${JSON.stringify(raw)}: ${why}`);
    if (!path.isAbsolute(raw)) throw bad('must be an absolute path');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters cannot go into a unit or crontab
    if (/[:\u0000-\u001f\u007f]/.test(raw)) throw bad('must not contain ":" or control characters');
    const dir = path.resolve(raw);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw bad('is not an existing directory');
    }
    if (isSessionPathEntry(dir, tmp)) {
      throw bad('is a temporary, worktree or per-session directory — it will not survive');
    }
    out.add(dir);
  }
  return [...out];
}

/**
 * The remembered `--path-prepend` directories; `[]` when none were ever set.
 * Throws on an unreadable file — installing without them would silently drop
 * exactly what the operator asked to keep.
 */
export function readPathPrepend(stateDir: string): string[] {
  const file = path.join(stateDir, SERVICE_CONFIG_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  let dirs: unknown;
  try {
    dirs = (JSON.parse(text) as { path_prepend?: unknown } | null)?.path_prepend;
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${(err as Error).message}) — fix or delete it`);
  }
  const valid = (d: unknown): d is string =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: same rule as normalizePathPrepend
    typeof d === 'string' && d.startsWith('/') && !/[:\u0000-\u001f\u007f]/.test(d);
  if (!Array.isArray(dirs) || !dirs.every(valid)) {
    throw new Error(
      `${file}: path_prepend must be a list of absolute directories — fix or delete it`
    );
  }
  return dirs;
}

export function writePathPrepend(stateDir: string, dirs: readonly string[]): void {
  writeAtomic(
    path.join(stateDir, SERVICE_CONFIG_FILE),
    `${JSON.stringify({ path_prepend: dirs }, null, 2)}\n`
  );
}
