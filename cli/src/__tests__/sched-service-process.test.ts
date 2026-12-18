import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { procStartTime } from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// #1302 end to end: the real CLI and real engines, with a temp HOME and a fake
// `systemctl` first on PATH. Never the host's systemd, crontab or engines.
const CLI_DIR = fileURLToPath(new URL('../..', import.meta.url));
const supported = process.platform === 'linux' && fs.existsSync(path.join(CLI_DIR, 'dist/cli.js'));
const PROJECT = 'acme-widget';

describe.runIf(supported)('sched service, real process (#1302)', () => {
  let dir: string;
  let cli: string;
  let env: NodeJS.ProcessEnv;
  let children: ChildProcess[];
  const at = (...p: string[]) => path.join(dir, ...p);
  const state = (...p: string[]) => at('.dossier/sched', PROJECT, ...p);
  const unitFile = () =>
    fs.readFileSync(at('.config/systemd/user', `dossier-sched-${PROJECT}.service`), 'utf8');
  const unitPath = () => /^Environment="PATH=(.*)"$/m.exec(unitFile())?.[1].split(':') ?? [];
  const mainPid = () => Number(fs.readFileSync(at('main-pid'), 'utf8'));
  const leasePid = () => {
    try {
      const holder = fs.readFileSync(state('.sched-engine-lease/holder.json'), 'utf8');
      return (JSON.parse(holder) as { pid: number }).pid;
    } catch {
      return null;
    }
  };
  const sched = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync(process.execPath, [cli, 'sched', ...args, '--project', PROJECT], {
      env: { ...env, ...extra },
      cwd: at('widget'),
      encoding: 'utf8',
    });
    return { ...r, text: `${r.stdout}${r.stderr}` };
  };
  const start = (command: string, args: string[], out: 'ignore' | number = 'ignore') => {
    const child = spawn(command, args, { env, cwd: at('widget'), stdio: ['ignore', out, out] });
    children.push(child);
    return child;
  };
  const startForeignEngine = async () => {
    const log = fs.openSync(at('foreign.log'), 'a');
    const args = [cli, 'sched', 'start', '--project', PROJECT, '--interval', '1'];
    const child = start(process.execPath, args, log);
    fs.closeSync(log);
    for (let n = 0; n < 200 && leasePid() !== child.pid; n++) await delay(50);
    expect(leasePid()).toBe(child.pid);
    return child;
  };
  const exited = async (child: ChildProcess) => {
    for (let n = 0; n < 200 && child.exitCode === null && child.signalCode === null; n++)
      await delay(50);
    return child.exitCode !== null || child.signalCode !== null;
  };

  beforeEach(() => {
    children = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-service-e2e-'));
    for (const d of ['bin', 'widget', 'tmp', 'cli']) fs.mkdirSync(at(d));
    // The installer refuses a CLI under a worktree or the temp directory, so
    // reach this checkout through a link and point TMPDIR elsewhere.
    fs.symlinkSync(CLI_DIR, at('cli/pkg'));
    cli = at('cli/pkg/dist/cli.js');
    spawnSync('git', ['init', '-q', at('widget')]);
    const script = (name: string, body: string) =>
      fs.writeFileSync(at('bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    // The repository resolves to acme/widget; every other gh call is unauthenticated.
    script(
      'gh',
      `[ "$1 $2" = "repo view" ] && echo '{"owner":{"login":"acme"},"name":"widget"}' && exit 0\nexit 4`
    );
    script('crontab', 'echo "no crontab for $(id -un)" >&2\nexit 1');
    // start/restart runs the engine as the unit's main process; `show` reports
    // ./show when a test wrote one, else whether that process is running.
    script(
      'systemctl',
      `echo "$2" >> "${at('systemctl.log')}"
case "$2" in
start|restart)
  if [ "$2" = restart ] && [ -f "${at('main-pid')}" ]; then
    old=$(cat "${at('main-pid')}"); kill -TERM "$old" 2>/dev/null
    n=0; while kill -0 "$old" 2>/dev/null && [ $n -lt 100 ]; do sleep 0.1; n=$((n+1)); done
  fi
  INVOCATION_ID=unit-run "${process.execPath}" "${cli}" sched start --project ${PROJECT} --interval 1 >/dev/null 2>&1 &
  echo $! > "${at('main-pid')}" ;;
show)
  if [ -f "${at('show')}" ]; then cat "${at('show')}"; exit 0; fi
  echo LoadState=loaded; echo Result=success
  if [ -f "${at('main-pid')}" ]; then echo ActiveState=active; echo "MainPID=$(cat "${at('main-pid')}")"
  else echo ActiveState=inactive; echo MainPID=0; fi ;;
esac`
    );
    env = {
      HOME: dir,
      XDG_CONFIG_HOME: at('.config'),
      TMPDIR: at('tmp'),
      PATH: `${at('bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      DOSSIER_SKIP_UPDATE_CHECK: '1',
    };
  });
  afterEach(async () => {
    // Only processes this test started: its own children, and the fake unit's
    // engine once its command line shows it runs from this test's directory.
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    if (fs.existsSync(at('main-pid'))) {
      const pid = mainPid();
      let ours = false;
      try {
        ours = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(cli);
      } catch {
        // already gone
      }
      if (ours) process.kill(pid, 'SIGKILL');
      await delay(100);
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('AC1: a re-install from a shell without the prepended directory keeps it first in the unit', () => {
    const install = (args: string[], PATH: string) =>
      sched(['service', 'install', '--no-activate', '--mode', 'systemd', ...args], { PATH });
    const session = at('.claude/rm-guard/7552772b1c24e09812798a0621772175');
    const base = `${at('bin')}:/usr/bin:/bin`;

    const first = install(
      ['--path-prepend', '/usr/lib', '--path-prepend', '/usr/share'],
      `${session}:${base}`
    );
    expect(first.status, first.text).toBe(0);
    expect(first.stderr).toContain(session);
    expect(unitPath().slice(0, 2)).toEqual(['/usr/lib', '/usr/share']);
    expect(unitFile()).not.toContain('rm-guard');

    expect(install([], base).status).toBe(0);
    expect(unitPath().slice(0, 2)).toEqual(['/usr/lib', '/usr/share']);

    // --print shows a change without remembering it.
    expect(install(['--print', '--path-prepend', '/usr/share'], base).stdout).toContain(
      'PATH=/usr/share:'
    );
    expect(install([], base).status).toBe(0);
    expect(unitPath()[0]).toBe('/usr/lib');

    expect(install(['--path-prepend', '/usr/share'], base).status).toBe(0);
    expect(unitPath()).not.toContain('/usr/lib');
    expect(install(['--no-path-prepend'], base).status).toBe(0);
    expect(install([], base).status).toBe(0);
    expect(unitPath()).not.toContain('/usr/share');
  }, 60_000);

  it('AC2: a unit retrying behind a foreign engine is reported as a supervised standby', async () => {
    expect(sched(['service', 'install', '--no-activate', '--mode', 'systemd']).status).toBe(0);
    const foreign = await startForeignEngine();
    // The unit's run: refused the lease, exits 0, and systemd schedules the next one.
    const refused = sched(['start'], { INVOCATION_ID: 'run-1' });
    expect(refused.status).toBe(0);
    expect(refused.stdout).toContain(`already running (pid ${foreign.pid})`);
    const waiting = (pid: number) =>
      fs.writeFileSync(
        at('show'),
        `LoadState=loaded\nActiveState=activating\nSubState=auto-restart\nResult=success\nMainPID=0\nExecMainPID=${pid}\nInvocationID=run-1\n`
      );
    waiting(refused.pid);
    const line = `supervised (standby; pid ${foreign.pid} holds the lease)`;
    const text = sched(['service', 'status']).stdout;
    expect(text).toContain(line);
    expect(text).not.toContain('NOT supervised');
    expect(JSON.parse(sched(['service', 'status', '--json']).stdout)).toMatchObject({
      supervised: true,
      standby: { holder_pid: foreign.pid },
    });

    // The next foreign engine says the same at start.
    foreign.kill('SIGTERM');
    expect(await exited(foreign)).toBe(true);
    fs.rmSync(at('foreign.log'));
    const next = await startForeignEngine();
    const log = () => fs.readFileSync(at('foreign.log'), 'utf8');
    for (let n = 0; n < 200 && !log().includes('engine running'); n++) await delay(50);
    expect(log()).toContain(`supervised (standby; pid ${next.pid} holds the lease)`);
    expect(log()).not.toContain('NOT supervised');

    // A unit that keeps exiting for another reason is still not supervised.
    waiting(refused.pid + 1);
    expect(sched(['service', 'status']).stdout).toContain('NOT supervised');
  }, 60_000);

  it("AC3: --takeover stops the foreign engine and the lease moves to the unit's MainPID", async () => {
    const foreign = await startForeignEngine();
    const plain = sched(['service', 'install', '--mode', 'systemd']);
    expect(plain.status).toBe(1);
    expect(plain.text).toContain('--takeover');
    expect(leasePid()).toBe(foreign.pid);

    fs.rmSync(at('main-pid')); // that run was refused and exited; the unit is idle again
    const result = sched(['service', 'install', '--mode', 'systemd', '--takeover']);
    expect(result.status, result.text).toBe(0);
    expect(result.text).toContain(`engine pid ${foreign.pid} stopped`);
    expect(await exited(foreign)).toBe(true);
    expect(leasePid()).toBe(mainPid());
    expect(mainPid()).not.toBe(foreign.pid);

    // Run again: the unit's own engine is restarted by systemd, never treated as foreign.
    const unitEngine = mainPid();
    const again = sched(['service', 'install', '--mode', 'systemd', '--takeover']);
    expect(again.status, again.text).toBe(0);
    expect(again.text).toContain('no engine outside the unit holds the lease');
    expect(mainPid()).not.toBe(unitEngine);
    expect(leasePid()).toBe(mainPid());
  }, 90_000);

  it('refuses to signal a live process that is not an engine, and ignores a reused pid', async () => {
    const bystander = start('/bin/sleep', ['60']);
    const pid = bystander.pid as number;
    for (let n = 0; n < 40 && procStartTime(pid) === null; n++) await delay(25);
    const forge = (pidStart: number) => {
      fs.mkdirSync(state('.sched-engine-lease'), { recursive: true });
      fs.writeFileSync(
        state('.sched-engine-lease/holder.json'),
        JSON.stringify({ pid, pid_start: pidStart, id: 'forged' })
      );
    };
    const real = procStartTime(pid) as number;
    forge(real);
    const refused = sched(['service', 'install', '--mode', 'systemd', '--takeover']);
    expect(refused.status).toBe(1);
    expect(refused.text).toContain('takeover refused, nothing was signalled or installed');
    expect(() => unitFile()).toThrow(/ENOENT/);

    // The recorded engine is gone and its pid now belongs to the bystander.
    forge(real + 1);
    const taken = sched(['service', 'install', '--mode', 'systemd', '--takeover']);
    expect(taken.status, taken.text).toBe(0);
    expect(leasePid()).toBe(mainPid());
    expect(bystander.exitCode).toBeNull();
    expect(bystander.signalCode).toBeNull();
  }, 60_000);

  it('--takeover is refused without an activating systemd install', () => {
    for (const args of [['--mode', 'cron'], ['--no-activate'], ['--print']]) {
      const r = sched(['service', 'install', '--takeover', ...args]);
      expect(r.status).toBe(1);
      expect(r.text).toContain('--takeover needs an activating systemd install');
    }
    // At most the read-only probe for a user manager.
    const calls = fs.existsSync(at('systemctl.log'))
      ? fs.readFileSync(at('systemctl.log'), 'utf8')
      : '';
    expect(calls.replaceAll('show-environment\n', '')).toBe('');
    expect(() => unitFile()).toThrow(/ENOENT/);
  }, 30_000);
});
