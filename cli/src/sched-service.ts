/**
 * Supervised engine deployment (#945 AC1): `sched service install|uninstall|status`.
 *
 * The engine is safe to kill at any instant (lease + heartbeat, crash-safe
 * state, work preserved before respawn) — what it cannot do is restart ITSELF.
 * This module makes the supervisor the default rather than a paragraph in a
 * README:
 *
 *  - systemd *user* unit `dossier-sched-<project>.service`: Restart=always,
 *    KillMode=process (agents outlive the engine, #679), a PATH built at
 *    install time (`./sched-service-path`), WorkingDirectory = the project checkout (the
 *    engine treats its cwd as the repo). Output goes to the journal
 *    (`journalctl --user -u <unit>`); the engine's own `events.jsonl` journal
 *    is the durable per-project trail.
 *  - non-systemd fallback: a tagged crontab block — `@reboot` plus a
 *    once-a-minute `sched ensure-running` watchdog that starts the engine when
 *    its lease is stale or absent.
 *
 * Everything is injectable (exec, fs roots, crontab I/O) so unit generation and
 * both install paths are tested against temp directories — dry runs and default tests
 * never touch the real systemd or crontab. DOSSIER_TEST_SYSTEMD=1 opts in
 * to real transient scopes for dispatch testing.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ENGINE_SERVICE_STOP_TIMEOUT_SEC, episodeCommand } from '@ai-dossier/sched';
import { isEphemeralPath } from './sched-service-path';
import type { StandbyRecord } from './sched-standby';
import { type LeaseHolder, type ProcessOps, refuseHolder, stopHolder } from './sched-takeover';

export type ServiceMode = 'systemd' | 'cron';

export interface ServiceSpec {
  project: string;
  /** Node binary (`process.execPath`) — an absolute path, so nvm needs no shell init. */
  nodePath: string;
  /** The CLI entry the unit runs (`process.argv[1]`, the `ai-dossier` launcher — stable across `npm i -g`). */
  cliPath: string;
  /** The project's checkout: WorkingDirectory / cron `cd`. */
  repoDir: string;
  /** PATH built at install time by `serviceEnvPath` in `./sched-service-path` (nvm's node dir, gh, git, claude). */
  envPath: string;
  autoUpgrade: boolean;
  alertIssue?: number;
}

export const SERVICE_PREFIX = 'dossier-sched-';

export function unitName(project: string): string {
  return `${SERVICE_PREFIX}${project.replace(/[^A-Za-z0-9._-]+/g, '-')}.service`;
}

/** Systemd unit values may not contain newlines and are `%`-expanded — reject/escape both. */
function unitValue(v: string): string {
  if (/[\r\n]/.test(v)) throw new Error(`refusing a newline in a unit value: ${JSON.stringify(v)}`);
  return v.replace(/%/g, '%%');
}

/** Quote a systemd unit value that may contain spaces, quotes, or backslashes. */
function quotedUnitValue(v: string): string {
  if (/[\r\n]/.test(v)) throw new Error(`refusing a newline in a unit value: ${JSON.stringify(v)}`);
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

/** Quote one ExecStart argument (systemd's own quoting: double quotes, `\"` and `\\`). */
function execArg(v: string): string {
  if (/[\r\n]/.test(v)) throw new Error(`refusing a newline in an ExecStart argument`);
  const escaped = v
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, () => '$$');
  return /^[A-Za-z0-9_./:@=+-]+$/.test(v) ? escaped : `"${escaped}"`;
}

export function startArgs(spec: ServiceSpec): string[] {
  return [
    'sched',
    'start',
    '--project',
    spec.project,
    ...(spec.autoUpgrade ? ['--auto-upgrade'] : []),
    ...(spec.alertIssue !== undefined ? ['--alert-issue', String(spec.alertIssue)] : []),
  ];
}

export const START_LIMIT_INTERVAL_SEC = 600;
export const START_LIMIT_BURST = 10;
/** The longest gap between two starts of the unit, so also how long a standby may take to step in. */
export const RESTART_MAX_DELAY_SEC = 300;

export function renderSystemdUnit(spec: ServiceSpec): string {
  // WorkingDirectory is a path directive, not a shell-style quoted word.
  unitValue(spec.repoDir);
  if (
    !spec.repoDir.startsWith('/') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters in a systemd path directive
    /[\\"'\u0000-\u001f\u007f]|\s$/.test(spec.repoDir) ||
    spec.repoDir.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error(
      `unsupported WorkingDirectory ${JSON.stringify(spec.repoDir)}: use --repo-dir with an absolute normalized path without quotes, backslashes, control characters or trailing whitespace`
    );
  }
  const exec = [spec.nodePath, spec.cliPath, ...startArgs(spec)].map(execArg).join(' ');
  return `${[
    '# Managed by `ai-dossier sched service install` (#945) — re-run it to update, `sched service uninstall` to remove.',
    '[Unit]',
    `Description=dossier sched engine (${unitValue(spec.project)})`,
    'After=network-online.target',
    'Wants=network-online.target',
    // A crash-looping engine must not restart every few seconds forever: at most
    // START_LIMIT_BURST starts per START_LIMIT_INTERVAL_SEC, then the unit is left
    // `failed` for an operator (`systemctl --user reset-failed <unit>` + start).
    `StartLimitIntervalSec=${START_LIMIT_INTERVAL_SEC}`,
    `StartLimitBurst=${START_LIMIT_BURST}`,
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${unitValue(spec.repoDir)}`,
    `Environment=${quotedUnitValue(`PATH=${spec.envPath}`)}`,
    // Fail activation visibly if the user manager cannot create scopes.
    `ExecStartPre=${episodeCommand(['/usr/bin/true'], true).join(' ')}`,
    `ExecStart=${exec}`,
    // Always: a clean exit (a graceful stop, an upgrade restart) must come back too.
    'Restart=always',
    // Exponential backoff between restarts (systemd >= 254; older versions ignore
    // the two Restart*= lines below with a warning and keep RestartSec).
    'RestartSec=10',
    'RestartSteps=5',
    `RestartMaxDelaySec=${RESTART_MAX_DELAY_SEC}`,
    // Kill ONLY the engine on stop/restart — dispatched agents outlive it (#679).
    'KillMode=process',
    // #1288: these apply to the engine cgroup. Dispatch, gates, warm-up
    // and npm upgrades enter sibling user scopes before doing heavy work.
    'Environment=DOSSIER_SCHED_SCOPES=1',
    'MemoryHigh=384M',
    'MemoryMax=768M',
    // #1301: past the engine's own stop deadline, so its journaled `stop-timeout`
    // (naming any in-flight gate) always lands before systemd's SIGKILL.
    `TimeoutStopSec=${ENGINE_SERVICE_STOP_TIMEOUT_SEC}`,
    '',
    '[Install]',
    'WantedBy=default.target',
  ].join('\n')}\n`;
}

// --- cron fallback ---

const CRON_BEGIN = (project: string) => `# BEGIN dossier-sched ${project}`;
const CRON_END = (project: string) => `# END dossier-sched ${project}`;

/** Single-quote for /bin/sh. */
function shq(v: string): string {
  if (/[\r\n\0]/.test(v)) throw new Error('refusing a newline in a cron value');
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

export function renderCronBlock(spec: ServiceSpec): string {
  const cmd = `cd ${shq(spec.repoDir)} && PATH=${shq(spec.envPath)} ${shq(spec.nodePath)} ${shq(spec.cliPath)}`;
  // cron turns an unescaped `%` in a command into a newline (and feeds the rest to stdin).
  const ensure =
    `${cmd} sched ensure-running --project ${shq(spec.project)}${spec.autoUpgrade ? ' --auto-upgrade' : ''}${spec.alertIssue !== undefined ? ` --alert-issue ${spec.alertIssue}` : ''}`.replace(
      /%/g,
      '\\%'
    );
  return [
    CRON_BEGIN(spec.project),
    `@reboot ${ensure} >/dev/null 2>&1`,
    `* * * * * ${ensure} >/dev/null 2>&1`,
    CRON_END(spec.project),
  ].join('\n');
}

/** Remove this project's tagged block from a crontab; returns the text unchanged when there is none. */
export function stripCronBlock(crontab: string, project: string): string {
  const lines = crontab.split('\n');
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (line === CRON_BEGIN(project)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line === CRON_END(project)) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

export function hasCronBlock(crontab: string, project: string): boolean {
  return crontab.split('\n').includes(CRON_BEGIN(project));
}

/** New crontab text with exactly one up-to-date block for `spec.project` (idempotent). */
export function upsertCronBlock(crontab: string, spec: ServiceSpec): string {
  const base = stripCronBlock(crontab, spec.project).replace(/\n+$/, '');
  return `${base === '' ? '' : `${base}\n`}${renderCronBlock(spec)}\n`;
}

/**
 * A supervisor pins absolute paths at install time, so an ephemeral one (a temp
 * dir, a batch/issue worktree, a removed checkout) silently breaks it later.
 * Returns hard errors (refuse to install) and soft warnings.
 */
export function validateServicePaths(
  spec: ServiceSpec,
  exists: (p: string) => boolean = fs.existsSync,
  tmp: string = os.tmpdir()
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const [label, p] of [
    ['node binary', spec.nodePath],
    ['ai-dossier entry point', spec.cliPath],
    ['repository', spec.repoDir],
  ] as const) {
    if (!path.isAbsolute(p)) errors.push(`${label} is not an absolute path: ${p}`);
    else if (!exists(p)) errors.push(`${label} does not exist: ${p}`);
    else if (isEphemeralPath(p, tmp)) {
      errors.push(
        `${label} is under a temporary or worktree directory (${p}) — it will not survive; install from the project's main checkout with a global ai-dossier`
      );
    }
  }
  if (spec.nodePath.includes(`${path.sep}.nvm${path.sep}versions${path.sep}`)) {
    warnings.push(
      'node is an nvm version path: after `nvm install`/upgrading node, re-run `sched service install` to re-pin it.'
    );
  }
  return { errors, warnings };
}

// --- operations (injected I/O) ---

/** Run a command; null on failure. Unlike scheduler ExecFn, argument three is a timeout, not cwd. */
export type RunFn = (file: string, args: string[], timeoutMs?: number) => string | null;

export interface ServiceIo {
  run: RunFn;
  /** Diagnostic for the immediately preceding failed command. */
  lastError?: () => string | null;
  /** Directory for the systemd user unit (default `~/.config/systemd/user`). */
  unitDir: string;
  /**
   * The current crontab text. `''` ONLY when the user verifiably has none
   * ("no crontab for <user>"); any other failure THROWS — installing over an
   * unreadable crontab would overwrite the user's whole schedule.
   */
  readCrontab: () => string;
  writeCrontab: (text: string) => boolean;
  /** When true no `systemctl`/`crontab` is invoked — files are only rendered (tests, `--no-activate`). */
  render: boolean;
}

export function defaultUnitDir(home = os.homedir()): string {
  return path.join(home, '.config', 'systemd', 'user');
}

/** Whether `systemctl --user` is usable here (a user manager is running). */
export function systemdUserAvailable(run: RunFn): boolean {
  return run('systemctl', ['--user', 'show-environment']) !== null;
}

export interface InstallResult {
  mode: ServiceMode;
  changed: boolean;
  /** False when anything the install had to do failed — the caller must exit non-zero. */
  ok: boolean;
  /** True only when the supervisor is really active (enabled/started, or the crontab written); false under render-only. */
  activated: boolean;
  /** `--takeover` refused before writing a unit or signalling anything. */
  refused?: boolean;
  unitPath?: string;
  notes: string[];
}

/** `systemctl --user <args>`; on failure records why in `notes`. */
function systemctl(io: ServiceIo, args: string[], notes: string[]): boolean {
  if (io.run('systemctl', ['--user', ...args], 90_000) !== null) return true;
  const error = io.lastError?.();
  notes.push(`systemctl --user ${args.join(' ')} failed${error ? `: ${error}` : ''}`);
  return false;
}

/** Start a newly written unit, or restart one that already existed. */
function startUnit(project: string, existed: boolean, io: ServiceIo, notes: string[]): boolean {
  if (!systemctl(io, [existed ? 'restart' : 'start', unitName(project)], notes)) return false;
  if (existed) notes.push('unit restarted (agents keep running — KillMode=process)');
  return true;
}

export function installService(spec: ServiceSpec, mode: ServiceMode, io: ServiceIo): InstallResult {
  const notes: string[] = [];
  let ok = true;
  const activated = !io.render;
  if (mode === 'systemd') {
    const unitPath = path.join(io.unitDir, unitName(spec.project));
    const text = renderSystemdUnit(spec);
    let previous: string | null = null;
    try {
      previous = fs.readFileSync(unitPath, 'utf8');
    } catch {
      // not installed yet
    }
    const changed = previous !== text;
    if (changed) {
      fs.mkdirSync(io.unitDir, { recursive: true });
      fs.writeFileSync(unitPath, text, { mode: 0o644 });
    }
    if (!io.render) {
      const unit = unitName(spec.project);
      // Always reload: an earlier render-only install may already have written identical bytes.
      ok =
        systemctl(io, ['daemon-reload'], notes) &&
        systemctl(io, ['enable', unit], notes) &&
        startUnit(spec.project, previous !== null, io, notes);
      notes.push(
        'Run `loginctl enable-linger $USER` once so the service starts at boot without a login session.'
      );
    }
    return { mode, changed, ok, activated: activated && ok, unitPath, notes };
  }
  // cron: render-only never reads or writes the crontab.
  if (io.render) {
    return { mode, changed: false, ok: true, activated: false, notes };
  }
  let current: string;
  try {
    current = io.readCrontab();
  } catch (err) {
    notes.push(`could not read the crontab — nothing was changed: ${(err as Error).message}`);
    return { mode, changed: false, ok: false, activated: false, notes };
  }
  const next = upsertCronBlock(current, spec);
  const changed = next !== current;
  if (changed && !io.writeCrontab(next)) {
    ok = false;
    notes.push('could not write the crontab');
  }
  return { mode, changed, ok, activated, notes };
}

export function uninstallService(
  project: string,
  io: ServiceIo
): { removed: string[]; errors: string[] } {
  const removed: string[] = [];
  const errors: string[] = [];
  const unitPath = path.join(io.unitDir, unitName(project));
  if (fs.existsSync(unitPath)) {
    if (!io.render) systemctl(io, ['disable', '--now', unitName(project)], errors);
    fs.rmSync(unitPath, { force: true });
    if (!io.render) systemctl(io, ['daemon-reload'], errors);
    removed.push(unitPath);
  }
  if (!io.render) {
    let crontab: string | null = null;
    try {
      crontab = io.readCrontab();
    } catch (err) {
      errors.push(
        `could not read the crontab — its block (if any) was not removed: ${(err as Error).message}`
      );
    }
    if (crontab !== null && hasCronBlock(crontab, project)) {
      if (io.writeCrontab(stripCronBlock(crontab, project))) removed.push('crontab block');
      else errors.push('could not write the crontab');
    }
  }
  return { removed, errors };
}

export interface ServiceStatus {
  project: string;
  systemd: {
    installed: boolean;
    enabled: string | null;
    active: string | null;
    unitPath: string;
    loadState?: string | null;
    loadError?: string | null;
    error?: string | null;
  };
  cron: { installed: boolean; error?: string };
  supervised: boolean;
  /**
   * #1302: set when the unit is a standby — its last start found another engine
   * holding the lease, and systemd keeps retrying it. `holder_pid` is the live
   * holder, or null when the lease is free and the next retry takes it.
   */
  standby?: { holder_pid: number | null };
}

/** What the project's state directory says, for telling a standby from a crash loop. */
export interface EngineEvidence {
  lease: { alive: boolean; pid: number } | null;
  standby: StandbyRecord | null;
}

/**
 * A unit waiting for its next restart whose LAST run was refused the lease. The
 * record must name exactly that run: `INVOCATION_ID` alone is inherited by the
 * agents an engine spawns, and a crash loop must never pass for a standby.
 */
function standbyOf(
  state: ReturnType<typeof unitState> | null,
  { lease, standby }: EngineEvidence
): ServiceStatus['standby'] {
  if (
    state?.active !== 'activating' ||
    !state.subState?.startsWith('auto-restart') ||
    !lastRunWasRefused(state, standby)
  )
    return undefined;
  return { holder_pid: lease?.alive ? lease.pid : null };
}

/** The unit's latest main process got as far as finding the lease taken. */
function lastRunWasRefused(
  state: ReturnType<typeof unitState>,
  standby: StandbyRecord | null
): boolean {
  return (
    standby !== null &&
    standby.pid === state.lastPid &&
    (state.invocationId === null || standby.invocation_id === state.invocationId)
  );
}

function unitState(project: string, io: ServiceIo, timeoutMs = 5000) {
  const output = io.run(
    'systemctl',
    [
      '--user',
      'show',
      unitName(project),
      '--property=LoadState,LoadError,ActiveState,SubState,Result,MainPID,ExecMainPID,InvocationID',
    ],
    timeoutMs
  );
  const values = new Map(
    (output ?? '')
      .split('\n')
      .filter((line) => line.indexOf('=') > 0)
      .map((line) => {
        const eq = line.indexOf('=');
        return [line.slice(0, eq), line.slice(eq + 1)];
      })
  );
  return {
    loadState: values.get('LoadState') ?? null,
    loadError: values.get('LoadError') || null,
    active: values.get('ActiveState') ?? null,
    subState: values.get('SubState') ?? null,
    result: values.get('Result') ?? null,
    pid: Number(values.get('MainPID')),
    /** The last main process, kept after it exits. */
    lastPid: Number(values.get('ExecMainPID')),
    invocationId: values.get('InvocationID') || null,
    error: output === null ? (io.lastError?.() ?? 'systemctl show failed') : null,
  };
}

export interface Readiness {
  lease: () => ({ alive: boolean } & LeaseHolder) | null;
  standby: () => StandbyRecord | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const readinessClock = (readiness: Readiness) => ({
  now: readiness.now ?? (() => performance.now()),
  sleep: readiness.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
});

/**
 * The live lease holder when it is not the unit's own engine. Throws when the
 * unit's state cannot be read: the two could not be told apart.
 */
function foreignHolder(project: string, io: ServiceIo, readiness: Readiness): LeaseHolder | null {
  const lease = readiness.lease();
  if (!lease?.alive) return null;
  const state = unitState(project, io);
  if (state.error) throw new Error(`cannot read the unit's state: ${state.error}`);
  return lease.pid === state.pid ? null : lease;
}

/** How long the unit's engine may take to boot and find the lease taken. */
const STANDBY_TIMEOUT_MS = 30_000;

/**
 * Wait until the started unit has proved it can run an engine: its process was
 * refused the lease. `systemctl start` proves nothing for `Type=simple` — it
 * succeeds even when the command cannot be executed. Returns the holder still to
 * be stopped, or null when there is none. Throws when the proof does not come.
 */
async function holderBehindStandby(
  project: string,
  io: ServiceIo,
  readiness: Readiness
): Promise<LeaseHolder | null> {
  const { now, sleep } = readinessClock(readiness);
  const deadline = now() + STANDBY_TIMEOUT_MS;
  for (;;) {
    const holder = foreignHolder(project, io, readiness);
    if (holder === null) return null;
    if (lastRunWasRefused(unitState(project, io), readiness.standby())) return holder;
    if (now() >= deadline) {
      throw new Error(
        `the unit did not get an engine running within ${STANDBY_TIMEOUT_MS / 1000}s, so pid ${holder.pid} was left running; check \`journalctl --user -u ${unitName(project)}\``
      );
    }
    await sleep(250);
  }
}

export interface TakeoverHooks {
  /** The holder is confirmed (or there is none) and nothing has been written yet. */
  confirmed?: () => void;
  /** SIGTERM is about to be sent to this pid. */
  stopping?: (pid: number) => void;
  ops?: ProcessOps;
}

/**
 * `service install --takeover` (#1302): move the lease from an engine outside
 * the unit to the unit's MainPID.
 *
 *  1. Confirm the holder is this project's engine. A refusal here writes nothing.
 *  2. Install and start the unit, and wait until it was refused the lease. It now
 *     stands by, so systemd brings an engine back even if this process dies.
 *  3. Stop the holder (confirmed again right before the signal).
 *  4. Restart the unit, skipping its restart delay, and verify the lease moved.
 */
export async function takeOverAndInstall(
  spec: ServiceSpec,
  io: ServiceIo,
  readiness: Readiness,
  hooks: TakeoverHooks = {}
): Promise<InstallResult> {
  const { project } = spec;
  const unit = unitName(project);
  let refusal: string | null;
  try {
    const holder = foreignHolder(project, io, readiness);
    refusal = holder && refuseHolder(holder, project, hooks.ops);
  } catch (err) {
    refusal = (err as Error).message;
  }
  if (refusal !== null) {
    const notes = [
      `${refusal}. Nothing was signalled or installed. If it is this project's engine, stop it yourself and run install again.`,
    ];
    return { mode: 'systemd', changed: false, ok: false, activated: false, refused: true, notes };
  }
  hooks.confirmed?.();

  // A standby's retries count against StartLimitBurst; clear them before each start.
  const clearStartLimit = () => io.run('systemctl', ['--user', 'reset-failed', unit]);
  clearStartLimit();
  const result = installService(spec, 'systemd', io);
  if (!result.ok) return result;
  const failed = (...notes: string[]): InstallResult => ({
    ...result,
    ok: false,
    activated: false,
    notes: [...result.notes, ...notes],
  });

  let holder: LeaseHolder | null;
  try {
    holder = await holderBehindStandby(project, io, readiness);
  } catch (err) {
    return failed(`takeover failed, nothing was signalled: ${(err as Error).message}`);
  }
  if (holder === null) {
    result.notes.push('takeover: no engine outside the unit holds the lease');
    return verifyService(result, project, io, readiness);
  }
  const outcome = await stopHolder(
    holder,
    project,
    readinessClock(readiness),
    hooks.ops,
    hooks.stopping
  );
  if (!outcome.stopped) {
    // systemd < 254 retries every 10 s and can run out of starts during the wait.
    const next =
      unitState(project, io).active === 'failed'
        ? `The unit has given up retrying; once that engine has exited, run \`systemctl --user reset-failed ${unit}\` and \`systemctl --user start ${unit}\``
        : `The unit stands by and takes over within ${RESTART_MAX_DELAY_SEC / 60} minutes of that engine exiting`;
    return failed(`takeover failed: ${outcome.reason}. ${next}.`);
  }
  result.notes.push(`takeover: engine pid ${holder.pid} stopped`);
  clearStartLimit();
  const verified = startUnit(project, true, io, result.notes)
    ? await verifyService(result, project, io, readiness)
    : failed();
  if (!verified.ok) {
    verified.notes.push(
      `engine pid ${holder.pid} was stopped and no running replacement was confirmed: check \`journalctl --user -u ${unit}\`, or run one by hand with \`ai-dossier sched start --project ${project}\``
    );
  }
  if (cronWatchdogInstalled(project, io)) {
    verified.notes.push(
      `this project's cron watchdog is still installed and can take the lease while the unit restarts; remove its "dossier-sched ${project}" block with \`crontab -e\``
    );
  }
  return verified;
}

/** Best effort: an unreadable crontab must not fail an install that does not use it. */
function cronWatchdogInstalled(project: string, io: ServiceIo): boolean {
  try {
    return hasCronBlock(io.readCrontab(), project);
  } catch {
    return false;
  }
}

/** Activating systemd installs require an active unit and matching live lease within 10s.
 * Cron and render-only installs retain their non-readiness behavior.
 */
export async function installAndVerifyService(
  spec: ServiceSpec,
  mode: ServiceMode,
  io: ServiceIo,
  readiness: Readiness
): Promise<InstallResult> {
  const result = installService(spec, mode, io);
  if (!result.ok || io.render || mode !== 'systemd') return result;
  return verifyService(result, spec.project, io, readiness);
}

async function verifyService(
  result: InstallResult,
  project: string,
  io: ServiceIo,
  readiness: Readiness
): Promise<InstallResult> {
  const { now, sleep } = readinessClock(readiness);
  const timeout = readiness.timeoutMs ?? 10_000;
  const deadline = now() + timeout;
  let detail = 'no live engine lease';
  let observed = false;
  do {
    if (deadline - now() < 1) break;
    const state = unitState(project, io, Math.max(1, Math.floor(Math.min(1000, deadline - now()))));
    const lease = readiness.lease();
    if (
      state.loadState === 'loaded' &&
      !state.loadError &&
      !state.error &&
      state.active === 'active' &&
      lease?.alive &&
      lease.pid === state.pid &&
      now() <= deadline
    )
      return result;
    if (!state.error || !observed)
      detail = `load=${state.loadState ?? 'unknown'}, active=${state.active ?? 'unknown'}, sub=${state.subState ?? 'unknown'}, result=${state.result ?? 'unknown'}; ${state.loadError ?? state.error ?? (lease?.alive ? `engine lease PID ${lease.pid} does not match service MainPID ${state.pid}; re-run with --takeover to stop that engine and move the lease to the service` : 'no live engine lease')}`;
    if (!state.error) observed = true;
    if (
      state.loadError ||
      (state.loadState !== 'loaded' && state.loadState !== null) ||
      state.active === 'failed'
    )
      break;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(250, remaining));
  } while (now() <= deadline);
  return {
    ...result,
    ok: false,
    activated: false,
    notes: [...result.notes, `systemd readiness failed (within ${timeout}ms): ${detail}`],
  };
}

export function serviceStatus(
  project: string,
  io: ServiceIo,
  evidence: EngineEvidence = { lease: null, standby: null }
): ServiceStatus {
  const unitPath = path.join(io.unitDir, unitName(project));
  const installed = fs.existsSync(unitPath);
  const enabled =
    installed && !io.render
      ? io.run('systemctl', ['--user', 'is-enabled', unitName(project)])
      : null;
  const active =
    installed && !io.render
      ? io.run('systemctl', ['--user', 'is-active', unitName(project)])
      : null;
  const state = installed && !io.render ? unitState(project, io) : null;
  const standby = standbyOf(state, evidence);
  let cronInstalled = false;
  let cronError: string | undefined;
  if (!io.render) {
    try {
      cronInstalled = hasCronBlock(io.readCrontab(), project);
    } catch (err) {
      cronError = (err as Error).message;
    }
  }
  return {
    project,
    systemd: {
      installed,
      enabled,
      active: state?.active ?? active,
      unitPath,
      loadState: state?.loadState ?? null,
      loadError: state?.loadError ?? null,
      error: state?.error ?? null,
    },
    cron: { installed: cronInstalled, ...(cronError ? { error: cronError } : {}) },
    supervised:
      (installed &&
        !state?.error &&
        !state?.loadError &&
        (state?.loadState == null || state.loadState === 'loaded') &&
        ((state?.active ?? active) === 'active' || standby !== undefined || io.render)) ||
      cronInstalled,
    ...(standby ? { standby } : {}),
  };
}

/** `supervised (standby; …)` — the one wording for status output and the `sched start` notice. */
export function describeStandby(standby: NonNullable<ServiceStatus['standby']>): string {
  return standby.holder_pid === null
    ? `supervised (standby; the lease is free, the unit takes it within ${RESTART_MAX_DELAY_SEC / 60} minutes)`
    : `supervised (standby; pid ${standby.holder_pid} holds the lease)`;
}

/** Set by systemd for every unit it runs (and inherited by what the unit spawns). */
const SYSTEMD_INVOCATION_ENV = 'INVOCATION_ID';

/**
 * #1300: what restarts this engine if it dies, for the `engine-started` line —
 * `systemd` when systemd runs this very process (`INVOCATION_ID`) or its unit
 * stands by to take over (#1302), else `cron` when the watchdog is installed,
 * else `none`. A failed probe reads `none`.
 */
export function engineSupervision(
  getStatus: () => ServiceStatus,
  env: NodeJS.ProcessEnv = process.env
): 'systemd' | 'cron' | 'none' {
  if (env[SYSTEMD_INVOCATION_ENV]) return 'systemd';
  try {
    const status = getStatus();
    if (status.standby) return 'systemd';
    return status.cron.installed ? 'cron' : 'none';
  } catch {
    return 'none';
  }
}

/**
 * What `sched start` prints about its supervision. #1233: a warning when nothing
 * would restart the engine — no active systemd unit, no cron watchdog, and not
 * itself running under systemd (`INVOCATION_ID`). #1302: a notice when the unit
 * only stands by. Null when simply supervised, or when supervision cannot be
 * determined (never block a start on the probe).
 */
export function supervisionNotice(
  project: string,
  getStatus: () => ServiceStatus,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (env[SYSTEMD_INVOCATION_ENV]) return null;
  let status: ServiceStatus;
  try {
    status = getStatus();
  } catch {
    return null;
  }
  if (status.systemd.error && !status.cron.installed) return null;
  if (status.standby) {
    return (
      `ℹ sched: the engine for ${project} is ${describeStandby(status.standby)}: ${unitName(project)} takes over within ${RESTART_MAX_DELAY_SEC / 60} minutes of this engine exiting. ` +
      'To move it under systemd now, run `ai-dossier sched service install --takeover`.'
    );
  }
  if (status.supervised) return null;
  return (
    `⚠ sched: the engine for ${project} is NOT supervised (systemd unit: ${status.systemd.installed ? `installed, ${status.systemd.active ?? 'unknown'}` : 'not installed'}; cron watchdog: ${status.cron.installed ? 'installed' : 'not installed'}). ` +
    'Nothing restarts it if it dies — OOM, a reboot, or a host process reaper that kills long-lived TTY-less node processes. ' +
    'Install a supervisor with `ai-dossier sched service install --takeover` (without systemd: `ai-dossier sched service install`), or pass --unsupervised to acknowledge.'
  );
}
