import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// #1300 end to end: the real `sched start` with a PATH that resolves an
// unauthenticated `gh` (a fake one, toggled by a file — never GitHub).
const CLI = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

describe('blind engine, real process (#1300)', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let engine: ChildProcess | undefined;
  const events = () => {
    try {
      return fs
        .readFileSync(path.join(dir, '.dossier/sched/acme-widget/events.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    } catch {
      return [];
    }
  };
  const startEngine = () =>
    spawn(
      process.execPath,
      [CLI, 'sched', 'start', '--project', 'acme-widget', '--interval', '1', '--unsupervised'],
      { env, cwd: dir, stdio: 'ignore' }
    );
  const waitFor = async (event: string, count = 1) => {
    const seen = () => events().filter((e) => e.event === event);
    for (let n = 0; n < 200 && seen().length < count; n++) await delay(50);
    return seen();
  };
  /** Until the engine's recheck has confirmed the current blind episode. */
  const blindConfirmed = async () => {
    const file = path.join(dir, '.dossier/sched/acme-widget/engine-blind.json');
    for (let n = 0; n < 200; n++) {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (s.status === 'blind' && s.checked_at > s.since) return;
      await delay(50);
    }
    throw new Error('blind state never confirmed');
  };
  const status = (sub: string[]) =>
    spawnSync(process.execPath, [CLI, 'sched', ...sub, '--project', 'acme-widget'], {
      env,
      cwd: dir,
      encoding: 'utf8',
    }).stdout;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blind-e2e-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh
if [ -f "${path.join(dir, 'authed')}" ]; then exit 0; fi
echo "To get started with GitHub CLI, please run:  gh auth login" >&2
exit 4
`,
      { mode: 0o755 }
    );
    env = {
      HOME: dir,
      PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      DOSSIER_SCHED_BLIND_RECHECK_MS: '500',
      DOSSIER_SKIP_UPDATE_CHECK: '1',
    };
  });
  afterEach(async () => {
    if (engine && engine.exitCode === null) {
      engine.kill('SIGTERM');
      for (let n = 0; n < 100 && engine.exitCode === null; n++) await delay(50);
      engine.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('journals engine-blind at start, shows the BLIND line, and recovers without a restart', async () => {
    if (process.platform === 'win32' || !fs.existsSync(CLI)) return;
    engine = startEngine();

    const blind = await waitFor('engine-blind');
    expect(blind).toHaveLength(1);
    expect(blind[0]).toMatchObject({
      reason: 'gh-unauthenticated',
      gh_path: path.join(dir, 'bin', 'gh'),
    });
    const started = events().find((e) => e.event === 'engine-started');
    expect(started).toMatchObject({
      tick_mode: 'worker',
      supervised: 'none',
      gh_path: path.join(dir, 'bin', 'gh'),
    });
    expect(status(['status']).split('\n')[0]).toContain('ENGINE BLIND: gh unauthenticated');
    expect(status(['service', 'status']).split('\n')[0]).toContain('ENGINE BLIND');

    // Several rechecks while still blind: no second event.
    await delay(1_500);
    expect(events().filter((e) => e.event === 'engine-blind')).toHaveLength(1);

    fs.writeFileSync(path.join(dir, 'authed'), '');
    expect(await waitFor('engine-sighted')).toHaveLength(1);
    expect(status(['status'])).not.toContain('ENGINE BLIND');
    expect(engine.exitCode).toBeNull(); // same engine, no restart
  }, 30_000);

  it('#1306: `sched status --alert` with a working gh comments once per episode while the engine stays blind', async () => {
    if (process.platform === 'win32' || !fs.existsSync(CLI)) return;
    // The watcher's own `gh`: authenticated, and records each comment it posts.
    // Its first POST is accepted but reported as failed, and the lookup finds a
    // comment only when asked the right question about it.
    const watcherBin = path.join(dir, 'watcher-bin');
    const posted = path.join(dir, 'posted.log');
    const lookups = path.join(dir, 'lookups.log');
    const marker = path.join(dir, 'marker');
    fs.mkdirSync(watcherBin);
    fs.writeFileSync(
      path.join(watcherBin, 'gh'),
      `#!/bin/sh
case "$*" in
  "repo view"*) echo '{"owner":{"login":"acme"},"name":"widget"}' ;;
  *"--method POST"*)
    echo "$4" >> "${posted}"
    printf '%s\\n' "$6" | head -n 1 | sed 's/^body=//' > "${marker}"
    if [ "$(wc -l < "${posted}")" -eq 1 ]; then echo "timeout" >&2; exit 1; fi
    echo 78 ;;
  *--paginate*)
    echo "$3" >> "${lookups}"
    if [ -s "${marker}" ] && printf '%s' "$5" | grep -qF -- "$(cat "${marker}")"; then echo 77; fi ;;
  *"--method PATCH"*) echo "PATCH" >> "${posted}" ;;
esac
`,
      { mode: 0o755 }
    );
    const alert = () =>
      spawnSync(
        process.execPath,
        [
          CLI,
          'sched',
          'status',
          '--alert',
          '--alert-issue',
          '945',
          '--json',
          '--project',
          'acme-widget',
        ],
        {
          env: {
            ...env,
            PATH: `${watcherBin}${path.delimiter}${env.PATH}`,
            DOSSIER_SCHED_BLIND_ALERT_AFTER_MS: '300',
          },
          cwd: dir,
          encoding: 'utf8',
        }
      );
    const lines = (file: string) =>
      fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    const comments = () => lines(posted);

    engine = startEngine();
    expect(await waitFor('engine-blind')).toHaveLength(1);
    await blindConfirmed();
    await delay(300);
    const first = alert();
    expect(first.stderr).toContain('engine-blind: ENGINE BLIND');
    expect(JSON.parse(first.stdout).engine_blind.status).toBe('blind'); // stdout stays JSON
    expect(comments()).toEqual(['repos/acme/widget/issues/945/comments']);
    expect(first.stderr).toContain('could not comment on #945');
    expect(await waitFor('engine-blind-alert', 0)).toHaveLength(0);
    // The retry finds the accepted comment instead of posting a second one…
    alert();
    expect(await waitFor('engine-blind-alert')).toHaveLength(1);
    expect(comments()).toHaveLength(1);
    expect(lines(lookups)).toHaveLength(2);
    expect(lines(lookups)[0]).toMatch(
      /^repos\/acme\/widget\/issues\/945\/comments\?.*since=\d{4}-\d\d-\d\dT/
    );
    // …and later runs do not even look.
    alert();
    alert();
    expect(comments()).toHaveLength(1);
    expect(lines(lookups)).toHaveLength(2);

    fs.writeFileSync(path.join(dir, 'authed'), '');
    expect(await waitFor('engine-sighted')).toHaveLength(1);
    alert();
    expect(comments()).toHaveLength(1);

    fs.rmSync(path.join(dir, 'authed'));
    expect(await waitFor('engine-blind', 2)).toHaveLength(2);
    await blindConfirmed();
    await delay(300);
    alert();
    alert();
    expect(comments()).toEqual([
      'repos/acme/widget/issues/945/comments',
      'repos/acme/widget/issues/945/comments',
    ]);
    expect(events().filter((e) => e.event === 'engine-blind-alert')).toHaveLength(2);
  }, 30_000);
});
