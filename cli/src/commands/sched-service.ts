/**
 * `sched service install|uninstall|status` and `sched ensure-running` (#945 AC1).
 * The logic lives in `../sched-service` and `../sched-ensure` (injectable, unit
 * tested); this file is only argument handling and process wiring.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  defaultExec,
  describeInFlight,
  episodeCommand,
  inFlightDir,
  Journal,
  listInFlight,
  resolveProjectRepo,
  resolveProjectSlug,
  SchedStore,
  schedStateDir,
} from '@ai-dossier/sched';
import type { Command } from 'commander';
import { collectRepeatable, fail } from '../helpers';
import { createAlertNotifier, parseAlertIssue } from '../sched-alert';
import { blindStatusLine, currentBlindState, readBlindState } from '../sched-blind';
import { ensureRunning, setEnsureDisabled } from '../sched-ensure';
import {
  defaultUnitDir,
  describeStandby,
  type InstallResult,
  installAndVerifyService,
  renderCronBlock,
  renderSystemdUnit,
  type ServiceIo,
  type ServiceMode,
  type ServiceSpec,
  serviceStatus,
  systemdUserAvailable,
  takeOverAndInstall,
  uninstallService,
  unitName,
  validateServicePaths,
} from '../sched-service';
import {
  normalizePathPrepend,
  readPathPrepend,
  SERVICE_CONFIG_FILE,
  serviceEnvPath,
  toolsLostWith,
  writePathPrepend,
} from '../sched-service-path';
import { readStandbyRecord } from '../sched-standby';
import { TAKEOVER_STOP_TIMEOUT_MS } from '../sched-takeover';

interface ServiceOptions {
  project?: string;
  mode?: string;
  autoUpgrade?: boolean;
  alertIssue?: string;
  unitDir?: string;
  repoDir?: string;
  activate?: boolean;
  print?: boolean;
  json?: boolean;
  /** Absent: keep the remembered list; `false` (`--no-path-prepend`): clear it. */
  pathPrepend?: string[] | false;
  takeover?: boolean;
}

const run = (file: string, args: string[]): string | null => {
  try {
    return String(
      execFileSync(file, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 30_000,
      })
    ).trim();
  } catch {
    return null;
  }
};

/**
 * `crontab -l`, strictly: `''` only for the verifiable "no crontab for <user>"
 * case. A missing binary, a permission error or a timeout THROWS — an empty
 * string there would make install overwrite the user's real crontab.
 */
export function readCrontabStrict(): string {
  const res = spawnSync('crontab', ['-l'], { encoding: 'utf8', timeout: 30_000 });
  if (res.error) throw new Error(`crontab -l failed: ${res.error.message}`);
  if (res.status === 0) return res.stdout ?? '';
  const stderr = (res.stderr ?? '').trim();
  const noCrontabForCurrentUser = `no crontab for ${os.userInfo().username}`;
  if (res.status === 1 && stderr.toLowerCase() === noCrontabForCurrentUser.toLowerCase()) return '';
  throw new Error(`crontab -l exited ${res.status}: ${stderr || 'no output'}`);
}

/** Real process I/O for the supervisor helpers — also used by `sched start`'s unsupervised check (#1233). */
export function serviceIo(opts: ServiceOptions = {}): ServiceIo {
  let lastError: string | null = null;
  return {
    run: (file, args, timeoutMs = 30_000) => {
      const res = spawnSync(file, args, { encoding: 'utf8', timeout: timeoutMs });
      lastError =
        res.status === 0
          ? null
          : [
              res.stderr?.trim(),
              res.stdout?.trim(),
              res.error?.message,
              `exit ${res.status}${res.signal ? ` (${res.signal})` : ''}`,
            ]
              .filter(Boolean)
              .join('; ');
      return res.status === 0 ? res.stdout.trim() : null;
    },
    lastError: () => lastError,
    unitDir: opts.unitDir ?? defaultUnitDir(),
    readCrontab: readCrontabStrict,
    writeCrontab: (text) => {
      try {
        execFileSync('crontab', ['-'], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
        return true;
      } catch {
        return false;
      }
    },
    render: opts.activate === false,
  };
}

function projectOf(opts: ServiceOptions): string {
  return opts.project ?? resolveProjectSlug(defaultExec);
}

/**
 * The project's MAIN checkout — from inside a linked worktree `--show-toplevel`
 * is an ephemeral path; `git worktree list` names the main one first.
 */
function mainCheckout(cwd: string): string | null {
  const list = run('git', ['worktree', 'list', '--porcelain']);
  const first = list?.split('\n').find((l) => l.startsWith('worktree '));
  if (first) return first.slice('worktree '.length);
  return run('git', ['rev-parse', '--show-toplevel']) ?? cwd;
}

/** The `--path-prepend` list given now, else the one remembered from an earlier install. */
function resolvePathPrepend(opts: ServiceOptions, project: string): string[] {
  try {
    if (opts.pathPrepend === undefined) return readPathPrepend(schedStateDir(project));
    return opts.pathPrepend === false ? [] : normalizePathPrepend(opts.pathPrepend);
  } catch (err) {
    return fail([(err as Error).message]);
  }
}

function buildSpec(
  opts: ServiceOptions,
  project: string
): { spec: ServiceSpec; pathPrepend: string[] } {
  const repoDir = opts.repoDir ?? mainCheckout(process.cwd()) ?? process.cwd();
  const repoProject = resolveProjectSlug(defaultExec, repoDir);
  if (repoProject !== project) {
    fail([
      `${repoDir} belongs to project '${repoProject}', not '${project}' — run from the right checkout or pass --repo-dir <path>`,
    ]);
  }
  const cliPath = process.argv[1];
  if (!cliPath) fail(['cannot determine the ai-dossier entry point (process.argv[1] is empty)']);
  let alertIssue: number | undefined;
  try {
    alertIssue = parseAlertIssue(opts.alertIssue);
  } catch (err) {
    fail([(err as Error).message]);
  }
  const pathPrepend = resolvePathPrepend(opts, project);
  const { envPath, dropped } = serviceEnvPath(process.env.PATH, {
    prepend: pathPrepend,
    nodeDir: path.dirname(process.execPath),
  });
  const spec: ServiceSpec = {
    project,
    nodePath: process.execPath,
    cliPath,
    repoDir,
    envPath,
    // The service default is self-upgrading (#945): a supervised engine that never upgrades drifts.
    autoUpgrade: opts.autoUpgrade !== false,
    ...(alertIssue !== undefined ? { alertIssue } : {}),
  };
  const { errors, warnings } = validateServicePaths(spec);
  if (errors.length > 0) fail(errors);
  if (dropped.length > 0) {
    warnings.push(`left out of the service PATH (temporary or per-session): ${dropped.join(', ')}`);
    warnings.push(...toolsLostWith(dropped, process.env.PATH, envPath));
  }
  for (const dir of pathPrepend) {
    if (!fs.existsSync(dir)) warnings.push(`--path-prepend directory no longer exists: ${dir}`);
  }
  for (const w of warnings) process.stderr.write(`⚠ ${w}\n`);
  return { spec, pathPrepend };
}

function chooseMode(raw: string | undefined, io: ServiceIo): ServiceMode {
  if (raw === 'systemd' || raw === 'cron') return raw;
  if (raw !== undefined && raw !== 'auto')
    fail([`--mode must be systemd, cron or auto, got '${raw}'`]);
  return io.render || systemdUserAvailable(io.run) ? 'systemd' : 'cron';
}

export function registerSchedServiceCommands(sched: Command): void {
  const service = sched
    .command('service')
    .description(
      'Run the engine supervised (#945): a systemd user unit (Restart=always, KillMode=process) or, without systemd, a cron @reboot + per-minute `sched ensure-running` watchdog. THE supported way to run it.'
    );

  service
    .command('install')
    .description(
      'Write, enable and start the supervisor; verify the systemd engine is live (re-run to update)'
    )
    .option('--project <slug>', 'Project slug (default: owner-repo of the current directory)')
    .option(
      '--mode <mode>',
      'systemd | cron | auto (default auto: systemd when a user manager is running)'
    )
    .option(
      '--no-auto-upgrade',
      'Do not run the engine with --auto-upgrade (default: on under the service)'
    )
    .option(
      '--alert-issue <n>',
      'Tracking issue the engine comments on when it restarts after a crash'
    )
    .option('--unit-dir <dir>', 'Where to write the systemd unit (default ~/.config/systemd/user)')
    .option(
      '--repo-dir <path>',
      "The project's main checkout (default: the main worktree of the current repository, never a linked worktree)"
    )
    .option(
      '--path-prepend <dir>',
      'Put <dir> first on the service PATH (repeatable). Remembered: a later install from any shell keeps it; given again, it replaces the remembered list',
      (dir: string, prev: string[] | false | undefined) => collectRepeatable(dir, prev || [])
    )
    .option('--no-path-prepend', 'Forget the remembered --path-prepend directories')
    .option(
      '--takeover',
      'If an engine outside the unit holds the lease, stop it (SIGTERM; its agents keep running) and start the unit in its place (systemd only)'
    )
    .option(
      '--no-activate',
      'Only write the unit / render the cron block — never call systemctl or crontab'
    )
    .option('--print', 'Print the unit / cron block instead of installing anything')
    .action(async (opts: ServiceOptions) => {
      const project = projectOf(opts);
      const { spec, pathPrepend } = buildSpec(opts, project);
      const io = serviceIo(opts);
      const mode = chooseMode(opts.mode, io);
      if (opts.takeover && (mode !== 'systemd' || io.render || opts.print)) {
        fail([
          '--takeover needs an activating systemd install (not cron, --no-activate or --print)',
        ]);
      }
      if (mode === 'systemd') {
        try {
          renderSystemdUnit(spec);
        } catch (err) {
          fail([(err as Error).message]);
        }
      }
      if (opts.print) {
        console.log(mode === 'systemd' ? renderSystemdUnit(spec) : renderCronBlock(spec));
        return;
      }
      // Verify scope support before replacing a working unit or taking over its lease.
      if (mode === 'systemd' && !io.render) {
        const [bin, ...args] = episodeCommand(['/usr/bin/true'], true);
        if (io.run(bin, args, 10000) === null) {
          fail([
            `Cannot create a systemd user scope with ${bin}: ${io.lastError?.() ?? 'scope probe failed'}`,
          ]);
        }
      }
      const store = new SchedStore(schedStateDir(project));
      // Before the install: the choice stands even if activation fails and is retried.
      const rememberPath = () => {
        if (opts.pathPrepend !== undefined) writePathPrepend(store.dir, pathPrepend);
        if (pathPrepend.length > 0) {
          console.log(
            `[${project}] service PATH starts with ${pathPrepend.join(':')} (${path.join(store.dir, SERVICE_CONFIG_FILE)})`
          );
        }
      };
      const readiness = {
        lease: () => store.engineLeaseStatus(),
        standby: () => readStandbyRecord(store.dir),
      };
      let result: InstallResult;
      if (opts.takeover) {
        result = await takeOverAndInstall(spec, io, readiness, {
          confirmed: rememberPath,
          stopping: (pid) => {
            new Journal(store.dir).append({
              event: 'engine-takeover',
              pid,
              detail: `service install --takeover (pid ${process.pid}) sends SIGTERM; ${unitName(project)} replaces it`,
            });
            console.log(
              `[${project}] takeover: stopping engine pid ${pid}; this can take up to ${TAKEOVER_STOP_TIMEOUT_MS / 1000}s…`
            );
          },
        });
      } else {
        rememberPath();
        result = await installAndVerifyService(spec, mode, io, readiness);
      }
      if (result.refused) fail([`[${project}] takeover refused: ${result.notes.join(' ')}`]);
      if (result.ok) setEnsureDisabled(store, false);
      if (!result.ok) {
        console.error(
          `✗ [${project}] ${mode} supervisor ${mode === 'systemd' ? 'installation/verification FAILED; the unit may already be enabled or running' : 'installation FAILED'}`
        );
        if (mode === 'systemd')
          console.error(
            'Inspect with systemctl --user status and journalctl --user; use sched service uninstall to remove the supervisor. The watchdog disabled marker is unchanged.'
          );
        for (const n of result.notes) console.error(`  ${n}`);
        process.exit(1);
      }
      if (!result.activated) {
        console.log(
          `[${project}] ${mode} supervisor rendered only (--no-activate) — NOT installed or running${result.unitPath ? `; unit file written to ${result.unitPath} but not enabled` : '; print it with --print and install it yourself'}`
        );
        return;
      }
      console.log(
        `✓ [${project}] ${mode} supervisor ${result.changed ? 'installed/updated' : 'already up to date'}${result.unitPath ? ` (${result.unitPath})` : ''}`
      );
      for (const n of result.notes) console.log(`  ${n}`);
    });

  service
    .command('uninstall')
    .description(
      'Disable and remove the supervisor (systemd unit and/or cron block) for this project'
    )
    .option('--project <slug>', 'Project slug (default: owner-repo of the current directory)')
    .option('--unit-dir <dir>', 'Systemd unit directory (default ~/.config/systemd/user)')
    .option('--no-activate', 'Only remove files — never call systemctl or crontab')
    .action((opts: ServiceOptions) => {
      const project = projectOf(opts);
      const { removed, errors } = uninstallService(project, serviceIo(opts));
      if (errors.length > 0) {
        console.error(
          `✗ [${project}] uninstall incomplete${removed.length ? ` (removed: ${removed.join(', ')})` : ''}`
        );
        for (const e of errors) console.error(`  ${e}`);
        process.exit(1);
      }
      console.log(
        removed.length > 0
          ? `✓ [${project}] removed: ${removed.join(', ')}`
          : `[${project}] no supervisor installed`
      );
    });

  service
    .command('status')
    .description('Is the engine supervised, and is it running?')
    .option('--project <slug>', 'Project slug (default: owner-repo of the current directory)')
    .option('--unit-dir <dir>', 'Systemd unit directory (default ~/.config/systemd/user)')
    .option('--json', 'Output as JSON')
    .action((opts: ServiceOptions) => {
      const project = projectOf(opts);
      const lease = new SchedStore(schedStateDir(project)).engineLeaseStatus();
      const status = serviceStatus(project, serviceIo(opts), {
        lease,
        standby: readStandbyRecord(schedStateDir(project)),
      });
      // #1300: a blind engine heartbeats like a healthy one — say so first.
      const blind = currentBlindState(readBlindState(schedStateDir(project)), lease);
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              ...status,
              engine_lease: lease,
              engine_blind: blind,
            },
            null,
            2
          )
        );
        return;
      }
      const blindLine = blindStatusLine(blind);
      if (blindLine !== null) console.log(`⚠ ${blindLine}`);
      console.log(`Project: ${project}`);
      console.log(
        `systemd unit: ${status.systemd.installed ? `installed (${status.systemd.enabled ?? 'unknown'}, ${status.systemd.active ?? 'unknown'})` : 'not installed'}`
      );
      if (status.systemd.loadState) console.log(`systemd load: ${status.systemd.loadState}`);
      if (status.systemd.loadError || status.systemd.error) {
        console.log(`systemd error: ${status.systemd.loadError ?? status.systemd.error}`);
      }
      console.log(
        `cron watchdog: ${status.cron.error ? `unknown (${status.cron.error})` : status.cron.installed ? 'installed' : 'not installed'}`
      );
      console.log(
        `engine: ${lease ? `pid ${lease.pid} ${lease.alive ? 'live' : 'STALE'}${lease.updated_at ? `, heartbeat ${lease.updated_at}` : ''}` : 'no lease (not running)'}`
      );
      // #1233: an engine can be dead while the gate it launched still runs.
      for (const g of listInFlight(inFlightDir(schedStateDir(project)))) {
        console.log(`gate in flight: ${describeInFlight(g)}`);
      }
      if (status.standby) console.log(`supervision: ${describeStandby(status.standby)}`);
      if (!status.supervised) {
        console.log(
          `⚠ NOT supervised — a crash or reboot leaves the queue unattended. Run \`ai-dossier sched service install\`${lease?.alive ? ' (with `--takeover` under systemd: an engine is running)' : ''}.`
        );
      }
    });

  sched
    .command('ensure-running')
    .description(
      'Watchdog (cron, every minute): start the engine detached if no live engine holds the lease, after raising the once-per-episode stale-lease alert (#945)'
    )
    .option('--project <slug>', 'Project slug (default: owner-repo of the current directory)')
    .option('--auto-upgrade', 'Start the engine with --auto-upgrade')
    .option('--alert-issue <n>', 'Tracking issue for stale-lease / crash alerts')
    .option('--disable', 'Stop resurrecting the engine (operator stopped it on purpose)')
    .option('--enable', 'Resume resurrecting the engine')
    .action((opts: ServiceOptions & { disable?: boolean; enable?: boolean }) => {
      const project = projectOf(opts);
      const store = new SchedStore(schedStateDir(project));
      if (opts.disable || opts.enable) {
        setEnsureDisabled(store, opts.disable === true);
        console.log(`✓ [${project}] ensure-running ${opts.disable ? 'disabled' : 'enabled'}`);
        return;
      }
      let alertIssue: number | undefined;
      try {
        alertIssue = parseAlertIssue(opts.alertIssue);
      } catch (err) {
        fail([(err as Error).message]);
      }
      const outcome = ensureRunning({
        store,
        journal: new Journal(store.dir),
        // Lazy repo: `gh repo view` only when an alert is actually raised, never on a healthy minute.
        notify: createAlertNotifier(
          project,
          () => resolveProjectRepo(project, defaultExec) ?? undefined,
          alertIssue,
          { stateDir: store.dir }
        ),
        now: () => new Date(),
        spawnEngine: (logFile) => {
          try {
            fs.mkdirSync(store.dir, { recursive: true, mode: 0o700 });
            const fd = fs.openSync(logFile, 'a', 0o600);
            const child = spawn(
              process.execPath,
              [
                process.argv[1] as string,
                'sched',
                'start',
                '--project',
                project,
                ...(opts.autoUpgrade ? ['--auto-upgrade'] : []),
                ...(alertIssue !== undefined ? ['--alert-issue', String(alertIssue)] : []),
              ],
              { cwd: process.cwd(), detached: true, stdio: ['ignore', fd, fd] }
            );
            child.unref();
            fs.closeSync(fd);
            return child.pid ?? null;
          } catch {
            return null;
          }
        },
      });
      if (outcome !== 'alive') console.log(`[${project}] ensure-running: ${outcome}`);
    });
}
