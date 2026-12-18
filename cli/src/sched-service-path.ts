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

/** Cannot appear in a PATH entry that is written into a unit file or crontab. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const UNSAFE_PATH_CHARS = /[:\u0000-\u001f\u007f]/;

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
    isEphemeralPath(entry, '/var/tmp') ||
    entry.startsWith('/run/user/') ||
    entry.includes('/fnm_multishells/') ||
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
  const prepended = new Set(opts.prepend);
  const kept = new Set(prepended);
  const dropped = new Set<string>();
  // Normalized, so `//tmp/x` or `/a/../tmp/x` cannot slip past the filter.
  const entries = (raw ?? '')
    .split(':')
    .filter((entry) => entry.startsWith('/'))
    .map((entry) => path.resolve(entry));
  for (const entry of entries) {
    if (kept.has(entry)) continue;
    if (!isSessionPathEntry(entry, tmp)) {
      kept.add(entry);
      continue;
    }
    dropped.add(entry);
    // The shell may reach node only through a per-session directory (fnm). Its
    // real directory takes that place, so `node` and `npm` keep matching.
    if (opts.nodeDir && !entries.includes(opts.nodeDir)) kept.add(opts.nodeDir);
  }
  // Nothing usable captured: the operator's directories still need the system ones behind them.
  if (entries.every((entry) => dropped.has(entry) || prepended.has(entry))) {
    for (const dir of ['/usr/local/bin', '/usr/bin', '/bin']) kept.add(dir);
  }
  return { envPath: [...kept].join(':'), dropped: [...dropped] };
}

/** What the engine and its agents run by name. */
const SERVICE_TOOLS = ['node', 'npm', 'git', 'gh', 'claude'];

function findOnPath(tool: string, envPath: string): string | null {
  for (const dir of envPath.split(':').filter((d) => d.startsWith('/'))) {
    const file = path.join(dir, tool);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // not in this directory
    }
  }
  return null;
}

/** Tools the installing shell runs from a dropped directory, and what the service gets instead. */
export function toolsLostWith(
  dropped: readonly string[],
  shellPath: string | undefined,
  envPath: string
): string[] {
  return SERVICE_TOOLS.flatMap((tool) => {
    const here = findOnPath(tool, shellPath ?? '');
    if (here === null || !dropped.includes(path.resolve(path.dirname(here)))) return [];
    return [
      `${tool}: this shell runs ${here}, the service ${findOnPath(tool, envPath) ?? 'finds none'}`,
    ];
  });
}

/** Validate and normalize `--path-prepend` values. Throws naming the first unusable one. */
export function normalizePathPrepend(dirs: readonly string[], tmp: string = os.tmpdir()): string[] {
  const out = new Set<string>();
  for (const raw of dirs) {
    const bad = (why: string) => new Error(`--path-prepend ${JSON.stringify(raw)}: ${why}`);
    if (!path.isAbsolute(raw)) throw bad('must be an absolute path');
    if (UNSAFE_PATH_CHARS.test(raw)) throw bad('must not contain ":" or control characters');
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
    typeof d === 'string' && d.startsWith('/') && !UNSAFE_PATH_CHARS.test(d);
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
