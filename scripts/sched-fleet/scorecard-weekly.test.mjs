import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, 'scorecard-weekly.sh');
const tempRoots = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The repo path does not exist, so every run stops at its first alert: enough to see which
// Telegram settings it used, with curl stubbed and nothing sent. The stub sits in agent-bin,
// so a recorded send also proves that directory comes first on the script's PATH.
function run({ env = {}, file = false, link = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'scorecard-'));
  tempRoots.push(home);
  const fleet = join(home, 'fleet');
  const agentBin = join(home, '.local', 'agent-bin');
  mkdirSync(agentBin, { recursive: true });
  mkdirSync(fleet);
  const curlLog = join(home, 'curl.log');
  writeFileSync(
    join(agentBin, 'curl'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${curlLog}"\nprintf '{"ok":true}'\n`
  );
  chmodSync(join(agentBin, 'curl'), 0o755);
  if (file) {
    writeFileSync(
      join(fleet, 'telegram.env'),
      'HANEST_TELEGRAM_BOT_TOKEN=dummy\nHANEST_TELEGRAM_CHAT_ID=from-file\n'
    );
  }
  let script = SCRIPT;
  if (link) {
    script = join(fleet, 'scorecard-weekly.sh');
    symlinkSync(SCRIPT, script);
  }
  const res = spawnSync('bash', [script], {
    env: {
      HOME: home,
      PATH: '/usr/bin:/bin',
      SCORECARD_REPO: join(home, 'no-such-repo'),
      ...(link ? {} : { SCHED_FLEET_HOME: fleet }),
      ...env,
    },
    encoding: 'utf8',
  });
  const sent = existsSync(curlLog) ? readFileSync(curlLog, 'utf8') : '';
  return { ...res, sent, logged: existsSync(join(fleet, 'scorecard-weekly.log')) };
}

const FROM_ENV = { TELEGRAM_BOT_TOKEN: 'dummy', TELEGRAM_CHAT_ID: 'from-env' };

describe('scorecard-weekly Telegram settings', () => {
  it('uses the caller environment without a telegram.env', () => {
    expect(run({ env: FROM_ENV }).sent).toContain('chat_id=from-env');
  });

  it('prefers the caller environment over telegram.env', () => {
    expect(run({ env: FROM_ENV, file: true }).sent).toContain('chat_id=from-env');
  });

  it('falls back to telegram.env, also when only half the environment is set', () => {
    expect(run({ file: true }).sent).toContain('chat_id=from-file');
    expect(run({ file: true, env: { TELEGRAM_BOT_TOKEN: 'dummy' } }).sent).toContain(
      'chat_id=from-file'
    );
  });

  it('fails loudly with neither', () => {
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID');
    expect(res.sent).toBe('');
  });

  it('keeps its log beside a symlink to it, not in the checkout', () => {
    expect(run({ env: FROM_ENV, link: true }).logged).toBe(true);
  });
});
